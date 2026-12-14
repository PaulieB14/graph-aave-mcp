import { formatPct, formatUsd, round2, symbolsMatch } from "./tokens.js";
import type {
  BlockedMarket,
  MarketQuote,
  MoveAssessment,
  PositionLeg,
  PositionSnapshot,
  ReferenceRate,
  WhereCheaperResult,
} from "./types.js";

export const DEFAULT_MIN_APR_DELTA_PCT = 0.25;
/** A destination at HF 1.01 is inside the protocol rules and still a bad move. */
export const DEFAULT_MIN_HEALTH_FACTOR = 1.2;
const LIQUIDITY_WARN_SHARE = 0.2;

export const RECIPE_GAP =
  "where_is_cheaper does not encode a transaction. draft_defisaver_recipe returns unsigned RecipeExecutor calldata for review. It does not simulate, sign, submit, or hold keys.";

interface Fit {
  ok: boolean;
  reason: string;
  used: PositionLeg[];
  leftBehind: string[];
  maxBorrowUsd: number | null;
  liquidationUsd: number | null;
  collateralUsd: number | null;
  healthFactor: number | null;
  ltv: number | null;
  maxLtv: number | null;
  liquidationThreshold: number | null;
  warnings: string[];
}

function activeCollateral(position: PositionSnapshot): PositionLeg[] {
  return position.collateral.filter((leg) => {
    if (!leg.collateralEnabled) return false;
    if (leg.amountUsd != null && leg.amountUsd < 1) return false;
    return leg.amount > 0;
  });
}

function debtLegs(position: PositionSnapshot): PositionLeg[] {
  return position.debt.filter((leg) => leg.amount > 0 && (leg.amountUsd == null || leg.amountUsd >= 1));
}

function quoteCollateral(quote: MarketQuote, symbol: string) {
  return quote.collateral.find((entry) => symbolsMatch(entry.symbol, symbol));
}

/**
 * A market fits when the debt can be posted against collateral it actually
 * lists, at or under max LTV, with a liquidation threshold we can name.
 * Collateral the market does not list is left behind; it is not silently counted.
 */
