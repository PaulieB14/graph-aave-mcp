import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.GRAPH_API_KEY = "testkey0123456789abcdef0123456789";
process.env.GRAPH_MAX_RETRIES = "0";
process.env.GRAPH_RETRY_BASE_MS = "1";

const KEY = process.env.GRAPH_API_KEY;

const {
  EXTRA_SUBGRAPHS,
  GRAPH_SUBGRAPH_COUNT,
  CHAINS,
} = await import("../../build/subgraphs.js");
const { LIQUIDATION_RISK_CHAINS } = await import("../../build/liquidationRisk.js");
const {
  getTopLiquidators,
  getAccountRiskHistory,
  attachReserveMetadata,
  clampLimit,
  baseRawToUsd,
  isInfiniteHealthFactor,
  unixToIso,
  DEFAULT_LIQUIDATOR_LIMIT,
  MAX_LIQUIDATOR_LIMIT,
  INFINITE_HEALTH_FACTOR_WAD,
} = await import("../../build/riskIntelligence.js");
const { getProtocolDeficit, DEFICIT_RECOVERY_CHAIN } = await import("../../build/deficitRecovery.js");
const { getRiskParameterChanges, GOVERNANCE_RISK_CHAIN } = await import("../../build/governanceRisk.js");
const {
  getAtRiskPositions,
  getProtocolRiskStats,
  getRiskAlerts,
  getRiskLiquidations,
} = await import("../../build/liquidationRisk.js");

const LIQUIDATOR = "0x00000000009e50a7ddb7a7b0e2ee6604fd120e49";
const USER = "0x00000000000039bb9ad99adf9e58161e6b2907f8";
const USDT = "0xdac17f958d2ee523a2206206994597c13d831ec7";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
const MKR = "0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2";

function json(data) {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(handler) {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, query: body.query ?? "", variables: body.variables ?? {} });
    return handler(body, calls.length);
  };
  return {
    calls,
    restore() {
      globalThis.fetch = realFetch;
    },
  };
}

test("registry grows from 18 to 20 subgraphs with the two Ethereum extras", () => {
  assert.equal(Object.keys(CHAINS).length, 10);
  assert.equal(Object.keys(LIQUIDATION_RISK_CHAINS).length, 5);
  assert.equal(EXTRA_SUBGRAPHS["deficit-recovery-ethereum"].subgraphId, "7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx");
  assert.equal(EXTRA_SUBGRAPHS["governance-risk-ethereum"].subgraphId, "9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57");
  assert.equal(EXTRA_SUBGRAPHS["deficit-recovery-ethereum"].idKind, "subgraph");
  assert.equal(EXTRA_SUBGRAPHS["governance-risk-ethereum"].idKind, "subgraph");
  assert.equal(GRAPH_SUBGRAPH_COUNT, 20);
  assert.equal(DEFICIT_RECOVERY_CHAIN, "deficit-recovery-ethereum");
  assert.equal(GOVERNANCE_RISK_CHAIN, "governance-risk-ethereum");
});

test("clampLimit respects defaults and caps", () => {
  assert.equal(clampLimit(undefined, DEFAULT_LIQUIDATOR_LIMIT, MAX_LIQUIDATOR_LIMIT), 15);
  assert.equal(clampLimit(99, 15, 50), 50);
  assert.equal(clampLimit(0, 15, 50), 1);
});

test("attachReserveMetadata resolves symbols and human amounts", () => {
  const rows = attachReserveMetadata(
    [{
      liquidator: LIQUIDATOR,
      asset: USDT,
      debtLegCount: "2",
      collateralLegCount: "0",
      debtRepaidRaw: "91563623756",
      collateralSeizedRaw: "0",
    }],
    [{ id: USDT, reserve: USDT, symbol: "USDT", decimals: 6, metadataAvailable: true }]
  );
  assert.equal(rows[0].symbol, "USDT");
  assert.equal(rows[0].decimals, 6);
  assert.match(rows[0].debtRepaid, /USDT/);
});

test("attachReserveMetadata falls back to MKR when the subgraph symbol is null", () => {
  const rows = attachReserveMetadata(
    [{
      liquidator: LIQUIDATOR,
      asset: MKR,
      debtLegCount: "0",
      collateralLegCount: "3",
      debtRepaidRaw: "0",
      collateralSeizedRaw: "1500000000000000000",
    }],
    [{ id: MKR, reserve: MKR, symbol: null, decimals: 18, metadataAvailable: true }]
  );
  assert.equal(rows[0].symbol, "MKR");
  assert.equal(rows[0].decimals, 18);
  assert.match(rows[0].collateralSeized, /MKR/);
});

