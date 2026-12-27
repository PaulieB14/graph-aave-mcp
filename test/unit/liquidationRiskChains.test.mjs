import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.GRAPH_API_KEY = "testkey0123456789abcdef0123456789";
process.env.GRAPH_MAX_RETRIES = "0";
process.env.GRAPH_RETRY_BASE_MS = "1";

const KEY = process.env.GRAPH_API_KEY;

const {
  LIQUIDATION_RISK_CHAINS,
  RISK_CHAIN_NAMES,
  getAtRiskPositions,
  getUserRiskPositions,
  getProtocolRiskStats,
  getRiskAlerts,
  getRiskLiquidations,
  getHealthFactorHistory,
  getCrossChainRiskSummary,
} = await import("../../build/liquidationRisk.js");

const EXPECTED = {
  "risk-ethereum": {
    name: "Aave V3 and Compound V3 Risk Intelligence — Ethereum",
    chain: "Ethereum",
    subgraphId: "AQhBTEUat8EKFz7sntqTo3fMYusJ3BbQbi4uGiwT5oD3",
  },
  "risk-arbitrum": {
    name: "Risk Intelligence — Arbitrum",
    chain: "Arbitrum",
    subgraphId: "C4EGD574KuKV8GeAnaTkwjQ5fRtZYAMBMFSyimRXijqY",
  },
  "risk-base": {
    name: "Risk Intelligence — Base",
    chain: "Base",
    subgraphId: "Bf9yBDX9XrpNXLkfktdaSYBbfswdxcFkXzdMmBvL83SF",
  },
  "risk-polygon": {
    name: "Risk Intelligence — Polygon",
    chain: "Polygon",
    subgraphId: "FBVyahKnFFc1b6E7CpRHK59whHta3AkLCAgqfpReXAvK",
  },
  "risk-optimism": {
    name: "Risk Intelligence — Optimism",
    chain: "Optimism",
    subgraphId: "9hdBacnHPDmiMCNjdFUcPFgGcPPnYWrofsKvqjoEvcKu",
  },
};

const PINNED_DEPLOYMENTS = [
  "QmUJCuxmCLCUbHW6oBX8BSKisnkokM41dLeuVD5ubo5CfF",
  "QmSVwjmTndhr4f76P7W7aaqVpt9nVRs9ABtmpbZ72NSVoA",
  "QmUWapvvoF83wkgkzsBFUm7fHqkEf3r2DkZj1x8fFdLyMx",
  "QmdGnjVymZXfUxj2q4k874Vq17URRy1MQ7uQCc5gyKPDCK",
  "QmNsrUebKCxDu8sSW1HdJSubqAazHDuHYHYEzZCb6zfNPE",
];

test("all 5 risk chains use permanent subgraph IDs", () => {
  assert.deepEqual(RISK_CHAIN_NAMES, Object.keys(EXPECTED));
  for (const [key, expected] of Object.entries(EXPECTED)) {
    const cfg = LIQUIDATION_RISK_CHAINS[key];
    assert.equal(cfg.name, expected.name);
    assert.equal(cfg.chain, expected.chain);
    assert.equal(cfg.subgraphId, expected.subgraphId);
    assert.equal(cfg.idKind, "subgraph");
    assert.equal(cfg.subgraphId.startsWith("Qm"), false);
  }
});

test("liquidation risk source routes through querySubgraphId, not pinned deployments", () => {
  const src = readFileSync(new URL("../../src/liquidationRisk.ts", import.meta.url), "utf8");
  assert.match(src, /querySubgraphId/);
  assert.doesNotMatch(src, /queryChain\b/);
  assert.doesNotMatch(src, /deployments\/id/);
  for (const hash of PINNED_DEPLOYMENTS) assert.equal(src.includes(hash), false);
  for (const expected of Object.values(EXPECTED)) assert.equal(src.includes(expected.subgraphId), true);
});

test("risk queries use /subgraphs/id/ and keep the API key out of the URL", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const query = JSON.parse(init.body).query ?? "";
    const data = query.includes("__type")
      ? { __type: { fields: [{ name: "id" }, { name: "debt" }, { name: "collateral" }] } }
      : {
          positions: [{ id: "1", debt: "5000" }],
          protocolStats_collection: [],
          riskAlerts: [],
          liquidationCalls: [],
          healthFactorSnapshots: [],
          _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
        };
    return new Response(
      JSON.stringify({ data }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  try {
    const user = "0x0000000000000000000000000000000000000001";
    for (const key of RISK_CHAIN_NAMES) {
      await getProtocolRiskStats(key);
    }
    await getAtRiskPositions("risk-ethereum");
    await getUserRiskPositions("risk-ethereum", user);
    await getRiskAlerts("risk-ethereum");
    await getRiskLiquidations("risk-ethereum");
    await getHealthFactorHistory("risk-ethereum", user);
    await getCrossChainRiskSummary();

    const statsUrls = calls.slice(0, RISK_CHAIN_NAMES.length).map((c) => c.url);
    assert.deepEqual(
      statsUrls,
      RISK_CHAIN_NAMES.map(
        (key) =>
          `https://gateway.thegraph.com/api/subgraphs/id/${LIQUIDATION_RISK_CHAINS[key].subgraphId}`
      )
    );
    // getAtRiskPositions introspects Position, samples debt scale, then queries.
    assert.equal(calls.length, RISK_CHAIN_NAMES.length + 7 + RISK_CHAIN_NAMES.length);
    for (const call of calls) {
      assert.equal(call.url.includes("/deployments/id/"), false);
      assert.equal(call.url.includes("/subgraphs/id/"), true);
      assert.equal(call.url.includes(KEY), false);
      assert.equal(call.init.headers.Authorization, `Bearer ${KEY}`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