export function fitMarket(quote: MarketQuote, collateral: PositionLeg[], debtUsd: number): Fit {
  const warnings: string[] = [];
  const used: PositionLeg[] = [];
  const leftBehind: string[] = [];
  const missingRisk: string[] = [];

  for (const leg of collateral) {
    const param = quoteCollateral(quote, leg.symbol);
    if (!param || (param.maxLtv != null && param.maxLtv <= 0)) {
      leftBehind.push(leg.symbol);
      continue;
    }
    if (param.maxLtv == null || param.liquidationThreshold == null || leg.amountUsd == null) {
      missingRisk.push(leg.symbol);
      continue;
    }
    used.push(leg);
  }

  if (used.length === 0) {
    const listed = quote.collateral.map((entry) => entry.listedAs ?? entry.symbol).join(", ") || "nothing";
    const reason = missingRisk.length
      ? `max LTV or liquidation threshold unavailable for ${missingRisk.join(", ")}`
      : `does not accept the position collateral (lists ${listed})`;
    return {
      ok: false,
      reason,
      used,
      leftBehind: collateral.map((leg) => leg.symbol),
      maxBorrowUsd: null,
      liquidationUsd: null,
      collateralUsd: null,
      healthFactor: null,
      ltv: null,
      maxLtv: null,
      liquidationThreshold: null,
      warnings,
    };
  }

  let maxBorrowUsd = 0;
  let liquidationUsd = 0;
  let collateralUsd = 0;
  for (const leg of used) {
    const param = quoteCollateral(quote, leg.symbol)!;
    const usd = leg.amountUsd!;
    collateralUsd += usd;
    maxBorrowUsd += usd * param.maxLtv!;
    liquidationUsd += usd * param.liquidationThreshold!;
  }

  const healthFactor = debtUsd > 0 ? liquidationUsd / debtUsd : null;
  const ltv = collateralUsd > 0 ? debtUsd / collateralUsd : null;
  const maxLtv = collateralUsd > 0 ? maxBorrowUsd / collateralUsd : null;
  const liquidationThreshold = collateralUsd > 0 ? liquidationUsd / collateralUsd : null;

  if (debtUsd > maxBorrowUsd + 0.5) {
    return {
      ok: false,
      reason:
        `max LTV covers ${formatUsd(maxBorrowUsd)} of ${formatUsd(debtUsd)} ${quote.debtSymbol ?? "debt"}` +
        (leftBehind.length ? `; ${leftBehind.join(" and ")} is not collateral there` : ""),
      used,
      leftBehind,
      maxBorrowUsd,
      liquidationUsd,
      collateralUsd,
      healthFactor,
      ltv,
      maxLtv,
      liquidationThreshold,
      warnings,
    };
  }

  if (healthFactor != null && healthFactor < 1) {
    return {
      ok: false,
      reason: `health factor would be ${healthFactor.toFixed(2)}, below 1`,
      used,
      leftBehind,
      maxBorrowUsd,
      liquidationUsd,
      collateralUsd,
      healthFactor,
      ltv,
      maxLtv,
      liquidationThreshold,
      warnings,
    };
  }

  if (quote.availableLiquidityUsd != null && quote.availableLiquidityUsd + 0.5 < debtUsd) {
    return {
      ok: false,
      reason: `available liquidity ${formatUsd(quote.availableLiquidityUsd)} is below the ${formatUsd(debtUsd)} debt`,
      used,
      leftBehind,
      maxBorrowUsd,
      liquidationUsd,
      collateralUsd,
      healthFactor,
      ltv,
      maxLtv,
      liquidationThreshold,
      warnings,
    };
  }

  if (
    quote.availableLiquidityUsd != null &&
    quote.availableLiquidityUsd > 0 &&
    debtUsd > quote.availableLiquidityUsd * LIQUIDITY_WARN_SHARE
  ) {
    warnings.push(
      `Debt is ${Math.round((debtUsd / quote.availableLiquidityUsd) * 100)}% of available liquidity. The quoted rate can move if this size is borrowed.`
    );
  }
  if (leftBehind.length > 0) {
    warnings.push(`${leftBehind.join(" and ")} would not be posted as collateral there.`);
  }
  for (const leg of used) {
    const param = quoteCollateral(quote, leg.symbol);
    if (param?.listedAs && param.listedAs.toUpperCase() !== leg.symbol.toUpperCase()) {
      warnings.push(`${leg.symbol} is listed there as ${param.listedAs}. The move wraps or unwraps.`);
    }
  }

  return {
    ok: true,
    reason: "fits",
    used,
    leftBehind,
    maxBorrowUsd,
    liquidationUsd,
    collateralUsd,
    healthFactor,
    ltv,
    maxLtv,
    liquidationThreshold,
    warnings,
  };
}

function collateralYieldUsd(legs: PositionLeg[], quote: MarketQuote | null): number | null {
  let total = 0;
  for (const leg of legs) {
    const apy = quote ? quoteCollateral(quote, leg.symbol)?.supplyApyPct : leg.apyPct;
    if (apy == null || leg.amountUsd == null) return null;
    total += (leg.amountUsd * apy) / 100;
  }
  return total;
}