test("get_top_liquidators queries aaveLiquidators by liquidationCount and keeps the API key out of the URL", async () => {
  const mock = mockFetch((body) => {
    if (body.query.includes("aaveLiquidators")) {
      return json({
        _meta: { block: { number: 10, timestamp: 20 }, hasIndexingErrors: false },
        aaveLiquidators: [{
          id: LIQUIDATOR,
          liquidator: LIQUIDATOR,
          network: "ethereum",
          protocol: "aave-v3",
          liquidationCount: "3046",
          liquidationEventCount: "3046",
          firstLiquidationBlock: "1",
          lastLiquidationBlock: "2",
          lastLiquidationTimestamp: "3",
        }],
      });
    }
    if (body.query.includes("aaveLiquidatorAssets")) {
      return json({
        aaveLiquidatorAssets: [{
          id: `${LIQUIDATOR}-${USDT}`,
          liquidator: LIQUIDATOR,
          asset: USDT,
          debtLegCount: "1",
          collateralLegCount: "0",
          debtRepaidRaw: "1000000",
          collateralSeizedRaw: "0",
        }],
      });
    }
    return json({
      aaveReserveAssets: [{
        id: USDT,
        reserve: USDT,
        symbol: "USDT",
        decimals: 6,
        metadataAvailable: true,
      }],
    });
  });
  try {
    const result = await getTopLiquidators({ chain: "risk-ethereum", limit: 15 });
    assert.equal(result.liquidators.length, 1);
    assert.equal(result.liquidators[0].liquidationCount, "3046");
    assert.equal(result.liquidators[0].assets[0].symbol, "USDT");
    assert.equal(result.liquidators[0].totalAssetsCount, 1);
    assert.equal(result.assetsLimit, 5);
    assert.equal(result.as_of.subgraphId, LIQUIDATION_RISK_CHAINS["risk-ethereum"].subgraphId);
    assert.ok(mock.calls[0].query.includes("orderBy: liquidationCount"));
    assert.ok(mock.calls[0].query.includes("aaveLiquidators"));
    for (const call of mock.calls) {
      assert.equal(call.url, `https://gateway.thegraph.com/api/subgraphs/id/${LIQUIDATION_RISK_CHAINS["risk-ethereum"].subgraphId}`);
      assert.equal(call.url.includes(KEY), false);
      assert.equal(call.init.headers.Authorization, `Bearer ${KEY}`);
    }
  } finally {
    mock.restore();
  }
});

test("get_top_liquidators filters by liquidator and rejects a bad address", async () => {
  const mock = mockFetch((body) => {
    if (body.query.includes("aaveLiquidators")) {
      assert.equal(body.variables.liquidator, LIQUIDATOR);
      return json({
        _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
        aaveLiquidators: [{ id: LIQUIDATOR, liquidator: LIQUIDATOR, liquidationCount: "1" }],
      });
    }
    if (body.query.includes("aaveLiquidatorAssets")) return json({ aaveLiquidatorAssets: [] });
    return json({ aaveReserveAssets: [] });
  });
  try {
    const result = await getTopLiquidators({
      chain: "risk-arbitrum",
      liquidator: LIQUIDATOR.toUpperCase().replace("0X", "0x"),
      limit: 5,
    });
    assert.equal(result.liquidator, LIQUIDATOR);
    assert.equal(result.chain, "risk-arbitrum");
    await assert.rejects(
      () => getTopLiquidators({ liquidator: "not-an-address" }),
      /Invalid liquidator/
    );
  } finally {
    mock.restore();
  }
});

