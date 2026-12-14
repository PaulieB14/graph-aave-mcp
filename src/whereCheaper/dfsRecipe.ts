/**
 * Unsigned DeFi Saver recipe for a loan move.
 *
 * Encoding uses @defisaver/sdk, the same library the v3 contracts tests use.
 * Action names, parameter order, and mainnet ids are checked against
 * defisaver/defisaver-v3-contracts (see dfsRegistry.ts) before calldata is returned.
 * Nothing here signs, simulates, or broadcasts a transaction.
 */

import { createRequire } from "node:module";
import { encodeFunctionData, getAddress, keccak256, parseAbi, toBytes } from "viem";
import { rpcClient } from "../rpcClient.js";
import {
  DFS_CONTRACTS_COMMIT,
  DFS_MAINNET_ACTIONS,
  DFS_MOVE_COVERAGE,
  DFS_RECIPE_EXECUTOR,
} from "./dfsRegistry.js";
import { assertAddress, tokenBySymbol } from "./tokens.js";

const MAX_UINT = ((1n << 256n) - 1n).toString();
const VARIABLE_RATE = 2;
const DEFAULT_BUFFER_BPS = 10;

const AAVE_MARKETS = {
  "aave-v3": {
    label: "Aave V3 Ethereum Core",
    provider: "0x2f39d218133AFaB8F2B819B1066c7E434Ad94E9e" as const,
    useDefault: true,
    family: "aave" as const,
  },
  "aave-v3-lido": {
    label: "Aave V3 Ethereum Lido",
    provider: "0xcfBf336fe147D643B9Cb705648500e101504B16d" as const,
    useDefault: false,
    family: "aave" as const,
  },
  "aave-v3-etherfi": {
    label: "Aave V3 Ethereum EtherFi",
    provider: "0xeBa440B438Ad808101d1c451C1C5322c90BEFCdA" as const,
    useDefault: false,
    family: "aave" as const,
  },
  spark: {
    label: "SparkLend Ethereum",
    provider: "0x02C3eA4e34C0cBd694D2adFa2c690EECbC1793eE" as const,
    useDefault: true,
    family: "spark" as const,
  },
};

const SOURCE_PROTOCOLS = Object.keys(AAVE_MARKETS);
const DEST_AAVE = new Set(SOURCE_PROTOCOLS);
const COMETS: Record<string, `0x${string}`> = {
  USDC: "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
  WETH: "0xA17581A9E3356d9A858b789D68B4d866e593aE94",
  USDT: "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840",
  WSTETH: "0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3",
};

const POOL_ABI = parseAbi([
  "function getPool() view returns (address)",
  "function getReserveData(address asset) view returns (uint256 configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt)",
]);

const DS_PROXY_ABI = parseAbi([
  "function execute(address _target, bytes _data) payable returns (bytes32 response)",
]);

export interface RecipeLeg {
  symbol: string;
  /** Whole-token amount, decimal string. Used to size the flash loan for debt. Withdraws use the full balance. */
  amount: string;
  /** Skip the reserve-id read when the caller already knows the Aave/Spark id. */
  assetId?: number;
}

export interface MorphoMarketParams {
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  /** Wad, 1e18 = 100%. */
  lltv: string;
}

export interface DraftRecipeInput {
  smartWallet: string;
  walletKind?: "safe" | "dsproxy";
  source: string;
  destination: string;
  collateral: RecipeLeg[];
  debt: RecipeLeg;
  /** Extra flash-loan size, in basis points, so accrued interest does not make payback revert. Default 10. */
  debtBufferBps?: number;
  morphoMarket?: MorphoMarketParams;
  fluidVault?: string;
}

export interface RecipeStep {
  index: number;
  action: string;
  summary: string;
}

export interface DraftRecipeResult {
  status: "unsigned-for-review" | "not-encoded";
  submitted: false;
  holdsKeys: false;
  warning: string;
  encoded: boolean;
  reason?: string;
  coverage: typeof DFS_MOVE_COVERAGE;
  contractsCommit: string;
  recipeExecutor?: string;
  walletKind?: "safe" | "dsproxy";
  smartWallet?: string;
  steps?: RecipeStep[];
  transaction?: {
    to: string;
    data: string;
    value: "0";
    chainId: 1;
  };
  dsProxy?: {
    to: string;
    data: string;
    note: string;
  };
  notes?: string[];
}

interface SdkAction {
  name: string;
  contractAddress: string;
  getId: () => string;
}

