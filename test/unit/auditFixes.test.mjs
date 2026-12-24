import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const registry = await import("../../build/v4Registry.js");
const hf = await import("../../build/healthFactor.js");
const input = await import("../../build/inputCheck.js");
const chains = await import("../../build/subgraphs.js");

test("unknown spoke names throw and list valid names", () => {
  assert.throws(
    () => registry.resolveSpoke("ethereum", "Bluechip SentoraX"),
    /Unknown spoke "Bluechip SentoraX".*Main/
  );
});

test("Bluechip is ambiguous and Bluechip Sentora resolves to the Sentora spoke", () => {
  assert.throws(() => registry.resolveSpoke("ethereum", "Bluechip"), /ambiguous/);
  const sentora = registry.resolveSpoke("ethereum", "Bluechip Sentora");
  assert.equal(sentora.address, "0xa37e7cdc557f3c7f745fb3f337b6439979662c46");
  assert.equal(sentora.displayName, "Bluechip (Sentora)");
  const core = registry.resolveSpoke("ethereum", "0x973a023A77420ba610f06b3858aD991Df6d85A08");
  assert.equal(core.displayName, "Bluechip");
});

test("Sentora and Global Dollar hubs resolve", () => {
  assert.equal(registry.resolveHub("ethereum", "Sentora").address, "0xd138fcb0e8c52fdbb2ac4573fa4d8925cf11e9c2");
  assert.equal(registry.resolveHub("ethereum", "Global Dollar").address, "0x62d63197660c080236193ca60b70e49a08e90368");
  assert.throws(() => registry.resolveHub("ethereum", "Coinbase"), /Unknown hub/);
  assert.equal(registry.resolveHub("avalanche", "Core").address, "0xd07369fae4a5bb13c9ce446b052c7867b1abdf6e");
});

test("V3 health factor uses 8-decimal USD prices and currentTotalDebt", () => {
  // WBTC collateral and USDT debt. Old simulate code divided V3 prices by 1e18
  // and ignored currentTotalDebt when variable+stable were passed separately.
  const legs = [
    {
      symbol: "WBTC",
      decimals: 8,
      price: hf.oraclePrice("9500000000000", "v3"),
      liquidationThreshold: 0.78,
      aTokenBalance: "100000000",
      usageAsCollateral: true,
      totalDebt: "0",
    },
    {
      symbol: "USDT",
      decimals: 6,
      price: hf.oraclePrice("100000000", "v3"),
      liquidationThreshold: 0.8,
      aTokenBalance: "0",
      usageAsCollateral: false,
      totalDebt: hf.debtRaw({ currentTotalDebt: "50000000000", currentVariableDebt: "0", currentStableDebt: "0" }),
    },
  ];
  const book = hf.computeHealthFactor(legs);
  // 1 WBTC * 95000 * 0.78 / 50000 USDT = 1.482
  assert.equal(book.healthFactor.toFixed(4), "1.4820");
  const missedDebt = hf.computeHealthFactor(legs.map((leg) => leg.symbol === "USDT" ? { ...leg, totalDebt: "0" } : leg));
  assert.equal(missedDebt.healthFactor, null);
});

test("price change on an asset the wallet does not hold is flagged", () => {
  const legs = [{
    symbol: "WETH",
    decimals: 18,
    price: 3000,
    liquidationThreshold: 0.8,
    aTokenBalance: "1000000000000000000",
    usageAsCollateral: true,
    totalDebt: "0",
  }, {
    symbol: "USDC",
    decimals: 6,
    price: 1,
    liquidationThreshold: 0.8,
    aTokenBalance: "0",
    usageAsCollateral: false,
    totalDebt: "1000000000",
  }];
  const held = hf.simulatePriceChange(legs, "WETH", -10);
  const missing = hf.simulatePriceChange(legs, "NOTATOKEN", -10);
  assert.equal(held.assetHeld, true);
  assert.equal(missing.assetHeld, false);
  assert.equal(missing.simulated.healthFactor, missing.current.healthFactor);
});

test("invalid addresses, hashes, and reserve ids are rejected", () => {
  assert.throws(() => input.requireAddress("notanaddress"), /Invalid address/);
  assert.throws(() => input.requireTxHash("0xdead"), /Invalid txHash/);
  assert.throws(() => input.requireReserveId("bogus"), /Invalid reserveId/);
  assert.equal(input.requireAddress("0x1a7cf3d72c57e54787c81e5bf5fed2bd82e9c5b1"), "0x1a7cf3d72c57e54787c81e5bf5fed2bd82e9c5b1");
  const dual = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb480x2f39d218133afab8f2b819b1066c7e434ad94e9e";
  assert.equal(input.requireReserveId(dual), dual);
  assert.equal(input.requireSymbol("wstETH"), "wstETH");
  assert.equal(input.requireSymbol("USD₮0"), "USD₮0");
  assert.throws(() => input.requireSymbol("USDC\" } evil"), /Invalid symbol/);
});

test("spoke hub lists match the live reserve hubs", async () => {
  const registry = await import("../../build/v4Registry.js");
  assert.deepEqual(registry.resolveSpoke("ethereum", "Main").hubs, ["Core"]);
  assert.deepEqual(registry.resolveSpoke("ethereum", "Ethena Correlated").hubs, ["Plus"]);
  assert.deepEqual(registry.resolveSpoke("ethereum", "PAXG Gold").hubs, ["Global Dollar"]);
  assert.deepEqual(registry.resolveSpoke("ethereum", "RLUSD Yield").hubs, ["Sentora"]);
  assert.deepEqual(registry.resolveSpoke("ethereum", "USDG Pendle").hubs, ["Global Dollar", "Core"]);
});

test("V3 reserve detail query does not request sToken", () => {
  const src = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  assert.match(src, /V3 reserves can have a null sToken/);
  assert.match(src, /const sTokenField = v3Only \? ""/);
});

test("omnigraph tools do not stamp the Ethereum deployment on every network", () => {
  const src = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /deployment: V4_OMNIGRAPH_DEPLOYMENT_ID/);
});

test("Fantom stays listed and is marked unavailable", () => {
  assert.ok(chains.LENDING_CHAIN_NAMES.includes("fantom"));
  assert.match(chains.CHAINS.fantom.unavailableReason, /no allocations/);
});

test("hub flow source rejects unresolved spoke filters", () => {
  const src = readFileSync(new URL("../../src/v4HubFlows.ts", import.meta.url), "utf8");
  assert.match(src, /resolveSpoke\(network, args\.spokeName\)/);
  assert.doesNotMatch(src, /if \(spokeAddr\) whereParts\.push/);
});

test("risk premium notes no longer claim ray units", () => {
  const index = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  assert.match(index, /riskPremium is in basis points/);
  assert.doesNotMatch(index, /riskPremium values are raw ray/);
});
