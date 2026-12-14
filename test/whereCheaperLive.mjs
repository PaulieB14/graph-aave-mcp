#!/usr/bin/env node
/**
 * Live where_is_cheaper check. Not part of `npm test` (smoke already calls the
 * tool). Run after `npm run build`:
 *
 *   node test/whereCheaperLive.mjs
 *   node test/whereCheaperLive.mjs 0xa6f8509C623e23019f52F8E5d7776Ca05641c359
 */
import { whereIsCheaper } from "../build/whereCheaper/index.js";

const user = process.argv[2] ?? "0xa6f8509C623e23019f52F8E5d7776Ca05641c359";
const result = await whereIsCheaper({ userAddress: user, chain: "ethereum" });

const position = result.position;
console.log(JSON.stringify({
  user,
  graphKey: Boolean(process.env.GRAPH_API_KEY),
  position: position && {
    source: position.source,
    healthFactor: position.healthFactor,
    healthFactorSource: position.healthFactorSource,
    collateralUsd: position.collateralUsd,
    debtUsd: position.debtUsd,
    collateral: position.collateral.map((leg) => ({
      symbol: leg.symbol,
      amount: leg.amount,
      amountUsd: leg.amountUsd,
      apyPct: leg.apyPct,
    })),
    debt: position.debt.map((leg) => ({
      symbol: leg.symbol,
      amount: leg.amount,
      amountUsd: leg.amountUsd,
      apyPct: leg.apyPct,
    })),
  },
  suggestion: result.suggestion && {
    recommendMove: result.suggestion.recommendMove,
    text: result.suggestion.text,
    borrowDeltaPct: result.suggestion.borrowDeltaPct,
    borrowSavingsUsdPerYear: result.suggestion.borrowSavingsUsdPerYear,
    netSavingsUsdPerYear: result.suggestion.netSavingsUsdPerYear,
    healthFactor: result.suggestion.healthFactor,
    warnings: result.suggestion.warnings,
  },
  otherSuggestions: result.suggestions.filter((row) => row !== result.suggestion).map((row) => ({
    protocol: row.protocol,
    market: row.market,
    recommendMove: row.recommendMove,
    text: row.text,
  })),
  sources: result.sources.map((row) => ({ protocol: row.protocol, status: row.status, detail: row.detail })),
  otherDebtAsset: result.otherDebtAsset.map((row) => ({
    protocol: row.protocol,
    market: row.market,
    symbol: row.symbol,
    apyPct: row.apyPct,
  })),
  blocked: result.blocked.slice(0, 12).map((row) => ({
    protocol: row.protocol,
    market: row.market,
    borrowApyPct: row.borrowApyPct,
    reason: row.reason,
  })),
}, null, 2));
