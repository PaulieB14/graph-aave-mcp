/**
 * Mainnet action ids and addresses copied from
 * defisaver/defisaver-v3-contracts `addresses/mainnet.json`
 * at commit 1cd803df4023a0e892fcf6aa6e5b72cdeea68a62 (2026-12-03).
 *
 * An action id is bytes4(keccak256(action name)). RecipeExecutor looks the
 * address up from DFSRegistry by that id. The draft refuses to emit calldata
 * if @defisaver/sdk disagrees with this table.
 */
export interface DfsActionRecord {
  address: `0x${string}`;
  id: `0x${string}`;
  path: string;
}

export const DFS_CONTRACTS_COMMIT = "1cd803df4023a0e892fcf6aa6e5b72cdeea68a62";

export const DFS_RECIPE_EXECUTOR = "0x6e7dEde13E011Eee74E0c731A06c158377fc1Cae" as const;

export const DFS_MAINNET_ACTIONS: Record<string, DfsActionRecord> = {
  RecipeExecutor: {
    address: DFS_RECIPE_EXECUTOR,
    id: "0x4c69ee1e",
    path: "contracts/core/RecipeExecutor.sol",
  },
  FLAction: {
    address: "0x9cA3983b3bD35609B78686BEDe00f70058f3aF0b",
    id: "0xbcab5e2a",
    path: "contracts/actions/flashloan/FLAction.sol",
  },
  AaveV3Payback: {
    address: "0xe29265217D65F5a2ae41972E09C13E107D049004",
    id: "0x17683e81",
    path: "contracts/actions/aaveV3/AaveV3Payback.sol",
  },
  AaveV3Withdraw: {
    address: "0x9D4e4b26A5E2e6Dad30C5d95F5cE78A8310F04C2",
    id: "0x72a6498a",
    path: "contracts/actions/aaveV3/AaveV3Withdraw.sol",
  },
  AaveV3Supply: {
    address: "0x91b3fCCEA2f2e0622Cc1fb54E12f5ac5aAa55a87",
    id: "0xfc33bf00",
    path: "contracts/actions/aaveV3/AaveV3Supply.sol",
  },
  AaveV3Borrow: {
    address: "0x7079ba1Bd00EeFCD2a260BbD6D088230505e3858",
    id: "0x9e9290b1",
    path: "contracts/actions/aaveV3/AaveV3Borrow.sol",
  },
  AaveV3CollateralSwitch: {
    address: "0x54A4d6cB567B2C6CDe4687c361b24fd912695DAb",
    id: "0xbffa4e35",
    path: "contracts/actions/aaveV3/AaveV3CollateralSwitch.sol",
  },
  SparkPayback: {
    address: "0x3a0F7Ca5cCf15aF19147F71de5fc84DC195f149f",
    id: "0x5b717c1d",
    path: "contracts/actions/spark/SparkPayback.sol",
  },
  SparkWithdraw: {
    address: "0x1e3187d89e79B5c411D710E0fdF2709517852600",
    id: "0xe9d31142",
    path: "contracts/actions/spark/SparkWithdraw.sol",
  },
  SparkSupply: {
    address: "0xD10608B45718437082B9aF5DdC498080ad63Ac9E",
    id: "0x92e0c47c",
    path: "contracts/actions/spark/SparkSupply.sol",
  },
  SparkBorrow: {
    address: "0x7a0207c1b5864B41629abBA4137b82a69F21F34d",
    id: "0x9bc097ab",
    path: "contracts/actions/spark/SparkBorrow.sol",
  },
  SparkCollateralSwitch: {
    address: "0xA859Dff8BCEE9C6daaEF5d0eCCb25219Da4B62b4",
    id: "0x85f16e59",
    path: "contracts/actions/spark/SparkCollateralSwitch.sol",
  },
  CompV3Supply: {
    address: "0xcc073e12fE8d8035389954Bf2BF6C3AAcaDaDC39",
    id: "0x71643f58",
    path: "contracts/actions/compoundV3/CompV3Supply.sol",
  },
  CompV3Borrow: {
    address: "0xd3e87D6b69d09527624919d6d68868331Ae39Df6",
    id: "0xbb9f4021",
    path: "contracts/actions/compoundV3/CompV3Borrow.sol",
  },
  MorphoBlueSupplyCollateral: {
    address: "0x1cdAC5D4b207e8DBd308504BbedD5D1BD19D26ac",
    id: "0xc69d5942",
    path: "contracts/actions/morpho-blue/MorphoBlueSupplyCollateral.sol",
  },
  MorphoBlueBorrow: {
    address: "0xcc05A3e06DA9Bd2827C7e86a96C63EAda3935AA0",
    id: "0xf82d8814",
    path: "contracts/actions/morpho-blue/MorphoBlueBorrow.sol",
  },
  FluidVaultT1Open: {
    address: "0x48a3cBc7cF4E8e5CB8A09b79b9c7FcE8256E0bb3",
    id: "0x35b25e65",
    path: "contracts/actions/fluid/vaultT1/FluidVaultT1Open.sol",
  },
  LiquityV2Open: {
    address: "0x32491148a6DE3c4D7F8E025721146960373eC5C9",
    id: "0x2dfc4d0b",
    path: "contracts/actions/liquityV2/trove/LiquityV2Open.sol",
  },
};

