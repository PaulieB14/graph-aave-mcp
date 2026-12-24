/**
 * Health-factor math shared by get_aave_user_position and simulate_health_factor.
 *
 * V3 subgraph price.priceInEth is the Aave oracle USD price with 8 decimals.
 * V2 subgraph price.priceInEth is ETH-denominated with 18 decimals.
 * Dividing every V3 price by 1e18 does not change a uniform-price HF ratio,
 * but a missing or zero price on one leg does, and USD notionals are wrong.
 */

export type PriceVersion = "v2" | "v3" | string;

export function oraclePrice(priceInEth: string | number | null | undefined, version: PriceVersion): number {
  const raw = Number(priceInEth ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return version === "v2" ? raw / 1e18 : raw / 1e8;
}

export interface HfLeg {
  symbol: string;
  decimals: number;
  price: number;
  liquidationThreshold: number;
  aTokenBalance: string;
  usageAsCollateral: boolean;
  totalDebt: string;
}

export interface HfResult {
  collateral: number;
  debt: number;
  healthFactor: number | null;
  legs: Array<{
    symbol: string;
    collateralValue: number;
    debtValue: number;
    liquidationThreshold: number;
  }>;
}

export function debtRaw(row: {
  currentTotalDebt?: string | null;
  currentVariableDebt?: string | null;
  currentStableDebt?: string | null;
}): string {
  if (row.currentTotalDebt != null && row.currentTotalDebt !== "") return row.currentTotalDebt;
  try {
    return (BigInt(row.currentVariableDebt || "0") + BigInt(row.currentStableDebt || "0")).toString();
  } catch {
    return "0";
  }
}

export function computeHealthFactor(legs: HfLeg[]): HfResult {
  let collateral = 0;
  let debt = 0;
  const out: HfResult["legs"] = [];
  for (const leg of legs) {
    const scale = 10 ** (leg.decimals > 0 ? leg.decimals : 0);
    const supplied = Number(leg.aTokenBalance) / scale;
    const borrowed = Number(leg.totalDebt) / scale;
    const collateralValue =
      leg.usageAsCollateral && supplied > 0 ? supplied * leg.price * leg.liquidationThreshold : 0;
    const debtValue = borrowed > 0 ? borrowed * leg.price : 0;
    collateral += collateralValue;
    debt += debtValue;
    if (collateralValue > 0 || debtValue > 0) {
      out.push({
        symbol: leg.symbol,
        collateralValue,
        debtValue,
        liquidationThreshold: leg.liquidationThreshold,
      });
    }
  }
  return {
    collateral,
    debt,
    healthFactor: debt > 0 ? collateral / debt : null,
    legs: out,
  };
}

export function simulatePriceChange(
  legs: HfLeg[],
  assetSymbol: string,
  priceChangePct: number,
  matches: (symbol: string, target: string) => boolean = (symbol, target) =>
    symbol.trim().toLowerCase() === target.trim().toLowerCase()
): { current: HfResult; simulated: HfResult; assetHeld: boolean } {
  const target = assetSymbol.trim();
  const current = computeHealthFactor(legs);
  const assetHeld = legs.some((leg) => {
    if (!matches(leg.symbol, target)) return false;
    const scale = 10 ** (leg.decimals > 0 ? leg.decimals : 0);
    return Number(leg.aTokenBalance) / scale > 0 || Number(leg.totalDebt) / scale > 0;
  });
  const multiplier = 1 + priceChangePct / 100;
  const shocked = legs.map((leg) =>
    matches(leg.symbol, target) ? { ...leg, price: leg.price * multiplier } : leg
  );
  return { current, simulated: computeHealthFactor(shocked), assetHeld };
}

export function formatHf(hf: number | null): string {
  return hf == null ? "∞ (no debt)" : hf.toFixed(4);
}

export function riskLabel(hf: number | null): string {
  if (hf == null) return "Safe";
  if (hf < 1) return "LIQUIDATABLE after this price change";
  if (hf < 1.2) return "HIGH RISK — close to liquidation threshold";
  return "Safe";
}
