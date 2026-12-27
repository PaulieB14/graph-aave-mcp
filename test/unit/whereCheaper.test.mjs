import { test } from "node:test";
import assert from "node:assert/strict";
import { comparePosition } from "../../build/whereCheaper/compare.js";
import { applyLiveOraclePrices, oracleToUsd } from "../../build/whereCheaper/sources.js";
import { whereIsCheaper } from "../../build/whereCheaper/index.js";

function position(overrides = {}) {
  return {
    chainId: 1,
    protocol: "Aave V3",
    market: "Ethereum Core",
    source: "fixture",
    user: "0xabc",
    healthFactor: 1.8,
    healthFactorSource: "fixture",
    collateralUsd: 20000,
    debtUsd: 8000,
    collateral: [
      {
        symbol: "WETH",
        amount: 10,
        amountUsd: 20000,
        apyPct: 0,
        maxLtv: 0.8,
        liquidationThreshold: 0.83,
        collateralEnabled: true,
      },
    ],
    debt: [
      {
        symbol: "USDC",
        amount: 8000,
        amountUsd: 8000,
        apyPct: 5,
        maxLtv: null,
        liquidationThreshold: null,
        collateralEnabled: false,
      },
    ],
    ...overrides,
  };
}

function quote(overrides = {}) {
  return {
    id: "compound-usdc",
    protocol: "Compound v3",
    market: "Compound v3 USDC",
    source: "fixture",
    chainId: 1,
    kind: "borrow-market",
    debtSymbol: "USDC",
    collateral: [
      { symbol: "WETH", maxLtv: 0.8, liquidationThreshold: 0.9, supplyApyPct: 0 },
    ],
    borrowApyPct: 3,
    supplySymbol: null,
    supplyApyPct: null,
    availableLiquidityUsd: 1_000_000,
    rateKind: "protocol-apy",
    openToUser: true,
    notes: [],
    ...overrides,
  };
}

test("oracle prices use 8 decimals below 1e15 and 18 decimals above it", () => {
  assert.equal(oracleToUsd(100_000_000n), 1);
  assert.ok(Math.abs(oracleToUsd(145734553607n) - 1457.34553607) < 1e-6);
  assert.ok(Math.abs(oracleToUsd(4680663751248n) - 46806.63751248) < 1e-4);
  assert.equal(oracleToUsd(10n ** 18n), 1);
  assert.equal(oracleToUsd(0n), null);
});

test("a cheaper borrow that fits LTV, liquidity, and health factor is recommended", () => {
  const result = comparePosition(position(), [quote()]);
  assert.equal(result.suggestion?.recommendMove, true);
  assert.equal(result.suggestion?.protocol, "Compound v3");
  assert.equal(result.suggestion?.borrowDeltaPct, 2);
  assert.equal(result.suggestion?.borrowSavingsUsdPerYear, 160);
  assert.match(result.suggestion.text, /Compound v3 borrows USDC against WETH 2.00% cheaper/);
  assert.match(result.suggestion.text, /est\. savings \$160\/yr on \$8,000 debt/);
  assert.match(result.suggestion.text, /health factor 2.25/);
});

test("collateral yield that cancels the borrow saving is not a recommended move", () => {
  const yielding = position({
    collateral: [
      {
        symbol: "WETH",
        amount: 10,
        amountUsd: 10000,
        apyPct: 2,
        maxLtv: 0.8,
        liquidationThreshold: 0.85,
        collateralEnabled: true,
      },
      {
        symbol: "cbBTC",
        amount: 0.2,
        amountUsd: 10000,
        apyPct: 0,
        maxLtv: 0.8,
        liquidationThreshold: 0.85,
        collateralEnabled: true,
      },
    ],
    collateralUsd: 20000,
  });
  const both = quote({
    collateral: [
      { symbol: "WETH", maxLtv: 0.8, liquidationThreshold: 0.85, supplyApyPct: 0 },
      { symbol: "cbBTC", maxLtv: 0.8, liquidationThreshold: 0.85, supplyApyPct: 0 },
    ],
  });
  const result = comparePosition(yielding, [both]);
  assert.equal(result.suggestion, null);
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0].recommendMove, false);
  assert.equal(result.suggestions[0].borrowSavingsUsdPerYear, 160);
  assert.equal(result.suggestions[0].netSavingsUsdPerYear, -40);
  assert.match(result.suggestions[0].text, /Net of collateral yield/);
});