function againstPhrase(fit: Fit): string {
  const names = fit.used.map((leg) => leg.symbol);
  if (names.length === 0) return "";
  if (names.length === 1) return ` against ${names[0]}`;
  if (names.length === 2) return ` against ${names[0]} and ${names[1]}`;
  return ` against ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function riskSentence(fit: Fit): string {
  const ltv = fit.ltv == null ? "unknown" : formatPct(fit.ltv * 100);
  const maxLtv = fit.maxLtv == null ? "unknown" : formatPct(fit.maxLtv * 100);
  const hf = fit.healthFactor == null ? "unknown" : fit.healthFactor.toFixed(2);
  const lt = fit.liquidationThreshold == null ? "unknown" : formatPct(fit.liquidationThreshold * 100);
  return `LTV there would be ${ltv} versus max LTV ${maxLtv} and liquidation threshold ${lt} (health factor ${hf}).`;
}

export function buildMoveText(args: {
  protocol: string;
  market: string;
  debtSymbol: string;
  baselineMarket: string;
  borrowDeltaPct: number;
  destApy: number;
  baselineApy: number;
  savingsUsd: number | null;
  debtUsd: number | null;
  netSavingsUsd: number | null;
  fit: Fit;
}): string {
  const savings =
    args.savingsUsd == null || args.debtUsd == null
      ? "USD savings were not computed because a USD value was missing"
      : `est. savings ${formatUsd(args.savingsUsd)}/yr on ${formatUsd(args.debtUsd)} debt`;
  let text =
    `${args.protocol} borrows ${args.debtSymbol}${againstPhrase(args.fit)} ` +
    `${formatPct(args.borrowDeltaPct).replace("%", "")}% cheaper than your ${args.baselineMarket} ${args.debtSymbol} borrow ` +
    `(${formatPct(args.destApy)} vs ${formatPct(args.baselineApy)}); ${savings}. ${riskSentence(args.fit)}`;
  if (args.netSavingsUsd != null && args.savingsUsd != null && Math.abs(args.netSavingsUsd - args.savingsUsd) >= 1) {
    text += ` Net of collateral yield, est. savings are ${formatUsd(args.netSavingsUsd)}/yr.`;
  }
  return text;
}

export interface CompareOptions {
  minAprDeltaPct?: number;
  minHealthFactor?: number;
}

export function comparePosition(
  position: PositionSnapshot,
  quotes: MarketQuote[],
  options: CompareOptions = {}
): Pick<
  WhereCheaperResult,
  "suggestion" | "suggestions" | "supplySuggestions" | "blocked" | "otherDebtAsset" | "referenceRates" | "notes"
> {
  const minApr = options.minAprDeltaPct ?? DEFAULT_MIN_APR_DELTA_PCT;
  const minHf = options.minHealthFactor ?? DEFAULT_MIN_HEALTH_FACTOR;
  const collateral = activeCollateral(position);
  const debts = debtLegs(position);
  const suggestions: MoveAssessment[] = [];
  const blocked: BlockedMarket[] = [];
  const otherDebtAsset: ReferenceRate[] = [];
  const referenceRates: ReferenceRate[] = [];
  const notes: string[] = [
    `A move is recommended only when the borrow rate is at least ${minApr} percentage points lower, the destination accepts enough collateral, max LTV covers the debt, liquidity covers the debt, and the health factor would be at least ${minHf}.`,
    "Rates are the figures each source returned. Nothing here is estimated from a missing field.",
  ];

  for (const quote of quotes) {
    if (quote.kind === "supply-only" && quote.supplyApyPct != null && quote.supplySymbol) {
      const held = position.collateral.some((leg) => symbolsMatch(leg.symbol, quote.supplySymbol!));
      const borrowed = debts.some((leg) => symbolsMatch(leg.symbol, quote.supplySymbol!));
      referenceRates.push({
        protocol: quote.protocol,
        market: quote.market,
        source: quote.source,
        symbol: quote.supplySymbol,
        side: "supply",
        apyPct: round2(quote.supplyApyPct),
        appliesToPosition: held && !borrowed,
        note: quote.notes[0] ?? quote.rateKind,
      });
    }
  }

  if (debts.length === 0) {
    notes.push("This position has no debt. Borrow moves are not compared. Supply rates are listed under referenceRates.");
  }

  for (const debt of debts) {
    const baselineApy = debt.apyPct;
    for (const quote of quotes) {
      if (quote.kind !== "borrow-market" || quote.isBaseline) continue;
      if (!quote.debtSymbol || !symbolsMatch(quote.debtSymbol, debt.symbol)) {
        if (
          quote.debtSymbol &&
          quote.borrowApyPct != null &&
          quote.rateKind !== "savings-apy" &&
          collateral.some((leg) => quoteCollateral(quote, leg.symbol))
        ) {
          otherDebtAsset.push({
            protocol: quote.protocol,
            market: quote.market,
            source: quote.source,
            symbol: quote.debtSymbol,
            side: "borrow",
            apyPct: round2(quote.borrowApyPct),
            appliesToPosition: false,
            note:
              `Debt asset is ${quote.debtSymbol}, not ${debt.symbol}. ` +
              (quote.notes[0] ?? "Not a same-asset borrow."),
          });
        }
        continue;
      }

      if (quote.borrowApyPct == null) {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: null,
          reason: "borrow rate unavailable",
        });
        continue;
      }
      if (quote.rateKind !== "protocol-apy") {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: round2(quote.borrowApyPct),
          reason: `rate is ${quote.rateKind}, not a protocol borrow APY you can take`,
        });
        continue;
      }
      if (!quote.openToUser) {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: round2(quote.borrowApyPct),
          reason: quote.notes[0] ?? "not open to this wallet",
        });
        continue;
      }
      if (debt.amountUsd == null) {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: round2(quote.borrowApyPct),
          reason: "debt has no USD value, so LTV and savings were not computed",
        });
        continue;
      }
      if (baselineApy == null) {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: round2(quote.borrowApyPct),
          reason: "baseline Aave borrow APY unavailable, so a savings figure would be invented",
        });
        continue;
      }

      const fit = fitMarket(quote, collateral, debt.amountUsd);
      if (!fit.ok) {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: round2(quote.borrowApyPct),
          reason: [fit.reason, ...quote.notes].filter(Boolean).join(" "),
        });
        continue;
      }

      const destApy = round2(quote.borrowApyPct);
      const baseApy = round2(baselineApy);
      const delta = round2(baseApy - destApy);
      if (delta < minApr) {
        blocked.push({
          protocol: quote.protocol,
          market: quote.market,
          debtSymbol: debt.symbol,
          borrowApyPct: destApy,
          reason: `${formatPct(delta)} is below the ${formatPct(minApr)} cheaper bar (baseline ${formatPct(baseApy)})`,
        });
        continue;
      }

      const savings = (debt.amountUsd * (baselineApy - quote.borrowApyPct)) / 100;
      const currentYield = collateralYieldUsd(fit.used, null);
      const destYield = collateralYieldUsd(fit.used, quote);
      const net =
        currentYield == null || destYield == null ? null : savings - currentYield + destYield;
      const warnings = [...fit.warnings, ...quote.notes];
      let recommend = true;
      if (fit.healthFactor != null && fit.healthFactor < minHf) {
        recommend = false;
        warnings.push(
          `Health factor ${fit.healthFactor.toFixed(2)} is under the ${minHf} recommendation buffer.`
        );
      }
      if (net != null && net <= 0) {
        recommend = false;
        warnings.push("Collateral yield given up cancels the cheaper borrow.");
      }

      const text = buildMoveText({
        protocol: quote.protocol,
        market: quote.market,
        debtSymbol: debt.symbol,
        baselineMarket: `${position.protocol} ${position.market}`,
        borrowDeltaPct: delta,
        destApy,
        baselineApy: baseApy,
        savingsUsd: savings,
        debtUsd: debt.amountUsd,
        netSavingsUsd: net,
        fit,
      });

      suggestions.push({
        protocol: quote.protocol,
        market: quote.market,
        source: quote.source,
        debtSymbol: debt.symbol,
        debtUsd: round2(debt.amountUsd),
        borrowApyPct: destApy,
        baselineBorrowApyPct: baseApy,
        borrowDeltaPct: delta,
        borrowSavingsUsdPerYear: round2(savings),
        netSavingsUsdPerYear: net == null ? null : round2(net),
        collateralUsed: fit.used.map((leg) => leg.symbol),
        collateralLeftBehind: fit.leftBehind,
        maxLtv: fit.maxLtv == null ? null : round4(fit.maxLtv),
        liquidationThreshold: fit.liquidationThreshold == null ? null : round4(fit.liquidationThreshold),
        healthFactor: fit.healthFactor == null ? null : round4(fit.healthFactor),
        ltv: fit.ltv == null ? null : round4(fit.ltv),
        availableLiquidityUsd: quote.availableLiquidityUsd == null ? null : round2(quote.availableLiquidityUsd),
        recommendMove: recommend,
        text,
        warnings,
        notes: quote.notes,
      });
    }
  }

  suggestions.sort((a, b) => {
    if (a.recommendMove !== b.recommendMove) return a.recommendMove ? -1 : 1;
    const aNet = a.netSavingsUsdPerYear ?? a.borrowSavingsUsdPerYear ?? 0;
    const bNet = b.netSavingsUsdPerYear ?? b.borrowSavingsUsdPerYear ?? 0;
    return bNet - aNet;
  });

  const supplySuggestions = supplyMoves(position, quotes, minApr);
  const recommended = suggestions.find((row) => row.recommendMove) ?? null;
  if (!recommended && suggestions.length > 0) {
    notes.push(
      "At least one protocol borrows cheaper and can hold the debt, but the health-factor buffer or the collateral yield makes it a poor move. See suggestions."
    );
  } else if (!recommended && debts.length > 0) {
    notes.push("No covered protocol is meaningfully cheaper for this debt once collateral, max LTV, and liquidity are applied.");
  }

  return {
    suggestion: recommended,
    suggestions,
    supplySuggestions,
    blocked: dedupeBlocked(blocked),
    otherDebtAsset: dedupeRates(otherDebtAsset).slice(0, 12),
    referenceRates: dedupeRates(referenceRates).slice(0, 12),
    notes,
  };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function supplyMoves(position: PositionSnapshot, quotes: MarketQuote[], minApr: number): MoveAssessment[] {
  if (debtLegs(position).length > 0) return [];
  const out: MoveAssessment[] = [];
  for (const leg of position.collateral) {
    if (leg.apyPct == null || leg.amountUsd == null) continue;
    for (const quote of quotes) {
      if (quote.kind !== "supply-only" || quote.supplyApyPct == null || !quote.supplySymbol) continue;
      if (!symbolsMatch(quote.supplySymbol, leg.symbol) || !quote.openToUser) continue;
      const delta = round2(quote.supplyApyPct - leg.apyPct);
      if (delta < minApr) continue;
      const savings = (leg.amountUsd * (quote.supplyApyPct - leg.apyPct)) / 100;
      out.push({
        protocol: quote.protocol,
        market: quote.market,
        source: quote.source,
        debtSymbol: leg.symbol,
        debtUsd: round2(leg.amountUsd),
        borrowApyPct: null,
        baselineBorrowApyPct: round2(leg.apyPct),
        borrowDeltaPct: delta,
        borrowSavingsUsdPerYear: round2(savings),
        netSavingsUsdPerYear: round2(savings),
        collateralUsed: [leg.symbol],
        collateralLeftBehind: [],
        maxLtv: null,
        liquidationThreshold: null,
        healthFactor: null,
        ltv: null,
        availableLiquidityUsd: quote.availableLiquidityUsd,
        recommendMove: true,
        text:
          `${quote.protocol} supplies ${leg.symbol} at ${formatPct(quote.supplyApyPct)} versus ` +
          `${formatPct(leg.apyPct)} on ${position.protocol} ${position.market}; ` +
          `est. extra yield ${formatUsd(savings)}/yr on ${formatUsd(leg.amountUsd)}.`,
        warnings: quote.notes,
        notes: quote.notes,
      });
    }
  }
  return out.sort((a, b) => (b.borrowSavingsUsdPerYear ?? 0) - (a.borrowSavingsUsdPerYear ?? 0)).slice(0, 5);
}

function dedupeBlocked(rows: BlockedMarket[]): BlockedMarket[] {
  const seen = new Set<string>();
  const out: BlockedMarket[] = [];
  for (const row of rows) {
    const key = `${row.protocol}|${row.market}|${row.debtSymbol}|${row.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out.slice(0, 40);
}

function dedupeRates(rows: ReferenceRate[]): ReferenceRate[] {
  const seen = new Set<string>();
  const out: ReferenceRate[] = [];
  for (const row of rows) {
    const key = `${row.protocol}|${row.market}|${row.symbol}|${row.side}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}
