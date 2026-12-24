/**
 * On-chain health factor for V2 and V3. V3 base units are 8-decimal USD.
 * V2 base units are 18-decimal ETH. Health factor is 18 decimals on both.
 */
import { parseAbi, getAddress } from "viem";
import { getLiveUserAccountData } from "./viewContracts.js";
import { rpcClient, withRpcRetry } from "./rpcClient.js";
import { requireAddress } from "./inputCheck.js";

const POOL_ABI = parseAbi([
  "function getUserAccountData(address user) view returns (uint256 totalCollateralBase, uint256 totalDebtBase, uint256 availableBorrowsBase, uint256 currentLiquidationThreshold, uint256 ltv, uint256 healthFactor)",
  "function getReservesList() view returns (address[])",
  "function getAddressesProvider() view returns (address)",
]);
const PROVIDER_ABI = parseAbi([
  "function getPriceOracle() view returns (address)",
  "function getAddress(bytes32 id) view returns (address)",
]);
const ORACLE_ABI = parseAbi([
  "function getAssetPrice(address asset) view returns (uint256)",
]);
const DATA_ABI = parseAbi([
  "function getUserReserveData(address asset, address user) view returns (uint256 currentATokenBalance, uint256 currentStableDebt, uint256 currentVariableDebt, uint256 principalStableDebt, uint256 scaledVariableDebt, uint256 stableBorrowRate, uint256 liquidityRate, uint40 stableRateLastUpdated, bool usageAsCollateralEnabled)",
  "function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)",
  "function getAllReservesTokens() view returns ((string symbol, address tokenAddress)[])",
]);

export const V2_POOLS: Record<string, { rpcChain: string; pool: `0x${string}`; dataProvider?: `0x${string}` }> = {
  "ethereum-v2": {
    rpcChain: "ethereum",
    pool: "0x7d2768dE32b0b80b7a3454c06BdAc94A69DDc7A9",
    dataProvider: "0x057835Ad21a177dbdd3090bB1CAE03EaCF78Fc6d",
  },
  "polygon-v2": {
    rpcChain: "polygon",
    pool: "0x8dFf5E27EA6b7AC08EbFdf9eB090F32ee9a30fcf",
    dataProvider: "0x7551b5D2763519d4e37e8B81929D336De671d46d",
  },
  "avalanche-v2": {
    rpcChain: "avalanche",
    pool: "0x4F01AeD16D97E3aB5ab2B501154DC9bb0F1A5A2C",
    dataProvider: "0x65285E9dfab318f57051ab2b139ccCf232945451",
  },
};

export interface LiveAccount {
  healthFactor: string;
  healthFactorNumber: number | null;
  totalCollateral: string;
  totalDebt: string;
  liquidationThresholdBps: number;
  baseUnit: "USD" | "ETH";
  source: "on-chain";
  asOf: unknown;
}