test("get_account_risk_history lowercases the wallet and returns lifetime summary fields", async () => {
  const mock = mockFetch((body) => {
    assert.equal(body.variables.user, USER);
    assert.equal(body.variables.userId, USER);
    assert.equal(body.variables.limit, 10);
    return json({
      _meta: { block: { number: 99, timestamp: 100 }, hasIndexingErrors: false },
      aaveRiskHistory: {
        id: USER,
        user: USER,
        observations: "3",
        riskCategoryTransitions: "2",
        liquidationEvents: "1",
        latestRiskCategory: "NO_DEBT",
        hasObservedDebt: true,
        minimumObservedHealthFactorWad: "1031551103212920880",
        minimumObservedHealthFactor: "1.03155110321292088",
        minimumObservedBlock: "23971793",
        lastLiquidationTimestamp: "1769092667",
      },
      aaveAccountState: {
        id: USER,
        totalCollateralBaseRaw: "1103838",
        totalDebtBaseRaw: "126702",
        availableBorrowsBaseRaw: "706806",
        liquidationThresholdBps: "7847",
        ltvBps: "7551",
        healthFactor: "6.83",
        healthFactorWad: "6830000000000000000",
        hasDebt: true,
        riskCategory: "SAFE",
        blockNumber: "1",
        timestamp: "2",
        transactionHash: "0xabc",
      },
      aaveAccountObservations: [{
        healthFactor: "1.03",
        riskCategory: "DANGER",
        timestamp: "3",
        logIndex: "1",
      }],
    });
  });
  try {
    const result = await getAccountRiskHistory({
      user: USER.toUpperCase().replace("0X", "0x"),
      chain: "risk-ethereum",
    });
    assert.equal(result.user, USER);
    assert.equal(result.found, true);
    assert.equal(result.summary.minimumObservedHealthFactor, "1.03155110321292088");
    assert.equal(result.summary.riskCategoryTransitions, "2");
    assert.equal(result.summary.liquidationEvents, "1");
    assert.equal(result.latestState.ltvBps, "7551");
    assert.equal(result.latestState.liquidationThresholdBps, "7847");
    assert.equal(result.latestState.totalCollateralUsd, 0.01);
    assert.equal(result.latestState.totalDebtUsd, 0);
    assert.equal(result.observations.length, 1);
    assert.equal(result.observations[0].timestampIso, "1970-01-01T00:00:03.000Z");
    assert.equal(result.history, undefined);
    assert.ok(mock.calls[0].query.includes("aaveRiskHistory"));
    assert.ok(mock.calls[0].query.includes("aaveAccountState"));
    assert.ok(mock.calls[0].query.includes("aaveAccountObservations"));
    await assert.rejects(() => getAccountRiskHistory({ user: "0x123" }), /Invalid user/);
  } finally {
    mock.restore();
  }
});

test("get_account_risk_history reports found=false for an unseen wallet", async () => {
  const mock = mockFetch(() => json({
    _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
    aaveRiskHistory: null,
    aaveAccountState: null,
    aaveAccountObservations: [],
  }));
  try {
    const result = await getAccountRiskHistory({ user: USER });
    assert.equal(result.found, false);
    assert.equal(result.summary, null);
    assert.equal(result.latestState, null);
  } finally {
    mock.restore();
  }
});

test("get_protocol_deficit queries reserves, episodes, and movements on the deficit subgraph", async () => {
  const mock = mockFetch((body) => {
    if (body.query.includes("tokens(")) {
      return json({ nocase: [{ id: WETH, symbol: "WETH" }] });
    }
    return json({
      _meta: { block: { number: 7, timestamp: 8 }, hasIndexingErrors: false },
      reserves: [{
        id: WETH,
        token: { symbol: "WETH", decimals: 18 },
        createdNormalized: "52972.6",
        coveredNormalized: "8.14",
        outstandingNormalized: "52964.45",
        peakNormalized: "52964.45",
        episodesCount: "3",
      }],
      episodes: [{ id: `${WETH}-3`, active: true, outstandingNormalized: "52964.45" }],
      movements: [{ kind: "CREATED", tx: "0xdef", amountNormalized: "0.01", episode: { id: `${WETH}-3`, active: true } }],
    });
  });
  try {
    const result = await getProtocolDeficit({ activeOnly: true, symbol: "weth", limit: 20 });
    assert.equal(result.subgraphId, "7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx");
    assert.equal(result.filters.symbol, "weth");
    assert.equal(result.filters.activeOnly, true);
    assert.equal(result.reserves[0].token.symbol, "WETH");
    assert.equal(result.episodes[0].active, true);
    assert.equal(result.movements[0].tx, "0xdef");
    const deficitCall = mock.calls.find((call) => call.query.includes("reserves("));
    assert.ok(deficitCall.query.includes("outstanding_gt"));
    assert.ok(deficitCall.query.includes("active: true"));
    assert.ok(deficitCall.query.includes("episode_: { active: true }"));
    assert.ok(deficitCall.query.includes("amountNormalized"));
    assert.equal(
      deficitCall.url,
      "https://gateway.thegraph.com/api/subgraphs/id/7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx"
    );
    assert.equal(deficitCall.url.includes(KEY), false);
  } finally {
    mock.restore();
  }
});