test("max LTV, liquidity, a missing rate, and a different debt asset do not become savings", () => {
  const base = position();
  const tight = quote({ id: "tight", market: "Tight", borrowApyPct: 1, collateral: [
    { symbol: "WETH", maxLtv: 0.3, liquidationThreshold: 0.4, supplyApyPct: 0 },
  ] });
  const dry = quote({ id: "dry", market: "Dry", availableLiquidityUsd: 1000 });
  const missing = quote({ id: "missing", market: "Missing", borrowApyPct: null });
  const bold = quote({
    id: "liquity",
    protocol: "Liquity V2",
    market: "WETH branch",
    debtSymbol: "BOLD",
    borrowApyPct: 1,
    rateKind: "user-set-average",
    notes: ["average trove rate"],
  });
  const result = comparePosition(base, [tight, dry, missing, bold]);
  assert.equal(result.suggestion, null);
  assert.equal(result.suggestions.length, 0);
  assert.ok(result.blocked.some((row) => row.market === "Tight" && /max LTV/.test(row.reason)));
  assert.ok(result.blocked.some((row) => row.market === "Dry" && /liquidity/.test(row.reason)));
  assert.ok(result.blocked.some((row) => row.market === "Missing" && /unavailable/.test(row.reason)));
  assert.ok(result.otherDebtAsset.some((row) => row.symbol === "BOLD" && row.apyPct === 1));
  assert.equal(result.suggestions.find((row) => row.protocol === "Liquity V2"), undefined);
});

test("a 0.10 point gap is below the default 0.25 point bar", () => {
  const result = comparePosition(position(), [quote({ borrowApyPct: 4.9 })]);
  assert.equal(result.suggestion, null);
  assert.match(result.blocked[0].reason, /below the 0.25%/);
});

test("ETH collateral on Fluid matches a WETH position and says the asset is listed as ETH", () => {
  const result = comparePosition(position(), [quote({
    protocol: "Fluid",
    market: "ETH/USDC vault 1",
    collateral: [{
      symbol: "WETH",
      listedAs: "ETH",
      maxLtv: 0.85,
      liquidationThreshold: 0.9,
      supplyApyPct: 1,
    }],
  })]);
  assert.equal(result.suggestion?.recommendMove, true);
  assert.ok(result.suggestion.warnings.some((warning) => /listed there as ETH/.test(warning)));
});

test("a market with no risk parameters is blocked instead of treated as safe", () => {
  const result = comparePosition(position(), [quote({
    protocol: "Aave V4",
    market: "Bluechip USDC",
    collateral: [{ symbol: "WETH", maxLtv: null, liquidationThreshold: null, supplyApyPct: 1 }],
    notes: ["no max LTV in the payload"],
  })]);
  assert.equal(result.suggestion, null);
  assert.match(result.blocked[0].reason, /max LTV or liquidation threshold unavailable/);
  assert.match(result.blocked[0].reason, /no max LTV/);
});

test("live oracle prices replace a stale cbBTC subgraph snapshot before LTV is compared", () => {
  const stale = position({
    collateralUsd: 103876,
    debtUsd: 18000,
    collateral: [
      {
        symbol: "cbBTC",
        amount: 1,
        amountUsd: 103876,
        apyPct: 0,
        maxLtv: 0.73,
        liquidationThreshold: 0.78,
        collateralEnabled: true,
      },
    ],
    debt: [
      {
        symbol: "USDT",
        amount: 18000,
        amountUsd: 18000,
        apyPct: 5,
        maxLtv: null,
        liquidationThreshold: null,
        collateralEnabled: false,
      },
    ],
  });
  const staleLtv = stale.debtUsd / stale.collateralUsd;
  assert.ok(staleLtv < 0.18);

  const live = applyLiveOraclePrices(stale, new Map([
    ["CBBTC", 49995],
    ["USDT", 1],
  ]));
  assert.equal(live.collateral[0].amountUsd, 49995);
  assert.equal(live.collateralUsd, 49995);
  assert.equal(live.debtUsd, 18000);
  const liveLtv = live.debtUsd / live.collateralUsd;
  assert.ok(liveLtv > 0.35 && liveLtv < 0.37);

  const morpho = quote({
    id: "morpho-cbbtc-usdt",
    protocol: "Morpho Blue",
    market: "cbBTC/USDT",
    debtSymbol: "USDT",
    collateral: [{ symbol: "cbBTC", maxLtv: 0.86, liquidationThreshold: 0.86, supplyApyPct: 0 }],
    borrowApyPct: 3,
  });
  const staleFit = comparePosition(stale, [morpho]);
  const liveFit = comparePosition(live, [morpho]);
  assert.ok((staleFit.suggestions[0]?.healthFactor ?? 0) > (liveFit.suggestions[0]?.healthFactor ?? 0));
  assert.ok((liveFit.suggestions[0]?.ltv ?? 0) > 0.35);
});

test("an unimplemented chain returns the gap and no rates", async () => {
  const result = await whereIsCheaper({ chain: "base", userAddress: "0xa6f8509C623e23019f52F8E5d7776Ca05641c359" });
  assert.equal(result.position, null);
  assert.equal(result.suggestion, null);
  assert.equal(result.sources.length, 0);
  assert.match(result.gaps[0], /not queried yet/);
  assert.match(result.defisaverRecipe.note, /draft_defisaver_recipe/);
});