function fmt(value: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = value / divisor;
  const frac = (value % divisor).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

export async function readLiveAccount(chain: string, userAddress: string): Promise<LiveAccount> {
  const user = requireAddress(userAddress, "userAddress");
  if (V2_POOLS[chain]) return readV2Account(chain, user);
  const live = await getLiveUserAccountData(chain, user);
  const hf = live.data.healthFactorHuman;
  return {
    healthFactor: hf === "infinity" ? "∞ (no debt)" : Number(hf).toFixed(4),
    healthFactorNumber: hf === "infinity" ? null : Number(hf),
    totalCollateral: live.data.totalCollateralBaseHuman,
    totalDebt: live.data.totalDebtBaseHuman,
    liquidationThresholdBps: Number(live.data.currentLiquidationThreshold),
    baseUnit: "USD",
    source: "on-chain",
    asOf: live.as_of,
  };
}

async function readV2Account(chain: string, user: string): Promise<LiveAccount> {
  const cfg = V2_POOLS[chain];
  return withRpcRetry(cfg.rpcChain, async () => {
    const client = rpcClient(cfg.rpcChain);
    const block = await client.getBlock();
    const [collateral, debt, , liquidationThreshold, , healthFactor] = await client.readContract({
      address: cfg.pool,
      abi: POOL_ABI,
      functionName: "getUserAccountData",
      args: [getAddress(user)],
    });
    const infinite = healthFactor === 2n ** 256n - 1n;
    return {
      healthFactor: infinite ? "∞ (no debt)" : fmt(healthFactor, 18),
      healthFactorNumber: infinite ? null : Number(fmt(healthFactor, 18)),
      totalCollateral: fmt(collateral, 18),
      totalDebt: fmt(debt, 18),
      liquidationThresholdBps: Number(liquidationThreshold),
      baseUnit: "ETH" as const,
      source: "on-chain" as const,
      asOf: { chain, block: block.number.toString(), source: "rpc" },
    };
  });
}

export interface LiveLeg {
  symbol: string;
  decimals: number;
  price: number;
  liquidationThreshold: number;
  aTokenBalance: string;
  usageAsCollateral: boolean;
  totalDebt: string;
}

export async function readV2Legs(chain: string, userAddress: string): Promise<LiveLeg[]> {
  const cfg = V2_POOLS[chain];
  if (!cfg) throw new Error(`No V2 pool for ${chain}`);
  const user = getAddress(requireAddress(userAddress, "userAddress"));
  return withRpcRetry(cfg.rpcChain, async () => {
    const client = rpcClient(cfg.rpcChain);
    const provider = await client.readContract({
      address: cfg.pool,
      abi: POOL_ABI,
      functionName: "getAddressesProvider",
    });
    const oracle = await client.readContract({
      address: provider,
      abi: PROVIDER_ABI,
      functionName: "getPriceOracle",
    });
    const dataProvider = cfg.dataProvider;
    if (!dataProvider) throw new Error(`No V2 protocol data provider configured for ${chain}.`);
    const reserves = await client.readContract({
      address: cfg.pool,
      abi: POOL_ABI,
      functionName: "getReservesList",
    });
    const symbols = new Map<string, string>();
    try {
      const rows = await client.readContract({
        address: dataProvider,
        abi: DATA_ABI,
        functionName: "getAllReservesTokens",
      });
      for (const row of rows) symbols.set(row.tokenAddress.toLowerCase(), row.symbol);
    } catch {
      // Symbol lookup is optional; prices and balances still work.
    }
    const legs: LiveLeg[] = [];
    for (const asset of reserves) {
      const [account, config, price] = await Promise.all([
        client.readContract({
          address: dataProvider,
          abi: DATA_ABI,
          functionName: "getUserReserveData",
          args: [asset, user],
        }),
        client.readContract({
          address: dataProvider,
          abi: DATA_ABI,
          functionName: "getReserveConfigurationData",
          args: [asset],
        }),
        client.readContract({
          address: oracle,
          abi: ORACLE_ABI,
          functionName: "getAssetPrice",
          args: [asset],
        }),
      ]);
      const supplied = account[0];
      const debt = account[1] + account[2];
      if (supplied === 0n && debt === 0n) continue;
      legs.push({
        symbol: symbols.get(asset.toLowerCase()) ?? asset,
        decimals: Number(config[0]),
        price: Number(price) / 1e18,
        liquidationThreshold: Number(config[2]) / 10000,
        aTokenBalance: supplied.toString(),
        usageAsCollateral: account[8],
        totalDebt: debt.toString(),
      });
    }
    return legs;
  });
}

export function formatBase(value: number, unit: "USD" | "ETH"): string {
  if (unit === "ETH") {
    return `${value >= 1000 ? value.toFixed(2) : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")} ETH`;
  }
  if (value >= 1e6) return "$" + (value / 1e6).toFixed(2) + "M";
  if (value >= 1e3) return "$" + (value / 1e3).toFixed(2) + "K";
  return "$" + value.toFixed(2);
}

export function applyLiveDashboard(
  payload: Record<string, unknown>,
  live: LiveAccount
): Record<string, unknown> {
  const dash = { ...((payload._dashboard as Record<string, unknown>) ?? {}) };
  const hf = live.healthFactorNumber;
  const collateral = Number(live.totalCollateral);
  const debt = Number(live.totalDebt);
  const weighted = collateral * (live.liquidationThresholdBps / 10000);
  dash.healthFactor = live.healthFactorNumber == null ? live.healthFactor : live.healthFactorNumber.toFixed(4);
  dash.healthStatus = hf == null ? "No debt — no liquidation risk" :
    hf >= 2 ? "Safe" : hf >= 1.5 ? "Moderate" : hf >= 1 ? "High Risk" : "LIQUIDATABLE";
  delete dash.collateralWeightedUSD;
  delete dash.debtUSD;
  delete dash.collateralUSD;
  if (live.baseUnit === "USD") {
    dash.collateralUSD = formatBase(collateral, "USD");
    dash.debtUSD = formatBase(debt, "USD");
    dash.collateralWeightedUSD = formatBase(weighted, "USD");
  } else {
    dash.collateralETH = formatBase(collateral, "ETH");
    dash.debtETH = formatBase(debt, "ETH");
    dash.collateralWeightedETH = formatBase(weighted, "ETH");
  }
  dash.collateralBase = live.totalCollateral;
  dash.debtBase = live.totalDebt;
  dash.baseUnit = live.baseUnit;
  dash.healthFactorSource = "Pool.getUserAccountData";
  dash.asOf = live.asOf;
  const warnings = Array.isArray(dash.warnings) ? [...(dash.warnings as string[])] : [];
  const kept = warnings.filter((w) => !/LIQUIDATABLE|HIGH RISK|MODERATE RISK|No warnings/.test(w));
  if (hf != null && hf < 1) kept.push("LIQUIDATABLE: on-chain health factor is below 1.0.");
  else if (hf != null && hf < 1.2) kept.push(`HIGH RISK: on-chain health factor ${hf.toFixed(2)} is close to liquidation.`);
  else if (hf != null && hf < 1.5) kept.push(`MODERATE RISK: on-chain health factor ${hf.toFixed(2)}.`);
  dash.warnings = kept.length ? kept : ["No warnings — position looks healthy."];
  dash.note = `Health factor, collateral, and debt are from Pool.getUserAccountData. Base unit is ${live.baseUnit}.`;
  return { ...payload, _dashboard: dash };
}