const require = createRequire(import.meta.url);
const { actions, getAddr, Recipe } = require("@defisaver/sdk") as {
  actions: {
    aaveV3: Record<string, new (...args: any[]) => SdkAction>;
    spark: Record<string, new (...args: any[]) => SdkAction>;
    compoundV3: Record<string, new (...args: any[]) => SdkAction>;
    morphoblue: Record<string, new (...args: any[]) => SdkAction>;
    fluid: Record<string, new (...args: any[]) => SdkAction>;
    flashloan: {
      FLAction: new (inner: SdkAction) => SdkAction;
      BalancerFlashLoanAction: new (tokens: string[], amounts: string[]) => SdkAction;
    };
  };
  getAddr: (name: string) => string;
  Recipe: new (name: string, steps: SdkAction[]) => {
    encodeForDsProxyCall: () => [string, string];
  };
};

type ActionCtor = new (...args: any[]) => SdkAction;
const aaveSdk = actions.aaveV3 as unknown as Record<string, ActionCtor>;
const sparkSdk = actions.spark as unknown as Record<string, ActionCtor>;
const compoundSdk = actions.compoundV3 as unknown as Record<string, ActionCtor>;
const morphoSdk = actions.morphoblue as unknown as Record<string, ActionCtor>;
const fluidSdk = actions.fluid as unknown as Record<string, ActionCtor>;
const flSdk = actions.flashloan as unknown as {
  FLAction: new (inner: SdkAction) => SdkAction;
  BalancerFlashLoanAction: new (tokens: string[], amounts: string[]) => SdkAction;
};

function refused(reason: string): DraftRecipeResult {
  return {
    status: "not-encoded",
    submitted: false,
    holdsKeys: false,
    warning: "No calldata was produced.",
    encoded: false,
    reason,
    coverage: DFS_MOVE_COVERAGE,
    contractsCommit: DFS_CONTRACTS_COMMIT,
  };
}

export function assertSdkMatchesRegistry(action: SdkAction): void {
  const pinned = DFS_MAINNET_ACTIONS[action.name];
  if (!pinned) {
    throw new Error(`${action.name} is not in the pinned DeFi Saver mainnet registry.`);
  }
  const id = action.getId().toLowerCase();
  const expected = keccak256(toBytes(action.name)).slice(0, 10);
  if (id !== pinned.id.toLowerCase() || id !== expected) {
    throw new Error(
      `${action.name} id ${id} does not match the contracts registry ${pinned.id} (keccak ${expected}).`
    );
  }
  const sdkAddress = String(getAddr(action.name)).toLowerCase();
  if (sdkAddress !== pinned.address.toLowerCase()) {
    throw new Error(
      `${action.name} SDK address ${sdkAddress} does not match contracts registry ${pinned.address}.`
    );
  }
}

function toWei(amount: string, decimals: number): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new Error(`Amount must be a positive decimal string, got "${amount}".`);
  }
  const [whole, frac = ""] = trimmed.split(".");
  if (frac.length > decimals) {
    throw new Error(`${amount} has more decimals than the token (${decimals}).`);
  }
  const padded = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || "0");
}

function tokenAddress(symbol: string): `0x${string}` {
  const known = tokenBySymbol(symbol);
  if (!known) {
    throw new Error(`No Ethereum token address is configured for ${symbol}.`);
  }
  return known.address;
}

async function reserveId(provider: `0x${string}`, token: `0x${string}`): Promise<number> {
  const client = rpcClient("ethereum");
  const pool = await client.readContract({
    address: provider,
    abi: POOL_ABI,
    functionName: "getPool",
  });
  const data = await client.readContract({
    address: pool,
    abi: POOL_ABI,
    functionName: "getReserveData",
    args: [token],
  });
  return Number(data[7]);
}

async function idsFor(
  market: (typeof AAVE_MARKETS)[keyof typeof AAVE_MARKETS],
  legs: RecipeLeg[]
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const leg of legs) {
    const key = leg.symbol.toUpperCase();
    if (leg.assetId != null) {
      if (!Number.isInteger(leg.assetId) || leg.assetId < 0 || leg.assetId > 65535) {
        throw new Error(`assetId for ${leg.symbol} must be a uint16.`);
      }
      out.set(key, leg.assetId);
      continue;
    }
    out.set(key, await reserveId(market.provider, tokenAddress(leg.symbol)));
  }
  return out;
}