/** Protocols this draft will encode, and the actions a move uses. */
export const DFS_MOVE_COVERAGE = [
  {
    protocol: "Aave V3",
    encoded: true,
    markets: "Ethereum Core (default market), Lido, EtherFi",
    actions: ["AaveV3Payback", "AaveV3Withdraw", "AaveV3Supply", "AaveV3Borrow", "AaveV3CollateralSwitch"],
    note: "Core uses the contract's default market. Lido and EtherFi pass their PoolAddressesProvider. AaveV3Supply ignores enableAsColl; the recipe calls AaveV3CollateralSwitch after the supplies.",
  },
  {
    protocol: "Spark",
    encoded: true,
    markets: "SparkLend Ethereum",
    actions: ["SparkPayback", "SparkWithdraw", "SparkSupply", "SparkBorrow", "SparkCollateralSwitch"],
    note: "Same parameter layout as Aave V3. Default market is the Spark PoolAddressesProvider.",
  },
  {
    protocol: "Compound v3",
    encoded: true,
    markets: "USDC, WETH, USDT, and wstETH Comet markets as the debt asset",
    actions: ["CompV3Supply", "CompV3Borrow"],
    note: "Destination only. Collateral is supplied to the Comet; the base asset is borrowed to repay the flash loan.",
  },
  {
    protocol: "Morpho Blue",
    encoded: true,
    markets: "One listed market, passed as MarketParams (loan token, collateral token, oracle, irm, lltv)",
    actions: ["MorphoBlueSupplyCollateral", "MorphoBlueBorrow"],
    note: "One collateral asset. A basket of WETH plus cbBTC does not fit one Morpho market.",
  },
  {
    protocol: "Fluid",
    encoded: true,
    markets: "One Vault T1 (single collateral, single debt), by vault address",
    actions: ["FluidVaultT1Open"],
    note: "Native-ETH vaults are not encoded from a WETH Aave position. Two-token smart vaults are not encoded.",
  },
  {
    protocol: "Liquity V2",
    encoded: false,
    markets: "WETH, wstETH, rETH branches",
    actions: ["LiquityV2Open"],
    note: "The action exists, but the debt asset is BOLD and the interest rate is chosen by the borrower. This draft does not invent that rate or treat BOLD as USDC.",
  },
  {
    protocol: "Maker",
    encoded: false,
    markets: "MCD vaults",
    actions: ["McdOpen", "McdSupply", "McdGenerate", "McdPayback", "McdWithdraw"],
    note: "Maker actions exist. Debt would be DAI. A USDC position is not encoded as a DAI vault.",
  },
  {
    protocol: "Sky",
    encoded: false,
    markets: "Staking engine",
    actions: ["SkyStake", "SkyStakingEngineStake"],
    note: "Sky actions in the contracts repo are staking, not a borrow market.",
  },
  {
    protocol: "Aave V4",
    encoded: false,
    markets: "Delegate borrow and withdraw",
    actions: ["AaveV4DelegateBorrow", "AaveV4DelegateWithdraw"],
    note: "The contracts repo has delegate actions, not a simple supply/borrow pair. This draft does not encode a V4 move.",
  },
] as const;
