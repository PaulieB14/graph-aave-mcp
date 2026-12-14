import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256, toBytes } from "viem";
import { DFS_MAINNET_ACTIONS } from "../../build/whereCheaper/dfsRegistry.js";
import { draftDefiSaverRecipe } from "../../build/whereCheaper/dfsRecipe.js";

const WALLET = "0x1111111111111111111111111111111111111111";

test("pinned DeFi Saver action ids are bytes4(keccak256(name))", () => {
  for (const [name, row] of Object.entries(DFS_MAINNET_ACTIONS)) {
    if (name === "RecipeExecutor") continue;
    assert.equal(keccak256(toBytes(name)).slice(0, 10), row.id, name);
  }
});

test("an Aave V3 to Spark move encodes unsigned RecipeExecutor calldata", async () => {
  const result = await draftDefiSaverRecipe({
    smartWallet: WALLET,
    walletKind: "safe",
    source: "aave-v3",
    destination: "spark",
    collateral: [
      { symbol: "WETH", amount: "35", assetId: 0 },
      { symbol: "cbBTC", amount: "1.5", assetId: 1 },
    ],
    debt: { symbol: "USDC", amount: "60000", assetId: 2 },
    debtBufferBps: 10,
  });
  assert.equal(result.encoded, true);
  assert.equal(result.submitted, false);
  assert.equal(result.holdsKeys, false);
  assert.equal(result.status, "unsigned-for-review");
  assert.equal(result.transaction.to.toLowerCase(), DFS_MAINNET_ACTIONS.RecipeExecutor.address.toLowerCase());
  assert.match(result.warning, /UNSIGNED/);
  assert.deepEqual(result.steps.map((step) => step.action), [
    "FLAction",
    "AaveV3Payback",
    "AaveV3Withdraw",
    "SparkSupply",
    "AaveV3Withdraw",
    "SparkSupply",
    "SparkCollateralSwitch",
    "SparkBorrow",
  ]);
  assert.match(result.steps[1].summary, /uint256 max/);
  assert.match(result.transaction.data, /^0x[0-9a-fA-F]+$/);
  assert.ok(result.transaction.data.length > 200);
});

test("Liquity, two-collateral Morpho, and a same-market move are not encoded", async () => {
  const liquity = await draftDefiSaverRecipe({
    smartWallet: WALLET,
    source: "aave-v3",
    destination: "liquity-v2",
    collateral: [{ symbol: "WETH", amount: "1", assetId: 0 }],
    debt: { symbol: "USDC", amount: "1000", assetId: 1 },
  });
  assert.equal(liquity.encoded, false);
  assert.match(liquity.reason, /BOLD/);
  assert.equal(liquity.transaction, undefined);

  const morpho = await draftDefiSaverRecipe({
    smartWallet: WALLET,
    source: "aave-v3",
    destination: "morpho-blue",
    collateral: [
      { symbol: "WETH", amount: "1", assetId: 0 },
      { symbol: "cbBTC", amount: "1", assetId: 1 },
    ],
    debt: { symbol: "USDC", amount: "1000", assetId: 2 },
  });
  assert.equal(morpho.encoded, false);
  assert.match(morpho.reason, /one collateral/);

  const same = await draftDefiSaverRecipe({
    smartWallet: WALLET,
    source: "spark",
    destination: "spark",
    collateral: [{ symbol: "WETH", amount: "1", assetId: 0 }],
    debt: { symbol: "USDC", amount: "1000", assetId: 1 },
  });
  assert.equal(same.encoded, false);
  assert.match(same.reason, /same market/);
});