function payback(family: "aave" | "spark", market: (typeof AAVE_MARKETS)[keyof typeof AAVE_MARKETS], wallet: string, debtToken: string, assetId: number): SdkAction {
  const Ctor = family === "aave" ? aaveSdk.AaveV3PaybackAction : sparkSdk.SparkPaybackAction;
  return new Ctor(
    market.useDefault,
    market.provider,
    MAX_UINT,
    wallet,
    VARIABLE_RATE,
    debtToken,
    assetId,
    false
  );
}

function withdraw(family: "aave" | "spark", market: (typeof AAVE_MARKETS)[keyof typeof AAVE_MARKETS], wallet: string, assetId: number): SdkAction {
  const Ctor = family === "aave" ? aaveSdk.AaveV3WithdrawAction : sparkSdk.SparkWithdrawAction;
  return new Ctor(market.useDefault, market.provider, MAX_UINT, wallet, assetId);
}

function supply(
  family: "aave" | "spark",
  market: (typeof AAVE_MARKETS)[keyof typeof AAVE_MARKETS],
  wallet: string,
  token: string,
  assetId: number,
  amountRef: string
): SdkAction {
  const Ctor = family === "aave" ? aaveSdk.AaveV3SupplyAction : sparkSdk.SparkSupplyAction;
  return new Ctor(market.useDefault, market.provider, amountRef, wallet, token, assetId, true, false);
}

function borrow(
  family: "aave" | "spark",
  market: (typeof AAVE_MARKETS)[keyof typeof AAVE_MARKETS],
  wallet: string,
  assetId: number
): SdkAction {
  const Ctor = family === "aave" ? aaveSdk.AaveV3BorrowAction : sparkSdk.SparkBorrowAction;
  return new Ctor(market.useDefault, market.provider, "$1", wallet, VARIABLE_RATE, assetId, false);
}

function collateralSwitch(
  family: "aave" | "spark",
  market: (typeof AAVE_MARKETS)[keyof typeof AAVE_MARKETS],
  assetIds: number[]
): SdkAction {
  const Ctor = family === "aave" ? aaveSdk.AaveV3CollateralSwitchAction : sparkSdk.SparkCollateralSwitchAction;
  return new Ctor(market.useDefault, market.provider, assetIds.length, assetIds, assetIds.map(() => true));
}

