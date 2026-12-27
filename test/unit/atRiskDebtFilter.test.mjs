import { test } from "node:test";
import assert from "node:assert/strict";

process.env.GRAPH_API_KEY = "testkey0123456789abcdef0123456789";
process.env.GRAPH_MAX_RETRIES = "0";
process.env.GRAPH_RETRY_BASE_MS = "1";

const {
  DEFAULT_MIN_DEBT_USD,
  debtUsdFromPosition,
  detectDebtScale,
  filterPositionsByMinDebt,
  getAtRiskPositions,
} = await import("../../build/liquidationRisk.js");

const LIVE_SCHEMA_NO_USD = {
  fields: ["id", "user", "collateral", "debt", "healthFactor", "riskLevel", "riskScore"],
  hasDebtUsd: false,
  hasCollateralUsd: false,
  hasHasDebt: false,
  hasRiskSource: false,
};

const V51_SCHEMA = {
  fields: ["id", "debt", "debtUSD", "collateralUSD", "hasDebt", "riskSource"],
  hasDebtUsd: true,
  hasCollateralUsd: true,
  hasHasDebt: true,
  hasRiskSource: true,
};

test("default dust floor is 1000 USD", () => {
  assert.equal(DEFAULT_MIN_DEBT_USD, 1000);
});

test("debt scale treats USD×1e18 subgraph values as scaled and plain USD as unscaled", () => {
  assert.equal(detectDebtScale("2500", false), 1);
  assert.equal(detectDebtScale("2500000000000000000000", false), 1e18);
  assert.equal(detectDebtScale("2500000000000000000000", true), 1);
});

test("minDebtUsd drops dust and keeps positions at or above the floor", () => {
  const rows = [
    { id: "dust", debt: "12.5" },
    { id: "real", debt: "1500" },
    { id: "edge", debt: "1000" },
  ];
  const kept = filterPositionsByMinDebt(rows, 1000, LIVE_SCHEMA_NO_USD, 1);
  assert.deepEqual(kept.map((row) => row.id), ["real", "edge"]);
  assert.equal(filterPositionsByMinDebt(rows, 0, LIVE_SCHEMA_NO_USD, 1).length, 3);
});

test("debtUSD is preferred when the live schema has it", () => {
  const row = { debt: "999999", debtUSD: "42.5" };
  assert.equal(debtUsdFromPosition(row, V51_SCHEMA, 1), 42.5);
  const kept = filterPositionsByMinDebt(
    [{ id: "small", debtUSD: "42.5" }, { id: "large", debtUSD: "2500" }],
    1000,
    V51_SCHEMA,
    1
  );
  assert.deepEqual(kept.map((row) => row.id), ["large"]);
});

test("getAtRiskPositions uses debtUSD_gte when the live Position schema has debtUSD", async () => {
  const queries = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    if (body.query.includes("__type")) {
      return new Response(JSON.stringify({
        data: {
          __type: {
            fields: [
              { name: "id" }, { name: "debt" }, { name: "debtUSD" },
              { name: "collateralUSD" }, { name: "hasDebt" }, { name: "riskSource" },
            ],
          },
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      data: {
        positions: [
          { id: "big", debtUSD: "5000", debt: "5000", riskLevel: "CRITICAL" },
        ],
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await getAtRiskPositions("risk-base", undefined, 25, 1000);
    assert.equal(result.filter.minDebtUsd, 1000);
    assert.equal(result.filter.debtField, "debtUSD");
    assert.equal(result.filter.schemaHasDebtUsd, true);
    assert.equal(result.positions.length, 1);
    assert.ok(queries.some((query) => query.includes("debtUSD_gte")));
    assert.ok(queries.some((query) => query.includes("hasDebt: true")));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("getAtRiskPositions falls back to Position.debt when debtUSD is absent", async () => {
  const queries = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    if (body.query.includes("__type")) {
      return new Response(JSON.stringify({
        data: { __type: { fields: [{ name: "id" }, { name: "debt" }, { name: "collateral" }] } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (body.query.includes("debt_gt:")) {
      return new Response(JSON.stringify({
        data: { positions: [{ debt: "2500" }] },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      data: {
        positions: [
          { id: "dust", debt: "8" },
          { id: "real", debt: "4200" },
        ],
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await getAtRiskPositions("risk-polygon", "critical", 25, 1000);
    assert.equal(result.filter.schemaHasDebtUsd, false);
    assert.equal(result.filter.debtField, "debt");
    assert.equal(result.filter.minDebtUsd, 1000);
    assert.deepEqual(result.positions.map((row) => row.id), ["real"]);
    assert.ok(queries.some((query) => query.includes("debt_gte")));
    assert.equal(queries.some((query) => query.includes("debtUSD_gte")), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("minDebtUsd 0 skips the dust filter", async () => {
  const queries = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    queries.push(body.query);
    if (body.query.includes("__type")) {
      return new Response(JSON.stringify({
        data: { __type: { fields: [{ name: "id" }, { name: "debt" }] } },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      data: { positions: [{ id: "dust", debt: "1" }] },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const result = await getAtRiskPositions("risk-optimism", undefined, 25, 0);
    assert.equal(result.filter.minDebtUsd, 0);
    assert.equal(result.filter.debtField, null);
    assert.equal(result.positions.length, 1);
    assert.equal(queries.some((query) => query.includes("debt_gte") || query.includes("debtUSD_gte")), false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