test("get_protocol_deficit returns an empty payload when the symbol is unknown", async () => {
  const mock = mockFetch(() => json({ nocase: [] }));
  try {
    const result = await getProtocolDeficit({ symbol: "NOTATOKEN" });
    assert.deepEqual(result.reserves, []);
    assert.match(result.note, /NOTATOKEN/);
    assert.equal(mock.calls.length, 1);
  } finally {
    mock.restore();
  }
});

test("get_risk_parameter_changes uses live ParameterChange fields including transaction", async () => {
  const mock = mockFetch((body) => {
    if (body.query.includes("tokens(")) {
      return json({ nocase: [{ id: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", symbol: "USDC" }] });
    }
    assert.equal(body.query.includes("transactionHash"), false);
    assert.ok(body.query.includes("transaction"));
    assert.ok(body.query.includes("previousSource"));
    assert.ok(body.query.includes("eventName"));
    assert.ok(body.query.includes("configurator"));
    assert.ok(body.query.includes("lastReported"));
    return json({
      _meta: { block: { number: 3, timestamp: 4 }, hasIndexingErrors: false },
      parameters: [{
        id: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48-borrowCap",
        key: "borrowCap",
        unit: "TOKEN",
        lastReported: "2381383615",
        token: { symbol: "USDC" },
      }],
      parameterChanges: [{
        key: "borrowCap",
        eventName: "BorrowCapChanged",
        previous: "1",
        previousSource: "EVENT",
        value: "2",
        delta: "1",
        transaction: "0xaaa",
        configurator: "0x64b761d848206f447fe2dd461b0c635ec39ebb27",
        timestamp: "1798396127",
        token: { symbol: "USDC" },
      }],
    });
  });
  try {
    const result = await getRiskParameterChanges({ symbol: "usdc", limit: 25 });
    assert.equal(result.subgraphId, "9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57");
    assert.equal(result.parameters[0].key, "borrowCap");
    assert.equal(result.parameterChanges[0].transaction, "0xaaa");
    assert.equal(result.parameterChanges[0].previousSource, "EVENT");
    assert.equal(result.parameterChanges[0].timestampIso, "2026-12-27T18:28:47.000Z");
    const changeCall = mock.calls.find((call) => call.query.includes("parameterChanges"));
    assert.equal(
      changeCall.url,
      "https://gateway.thegraph.com/api/subgraphs/id/9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57"
    );
  } finally {
    mock.restore();
  }
});

test("governance risk source never queries transactionHash", () => {
  const src = readFileSync(new URL("../../src/governanceRisk.ts", import.meta.url), "utf8");
  assert.match(src, /transaction/);
  assert.doesNotMatch(src, /transactionHash/);
  assert.match(src, /previousSource/);
  assert.match(src, /lastReported/);
});

test("existing risk tools still query the v5.1.0-compatible original entities", async () => {
  const queries = [];
  const mock = mockFetch((body) => {
    queries.push(body.query);
    if (body.query.includes("__type")) {
      return json({
        __type: {
          fields: [
            { name: "id" }, { name: "debt" }, { name: "debtUSD" },
            { name: "collateralUSD" }, { name: "hasDebt" }, { name: "riskSource" },
          ],
        },
      });
    }
    return json({
      positions: [{ id: "1", debtUSD: "5000", hasDebt: true, riskSource: "AAVE_GET_USER_ACCOUNT_DATA" }],
      protocolStats_collection: [{ id: "aave-v3-ethereum", totalPositions: "1" }],
      riskAlerts: [{ id: "a", riskLevel: "CAUTION", previousRiskLevel: "SAFE" }],
      liquidationCalls: [{ id: "l", liquidator: LIQUIDATOR, transactionHash: "0x1" }],
      _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
    });
  });
  try {
    const positions = await getAtRiskPositions("risk-ethereum");
    const stats = await getProtocolRiskStats("risk-ethereum");
    const alerts = await getRiskAlerts("risk-ethereum");
    const liqs = await getRiskLiquidations("risk-ethereum");
    assert.equal(positions.positions[0].debtUSD, "5000");
    assert.equal(positions.filter.schemaHasDebtUsd, true);
    assert.equal(stats.protocolStats_collection[0].id, "aave-v3-ethereum");
    assert.equal(alerts.riskAlerts[0].riskLevel, "CAUTION");
    assert.equal(liqs.liquidationCalls[0].transactionHash, "0x1");
    assert.ok(queries.some((query) => query.includes("positions(")));
    assert.ok(queries.some((query) => query.includes("protocolStats_collection")));
    assert.ok(queries.some((query) => query.includes("riskAlerts")));
    assert.ok(queries.some((query) => query.includes("liquidationCalls")));
    assert.ok(queries.some((query) => query.includes("debtUSD")));
  } finally {
    mock.restore();
  }
});

test("get_top_liquidators rejects an unknown risk chain and queries every supported chain ID", async () => {
  await assert.rejects(() => getTopLiquidators({ chain: "risk-fantom" }), /Unknown liquidation risk chain/);
  const mock = mockFetch((body) => {
    if (body.query.includes("aaveLiquidators")) {
      return json({
        _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
        aaveLiquidators: [],
      });
    }
    return json({ aaveLiquidatorAssets: [], aaveReserveAssets: [] });
  });
  try {
    for (const chain of Object.keys(LIQUIDATION_RISK_CHAINS)) {
      await getTopLiquidators({ chain, limit: 1 });
    }
    const urls = [...new Set(mock.calls.map((call) => call.url))];
    assert.deepEqual(
      urls.sort(),
      Object.values(LIQUIDATION_RISK_CHAINS)
        .map((cfg) => `https://gateway.thegraph.com/api/subgraphs/id/${cfg.subgraphId}`)
        .sort()
    );
  } finally {
    mock.restore();
  }
});

test("get_account_risk_history clamps observationsLimit and defaults to risk-ethereum", async () => {
  const mock = mockFetch((body) => {
    assert.equal(body.variables.limit, 50);
    return json({
      _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
      aaveRiskHistory: null,
      aaveAccountState: null,
      aaveAccountObservations: [],
    });
  });
  try {
    const result = await getAccountRiskHistory({ user: USER, observationsLimit: 999 });
    assert.equal(result.chain, "risk-ethereum");
    assert.equal(result.observationsLimit, 50);
    assert.equal(
      mock.calls[0].url,
      `https://gateway.thegraph.com/api/subgraphs/id/${LIQUIDATION_RISK_CHAINS["risk-ethereum"].subgraphId}`
    );
  } finally {
    mock.restore();
  }
});

test("get_protocol_deficit and get_risk_parameter_changes clamp limit", async () => {
  const mock = mockFetch((body) => {
    if (body.query.includes("reserves(") || body.query.includes("parameterChanges")) {
      assert.equal(body.variables.limit, 100);
    }
    return json({
      _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
      reserves: [],
      episodes: [],
      movements: [],
      parameters: [],
      parameterChanges: [],
      nocase: [],
    });
  });
  try {
    const deficit = await getProtocolDeficit({ limit: 500 });
    const params = await getRiskParameterChanges({ limit: 500 });
    assert.equal(deficit.filters.limit, 100);
    assert.equal(params.filters.limit, 100);
  } finally {
    mock.restore();
  }
});

test("get_top_liquidators caps assets per liquidator and reports totalAssetsCount", async () => {
  const mock = mockFetch((body) => {
    if (body.query.includes("aaveLiquidators")) {
      return json({
        _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
        aaveLiquidators: [{ id: LIQUIDATOR, liquidator: LIQUIDATOR, liquidationCount: "10" }],
      });
    }
    if (body.query.includes("aaveLiquidatorAssets")) {
      return json({
        aaveLiquidatorAssets: [
          { liquidator: LIQUIDATOR, asset: WETH, debtLegCount: "1", collateralLegCount: "9", debtRepaidRaw: "1", collateralSeizedRaw: "1" },
          { liquidator: LIQUIDATOR, asset: USDT, debtLegCount: "8", collateralLegCount: "0", debtRepaidRaw: "1", collateralSeizedRaw: "0" },
          { liquidator: LIQUIDATOR, asset: MKR, debtLegCount: "0", collateralLegCount: "1", debtRepaidRaw: "0", collateralSeizedRaw: "1" },
        ],
      });
    }
    return json({
      aaveReserveAssets: [
        { id: WETH, reserve: WETH, symbol: "WETH", decimals: 18, metadataAvailable: true },
        { id: USDT, reserve: USDT, symbol: "USDT", decimals: 6, metadataAvailable: true },
        { id: MKR, reserve: MKR, symbol: null, decimals: 18, metadataAvailable: true },
      ],
    });
  });
  try {
    const result = await getTopLiquidators({ chain: "risk-ethereum", assetsLimit: 2 });
    assert.equal(result.assetsLimit, 2);
    assert.equal(result.liquidators[0].totalAssetsCount, 3);
    assert.equal(result.liquidators[0].assets.length, 2);
    assert.equal(result.liquidators[0].assets[0].symbol, "WETH");
    assert.equal(result.liquidators[0].assets[1].symbol, "USDT");
  } finally {
    mock.restore();
  }
});

test("get_account_risk_history marks NO_DEBT health factor as infinite and formats USD", async () => {
  const mock = mockFetch(() => json({
    _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
    aaveRiskHistory: {
      observations: "1",
      riskCategoryTransitions: "0",
      liquidationEvents: "0",
      latestRiskCategory: "NO_DEBT",
      hasObservedDebt: false,
      minimumObservedHealthFactor: null,
      minimumObservedHealthFactorWad: INFINITE_HEALTH_FACTOR_WAD,
      lastLiquidationTimestamp: null,
    },
    aaveAccountState: {
      totalCollateralBaseRaw: "11794473972",
      totalDebtBaseRaw: "0",
      availableBorrowsBaseRaw: "0",
      liquidationThresholdBps: "0",
      ltvBps: "0",
      healthFactor: null,
      healthFactorWad: INFINITE_HEALTH_FACTOR_WAD,
      hasDebt: false,
      riskCategory: "NO_DEBT",
      blockNumber: "1",
      timestamp: "1773300575",
      transactionHash: "0xabc",
    },
    aaveAccountObservations: [],
  }));
  try {
    const result = await getAccountRiskHistory({ user: USER });
    assert.equal(result.latestState.healthFactor, null);
    assert.equal(result.latestState.healthFactorDisplay, "infinite");
    assert.equal(result.latestState.totalCollateralUsd, 117.94);
    assert.equal(result.latestState.totalDebtUsd, 0);
    assert.equal(result.latestState.timestampIso, "2026-03-12T07:29:35.000Z");
    assert.equal(result.history, undefined);
    assert.equal(isInfiniteHealthFactor(INFINITE_HEALTH_FACTOR_WAD, "NO_DEBT", false), true);
    assert.equal(baseRawToUsd("1103838"), 0.01);
    assert.equal(unixToIso("3"), "1970-01-01T00:00:03.000Z");
  } finally {
    mock.restore();
  }
});

test("get_protocol_deficit activeOnly drops movements from closed episodes", async () => {
  const mock = mockFetch(() => json({
    _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
    reserves: [{ id: WETH, outstandingNormalized: "1" }],
    episodes: [
      { id: `${WETH}-3`, active: true },
      { id: `${WETH}-2`, active: false },
    ],
    movements: [
      { kind: "CREATED", tx: "0xopen", episode: { id: `${WETH}-3`, active: true } },
      { kind: "COVERED", tx: "0xclosed", episode: { id: `${WETH}-2`, active: false } },
    ],
  }));
  try {
    const result = await getProtocolDeficit({ activeOnly: true, limit: 20 });
    assert.deepEqual(result.episodes.map((row) => row.id), [`${WETH}-3`]);
    assert.deepEqual(result.movements.map((row) => row.tx), ["0xopen"]);
    assert.ok(mock.calls[0].query.includes("episode_: { active: true }"));
  } finally {
    mock.restore();
  }
});

test("get_risk_parameter_changes filters by key and rejects an invalid key", async () => {
  const mock = mockFetch((body) => {
    assert.equal(body.variables.key, "borrowCap");
    assert.ok(body.query.includes("key: $key"));
    return json({
      _meta: { block: { number: 1, timestamp: 1 }, hasIndexingErrors: false },
      parameters: [{ key: "borrowCap", lastReported: "1" }],
      parameterChanges: [{ key: "borrowCap", timestamp: "1798396127", transaction: "0xaaa" }],
    });
  });
  try {
    const result = await getRiskParameterChanges({ key: "borrowCap", limit: 5 });
    assert.equal(result.filters.key, "borrowCap");
    assert.equal(result.parameters[0].key, "borrowCap");
    assert.equal(result.parameterChanges[0].timestampIso, "2026-12-27T18:28:47.000Z");
    await assert.rejects(() => getRiskParameterChanges({ key: "borrow cap" }), /Invalid key/);
  } finally {
    mock.restore();
  }
});

test("index registers the four new tools", () => {
  const src = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  for (const name of [
    "get_top_liquidators",
    "get_account_risk_history",
    "get_protocol_deficit",
    "get_risk_parameter_changes",
  ]) {
    assert.match(src, new RegExp(`"${name}"`));
  }
});