export async function draftDefiSaverRecipe(input: DraftRecipeInput): Promise<DraftRecipeResult> {
  const source = AAVE_MARKETS[input.source as keyof typeof AAVE_MARKETS];
  if (!source) {
    return refused(
      `Source "${input.source}" is not an encoded payback/withdraw market. Encoded sources: ${SOURCE_PROTOCOLS.join(", ")}.`
    );
  }
  if (!input.collateral?.length) return refused("At least one collateral asset is required.");
  if (!input.debt?.symbol || !input.debt.amount) return refused("A debt symbol and amount are required.");
  if (input.collateral.length > 8) return refused("This draft supports at most 8 collateral assets.");

  const destKey = input.destination;
  const destAave = AAVE_MARKETS[destKey as keyof typeof AAVE_MARKETS];
  const encodedDest = destAave || destKey === "compound-v3" || destKey === "morpho-blue" || destKey === "fluid-t1";
  if (!encodedDest) {
    const coverageHit = DFS_MOVE_COVERAGE.find((row) => {
      if (destKey === "liquity-v2") return row.protocol === "Liquity V2";
      if (destKey === "maker") return row.protocol === "Maker";
      if (destKey === "sky") return row.protocol === "Sky";
      if (destKey === "aave-v4") return row.protocol === "Aave V4";
      return false;
    });
    return refused(
      coverageHit
        ? `${coverageHit.protocol} is in the contracts repo (${coverageHit.actions.join(", ")}) but this draft does not encode it. ${coverageHit.note}`
        : `Destination "${destKey}" is not encoded. Encoded destinations: ${[...DEST_AAVE, "compound-v3", "morpho-blue", "fluid-t1"].join(", ")}.`
    );
  }
  if (destAave && input.source === destKey) {
    return refused("Source and destination are the same market.");
  }
  if ((destKey === "morpho-blue" || destKey === "fluid-t1") && input.collateral.length !== 1) {
    return refused(`${destKey} takes one collateral asset. This position has ${input.collateral.length}.`);
  }

  const wallet = assertAddress(input.smartWallet);
  const walletKind = input.walletKind ?? "safe";
  if (walletKind !== "safe" && walletKind !== "dsproxy") {
    return refused('walletKind must be "safe" or "dsproxy".');
  }
  const bufferBps = input.debtBufferBps ?? DEFAULT_BUFFER_BPS;
  if (!Number.isInteger(bufferBps) || bufferBps < 0 || bufferBps > 100) {
    return refused("debtBufferBps must be an integer from 0 to 100.");
  }

  const debtTokenInfo = tokenBySymbol(input.debt.symbol);
  if (!debtTokenInfo) return refused(`No Ethereum token address is configured for debt ${input.debt.symbol}.`);
  const debtWei = toWei(input.debt.amount, debtTokenInfo.decimals);
  if (debtWei <= 0n) return refused("Debt amount must be positive.");
  const flashWei = debtWei + (debtWei * BigInt(bufferBps)) / 10000n;

  const sourceIds = await idsFor(source, [...input.collateral, input.debt]);
  let destIds = sourceIds;
  if (destAave && destAave.provider.toLowerCase() !== source.provider.toLowerCase()) {
    destIds = await idsFor(destAave, [...input.collateral, input.debt]);
  }

  const steps: RecipeStep[] = [];
  const built: SdkAction[] = [];
  const push = (action: SdkAction, summary: string) => {
    assertSdkMatchesRegistry(action);
    built.push(action);
    steps.push({ index: built.length, action: action.name, summary });
  };

  push(
    new flSdk.FLAction(new flSdk.BalancerFlashLoanAction([debtTokenInfo.address], [flashWei.toString()])),
    `Balancer flash loan ${flashWei.toString()} wei of ${input.debt.symbol} (debt plus ${bufferBps} bps). FLAction source id is Balancer, enum value 2.`
  );
  push(
    payback(source.family, source, wallet, debtTokenInfo.address, sourceIds.get(input.debt.symbol.toUpperCase())!),
    `Pay back variable ${input.debt.symbol} on ${source.label}. Amount is uint256 max, which uses the wallet balance and Aave/Spark repay caps at the outstanding debt.`
  );

  const suppliedIds: number[] = [];
  for (const leg of input.collateral) {
    const id = sourceIds.get(leg.symbol.toUpperCase());
    if (id == null) return refused(`Missing reserve id for ${leg.symbol}.`);
    const token = tokenAddress(leg.symbol);
    push(
      withdraw(source.family, source, wallet, id),
      `Withdraw the full ${leg.symbol} balance from ${source.label} to the smart wallet.`
    );
    const withdrawIndex = built.length;
    if (destAave) {
      const destId = destIds.get(leg.symbol.toUpperCase());
      if (destId == null) return refused(`Missing destination reserve id for ${leg.symbol}.`);
      suppliedIds.push(destId);
      push(
        supply(destAave.family, destAave, wallet, token, destId, `$${withdrawIndex}`),
        `Supply the withdrawn ${leg.symbol} (piped from action ${withdrawIndex}) to ${destAave.label}.`
      );
    } else if (destKey === "compound-v3") {
      const comet = COMETS[input.debt.symbol.toUpperCase()];
      if (!comet) {
        return refused(`Compound v3 draft supports debt ${Object.keys(COMETS).join(", ")}.`);
      }
      push(
        new compoundSdk.CompoundV3SupplyAction(comet, token, `$${withdrawIndex}`, wallet, wallet),
        `Supply the withdrawn ${leg.symbol} to Compound v3 ${input.debt.symbol} (${comet}).`
      );
    } else if (destKey === "morpho-blue") {
      const market = input.morphoMarket;
      if (!market) return refused("morphoMarket is required: loanToken, collateralToken, oracle, irm, lltv.");
      const loan = assertAddress(market.loanToken);
      const coll = assertAddress(market.collateralToken);
      const oracle = assertAddress(market.oracle);
      const irm = assertAddress(market.irm);
      if (coll.toLowerCase() !== token.toLowerCase() || loan.toLowerCase() !== debtTokenInfo.address.toLowerCase()) {
        return refused("morphoMarket tokens must match the collateral and debt symbols.");
      }
      if (!/^\d+$/.test(market.lltv)) return refused("morphoMarket.lltv must be a wad integer string.");
      push(
        new morphoSdk.MorphoBlueSupplyCollateralAction(loan, coll, oracle, irm, market.lltv, `$${withdrawIndex}`, wallet, wallet),
        `Supply ${leg.symbol} as Morpho Blue collateral. LLTV ${market.lltv} is taken from the caller, not invented.`
      );
    } else if (destKey === "fluid-t1") {
      if (!input.fluidVault) return refused("fluidVault is required for a Fluid Vault T1 open.");
      const vault = assertAddress(input.fluidVault);
      if (leg.symbol.toUpperCase() === "ETH") {
        return refused("This draft does not unwrap WETH into a native-ETH Fluid vault.");
      }
      push(
        new fluidSdk.FluidVaultT1OpenAction(vault, `$${withdrawIndex}`, "$1", wallet, wallet, false, token),
        `Open Fluid Vault T1 ${vault} with the withdrawn ${leg.symbol} and borrow the flash-loaned ${input.debt.symbol}.`
      );
    }
  }

  if (destAave) {
    push(
      collateralSwitch(destAave.family, destAave, suppliedIds),
      `Enable the supplied assets as collateral. Supply's enableAsColl flag is ignored by the contract.`
    );
    push(
      borrow(destAave.family, destAave, wallet, destIds.get(input.debt.symbol.toUpperCase())!),
      `Borrow the flash-loaned ${input.debt.symbol} amount (piped from action 1) on ${destAave.label} so the flash loan can be repaid.`
    );
  } else if (destKey === "compound-v3") {
    const comet = COMETS[input.debt.symbol.toUpperCase()]!;
    push(
      new compoundSdk.CompoundV3BorrowAction(comet, "$1", wallet, wallet),
      `Borrow the flash-loaned ${input.debt.symbol} from Compound v3 ${comet}.`
    );
  } else if (destKey === "morpho-blue") {
    const market = input.morphoMarket!;
    push(
      new morphoSdk.MorphoBlueBorrowAction(
        assertAddress(market.loanToken),
        assertAddress(market.collateralToken),
        assertAddress(market.oracle),
        assertAddress(market.irm),
        market.lltv,
        "$1",
        wallet,
        wallet
      ),
      `Borrow the flash-loaned ${input.debt.symbol} from the Morpho Blue market.`
    );
  }

  if (String(getAddr("RecipeExecutor")).toLowerCase() !== DFS_RECIPE_EXECUTOR.toLowerCase()) {
    throw new Error("SDK RecipeExecutor address does not match the contracts registry.");
  }
  for (const action of built) assertSdkMatchesRegistry(action);

  const recipe = new Recipe(`Move ${input.debt.symbol} from ${input.source} to ${destKey}`, built as never[]);
  const encoded = recipe.encodeForDsProxyCall() as [string, string];
  const target = getAddress(encoded[0]);
  const data = encoded[1];
  if (target.toLowerCase() !== DFS_RECIPE_EXECUTOR.toLowerCase()) {
    throw new Error("Encoded recipe target is not RecipeExecutor.");
  }
  if (!data.startsWith("0x")) throw new Error("Recipe calldata was empty.");

  const dsProxyData = encodeFunctionData({
    abi: DS_PROXY_ABI,
    functionName: "execute",
    args: [target, data as `0x${string}`],
  });

  return {
    status: "unsigned-for-review",
    submitted: false,
    holdsKeys: false,
    warning:
      "UNSIGNED CALLDATA for review. This server did not simulate, sign, or submit it, and it does not hold keys. A smart wallet must execute it. If the destination cannot hold the debt, the transaction reverts.",
    encoded: true,
    coverage: DFS_MOVE_COVERAGE,
    contractsCommit: DFS_CONTRACTS_COMMIT,
    recipeExecutor: target,
    walletKind,
    smartWallet: wallet,
    steps,
    transaction: walletKind === "safe"
      ? { to: target, data, value: "0", chainId: 1 }
      : { to: wallet, data: dsProxyData, value: "0", chainId: 1 },
    dsProxy: {
      to: wallet,
      data: dsProxyData,
      note: "DSProxy.execute(RecipeExecutor, recipe calldata). A Safe sends the recipe calldata to RecipeExecutor directly.",
    },
    notes: [
      `Contracts reference: defisaver/defisaver-v3-contracts@${DFS_CONTRACTS_COMMIT}.`,
      "Flash loan is Balancer (FLSource.BALANCER = 2), which charges no fee. The borrowed amount is the debt plus the buffer.",
      "Payback amount is uint256 max. The action uses the wallet's debt-token balance; Aave and Spark repay only the outstanding debt.",
      "Withdraw amount is uint256 max. The following supply or open uses that action's return value, not a guessed balance.",
      "The new debt is the flash-loan size, which is larger than the old debt by the buffer, so the flash loan can be repaid after interest.",
      "Run where_is_cheaper before signing. This draft does not check max LTV, liquidity, or health factor.",
    ],
  };
}
