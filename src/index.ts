#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRequire } from "node:module";
import { z } from "zod";
import { humanAmount } from "./format.js";
import { rayToApyNumber } from "./rates.js";
import {
  annotateReserves,
  attachAvailablePlusDebtTvl,
  attachSubgraphMeta,
  availableRawUnits,
  sortByReportedTvl,
} from "./reserveAnnotate.js";
import { CHAINS, CHAIN_NAMES, LENDING_CHAIN_NAMES, queryConfiguredChain } from "./subgraphs.js";
import { annotateGovernanceProposals, resolveGovernanceStateFilter } from "./governance.js";
import {
  LIQUIDATION_RISK_CHAINS,
  RISK_CHAIN_NAMES,
  getAtRiskPositions,
  getUserRiskPositions,
  getProtocolRiskStats,
  getRiskAlerts,
  getRiskLiquidations,
  getHealthFactorHistory,
  getCrossChainRiskSummary,
} from "./liquidationRisk.js";
import { getTopLiquidators, getAccountRiskHistory } from "./riskIntelligence.js";
import { getProtocolDeficit } from "./deficitRecovery.js";
import { getRiskParameterChanges } from "./governanceRisk.js";
import {
  getV4Hubs,
  getV4Spokes,
  getV4Reserves,
  getV4Chains,
  getV4ExchangeRate,
  getV4Asset,
  getV4AssetPriceHistory,
  getV4ProtocolHistory,
  getV4UserPositions,
  getV4UserSummary,
  getV4UserSupplies,
  getV4UserBorrows,
  getV4UserBalances,
  getV4UserActivities,
  getV4ClaimableRewards,
  getV4SwapQuote,
  formatV4ClaimableRewards,
  formatV4SwapQuote,
  getV4BorrowSwapQuote,
  V4_ACTIVITY_TYPES,
} from "./aaveV4Api.js";
import { RPC_CHAIN_NAMES, rpcHint } from "./rpcClient.js";
import {
  getLiveUserAccountData,
  getLiveReserveDetail,
} from "./viewContracts.js";
import { getV3PositionRisk, positionRiskError, V3_MARKET_NAMES } from "./v3PositionRisk.js";
import { compareAaveRates } from "./compareAaveRates.js";
import { draftDefiSaverRecipe } from "./whereCheaper/dfsRecipe.js";
import { WHERE_CHEAPER_CHAIN_NAMES, whereIsCheaper } from "./whereCheaper/index.js";
import {
  noteFinding,
  listFindings,
  deleteFinding,
  getSessionState,
} from "./sessionState.js";
import { getV4HubFlows, FlowType } from "./v4HubFlows.js";
import { simulateHealthFactor } from "./simulateHealthFactor.js";
import { requireAddress, requireReserveId, requireSymbol, optionalAddress } from "./inputCheck.js";
import { reserveIdsForSymbol, resolveReserveSymbols } from "./reserveLookup.js";
import { applyLiveDashboard, readLiveAccount } from "./liveHealth.js";
import { oraclePrice, debtRaw, computeHealthFactor, formatHf } from "./healthFactor.js";
import { assertSupportedV4ChainId, V4_DEFAULT_CHAIN_IDS } from "./aaveV4Api.js";
import {
  getV4UserRiskTrajectory,
  getV4LiquidationPostmortem,
  getV4TreasuryFlows,
  getV4SpokeConfigHistory,
} from "./v4Omnigraph.js";
import {
  getRecentLiquidations, getHubAssets, getConfigChanges, getHubDailyFlows,
  getUserActivity, getTreasuryEvents,
} from "./v4Subgraph.js";
import { aggregateLoanSwaps, loadLoanSwaps } from "./loanSwaps.js";
import { fetchBaseStocksSnapshot } from "./stocksSnapshot.js";
import { gapsFromPct, simulateGapShock, STOCKS, marketState } from "./stocksGap.js";
import { getOracleStatus } from "./oracleStatus.js";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json") as { version: string };

function handleCliMetadata(argv = process.argv.slice(2)): boolean {
  const flags = new Set(argv);
  if (flags.has("--version") || flags.has("-v")) {
    console.log(packageJson.version);
    return true;
  }
  if (flags.has("--help") || flags.has("-h")) {
    console.log(`Usage: graph-aave-mcp [options]

Options:
  -v, --version  Print the package version.
  -h, --help     Print this help message.

Run without options to start the Graph AAVE MCP server over stdio.`);
    return true;
  }
  return false;
}

if (handleCliMetadata()) {
  process.exit(0);
}

const server = new McpServer({
  name: "graph-aave-mcp",
  version: packageJson.version,
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown) {
  const msg = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: `Error: ${msg}` }],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Data quality annotations for reserve responses
// ---------------------------------------------------------------------------
// Many AAVE subgraph reserves contain accounting artifacts that can
// confuse AI agents: negative TVL from token migrations, >100% utilization,
// expired Pendle PT tokens, and interest-accrual timing glitches.
// This annotates reserves in-place and adds a top-level summary.

const MONTH_ABBR: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

function parsePTMaturity(symbol: string): Date | null {
  const m = symbol.match(/(\d{1,2})([A-Z]{3})(\d{4})$/);
  if (!m) return null;
  const month = MONTH_ABBR[m[2]];
  if (month === undefined) return null;
  return new Date(parseInt(m[3]), month, parseInt(m[1]));
}

/**
 * Trim a reserves/markets payload before it reaches the model.
 *
 * `get_aave_reserves` returned every field of every reserve unconditionally:
 * on Ethereum that is 67 reserves x 27 fields = 112KB, about 28k tokens, or
 * ~14% of a 200k context window for one call. An agent asking "what is the
 * USDC supply rate" paid for all 67. `symbols` and `limit` narrow the rows;
 * `compact` drops to the pre-formatted `_humanReadable` block, which is what
 * most questions actually need.
 *
 * Defaults leave the payload byte-identical to previous versions, so this is
 * additive — callers opt into the smaller shape.
 */
/**
 * Same job as shapeReserves, for the V4 AaveKit shape.
 *
 * V4 nests the symbol at asset.underlying.info.symbol and carries an icon URL
 * per row, so the flat shaper cannot be reused. Unfiltered this is 71 reserves
 * and ~123KB (~31k tokens).
 */
function shapeV4Reserves(
  payload: unknown,
  opts: { symbols?: string[]; limit?: number; compact?: boolean }
): unknown {
  const p = payload as { reserves?: Array<Record<string, any>> } | undefined;
  if (!p || !Array.isArray(p.reserves)) return payload;
  let rows = p.reserves;
  const total = rows.length;

  const symOf = (r: Record<string, any>) =>
    String(r?.asset?.underlying?.info?.symbol ?? "").toLowerCase();

  if (opts.symbols && opts.symbols.length > 0) {
    const want = new Set(opts.symbols.map((x) => x.toLowerCase()));
    rows = rows.filter((r) => want.has(symOf(r)));
  }
  if (typeof opts.limit === "number" && opts.limit >= 0) rows = rows.slice(0, opts.limit);
  if (opts.compact) {
    rows = rows.map((r) => ({
      symbol: r?.asset?.underlying?.info?.symbol,
      address: r?.asset?.underlying?.address,
      spoke: r?.spoke?.name,
      chainId: r?.asset?.underlying?.chain?.chainId,
      supplyApy: r?.summary?.supplyApy?.value,
      borrowApy: r?.summary?.borrowApy?.value,
      supplied: r?.summary?.supplied?.amount?.value ?? r?.summary?.supplied?.value,
      borrowed: r?.summary?.borrowed?.amount?.value ?? r?.summary?.borrowed?.value,
      canBorrow: r?.canBorrow,
      canSupply: r?.canSupply,
      canUseAsCollateral: r?.canUseAsCollateral,
    }));
  }
  const out: Record<string, unknown> = { ...p, reserves: rows };
  if (rows.length !== total) {
    out["_filtered"] = { returned: rows.length, matchedBeforeLimit: total };
  }
  return out;
}

function shapeReserves(
  data: unknown,
  opts: { symbols?: string[]; limit?: number; compact?: boolean }
): unknown {
  if (!data || typeof data !== "object") return data;
  const d = { ...(data as Record<string, unknown>) };
  const key = Array.isArray(d["reserves"]) ? "reserves" : null;
  if (!key) return data;

  let rows = d[key] as Array<Record<string, unknown>>;
  const total = rows.length;

  if (opts.symbols && opts.symbols.length > 0) {
    const want = new Set(opts.symbols.map((x) => x.toLowerCase()));
    rows = rows.filter((r) => {
      const sym = String(r["symbol"] ?? "").toLowerCase();
      const nm = String(r["name"] ?? "").toLowerCase();
      const input = (r["inputToken"] as Record<string, unknown> | undefined)?.["symbol"];
      return want.has(sym) || want.has(nm) || want.has(String(input ?? "").toLowerCase());
    });
  }
  if (typeof opts.limit === "number" && opts.limit >= 0) {
    rows = rows.slice(0, opts.limit);
  }
  if (opts.compact) {
    rows = rows.map((r) => ({
      symbol: r["symbol"] ?? (r["inputToken"] as Record<string, unknown> | undefined)?.["symbol"],
      underlyingAsset: r["underlyingAsset"] ?? r["id"],
      ...(r["_humanReadable"] ? { _humanReadable: r["_humanReadable"] } : {}),
      ...(r["_warnings"] ? { _warnings: r["_warnings"] } : {}),
    }));
  }

  d[key] = rows;
  if (rows.length !== total) {
    d["_filtered"] = { returned: rows.length, matchedBeforeLimit: total };
  }
  return d;
}



// ---------------------------------------------------------------------------
// Position dashboard — synthesizes raw userReserves into human-readable summary
// ---------------------------------------------------------------------------
interface UserReserveRaw {
  reserve: {
    symbol: string;
    decimals: number;
    liquidityRate: string;
    variableBorrowRate: string;
    baseLTVasCollateral: string;
    reserveLiquidationThreshold: string;
    price: { priceInEth: string };
    utilizationRate: string;
    availableLiquidity: string;
    totalATokenSupply?: string;
    totalCurrentVariableDebt?: string;
    totalPrincipalStableDebt?: string;
  };
  currentATokenBalance: string;
  currentVariableDebt: string;
  currentStableDebt: string;
  currentTotalDebt: string;
  usageAsCollateralEnabledOnUser: boolean;
}

function computePositionDashboard(data: unknown, version: string = "v3"): unknown {
  if (!data || typeof data !== "object") return data;
  const d = data as Record<string, unknown>;
  const userReserves = d["userReserves"] as UserReserveRaw[] | undefined;
  if (!userReserves || userReserves.length === 0) return data;

  let collateralUSD = 0;
  let debtUSD = 0;
  const positions: Record<string, unknown>[] = [];
  const warnings: string[] = [];

  for (const ur of userReserves) {
    const r = ur.reserve;
    const dec = r.decimals;
    // V3 subgraphs store priceInEth as USD × 1e8; V2 as ETH × 1e18.
    const priceUSD = oraclePrice(r.price.priceInEth, version);
    const liqThreshold = Number(r.reserveLiquidationThreshold) / 10000;
    const supplyBal = Number(ur.currentATokenBalance) / Math.pow(10, dec);
    const debtBal = Number(debtRaw(ur)) / Math.pow(10, dec);
    const hasSupply = supplyBal > 1e-12;
    const hasDebt = debtBal > 1e-12;
    if (!hasSupply && !hasDebt) continue;

    const supplyAPY = rayToApyNumber(r.liquidityRate);
    const borrowAPY = rayToApyNumber(r.variableBorrowRate);

    if (ur.usageAsCollateralEnabledOnUser && hasSupply) {
      collateralUSD += supplyBal * priceUSD * liqThreshold;
    }
    if (hasDebt) {
      debtUSD += debtBal * priceUSD;
    }

    // Withdrawal liquidity check
    const util = Number(r.utilizationRate);
    // Subgraph utilization above 100% is an accounting artifact, not a cash limit.
    // Only warn when the pool cannot cover this wallet's full balance.
    if (hasSupply && Number.isFinite(util) && util > 0.95 && util <= 1) {
      const derived = availableRawUnits(r as unknown as Record<string, unknown>);
      const availRaw = derived?.units ?? r.availableLiquidity;
      const avail = Number(availRaw) / Math.pow(10, dec);
      if (Number.isFinite(avail) && avail < supplyBal) {
        warnings.push(
          `⚠️ ${r.symbol} pool is ${(util * 100).toFixed(0)}% utilized — ` +
          `only ~${humanAmount(String(Math.round(avail * Math.pow(10, dec))), dec, r.symbol)} ` +
          `available to withdraw (your balance: ${humanAmount(ur.currentATokenBalance, dec, r.symbol)})`
        );
      }
    }

    const pos: Record<string, unknown> = { asset: r.symbol };
    if (hasSupply) {
      pos["supplied"] = humanAmount(ur.currentATokenBalance, dec, r.symbol);
      pos["supplyAPY"] = supplyAPY.toFixed(2) + "%";
      pos["collateralEnabled"] = ur.usageAsCollateralEnabledOnUser;
      pos["earningPerYear_approx"] = humanAmount(
        String(Math.round(supplyBal * supplyAPY / 100 * Math.pow(10, dec))), dec, r.symbol
      );
    }
    if (hasDebt) {
      pos["borrowed"] = humanAmount(ur.currentTotalDebt, dec, r.symbol);
      pos["variableBorrowAPY"] = borrowAPY.toFixed(2) + "%";
      pos["costPerYear_approx"] = humanAmount(
        String(Math.round(debtBal * borrowAPY / 100 * Math.pow(10, dec))), dec, r.symbol
      );
    }
    positions.push(pos);
  }

  const book = computeHealthFactor(
    userReserves.map((ur) => ({
      symbol: ur.reserve.symbol,
      decimals: ur.reserve.decimals,
      price: oraclePrice(ur.reserve.price.priceInEth, version),
      liquidationThreshold: Number(ur.reserve.reserveLiquidationThreshold) / 10000,
      aTokenBalance: ur.currentATokenBalance,
      usageAsCollateral: ur.usageAsCollateralEnabledOnUser,
      totalDebt: debtRaw(ur),
    }))
  );
  const hf = book.healthFactor;

  if (hf !== null) {
    if (hf < 1.0) {
      warnings.push("🚨 LIQUIDATABLE: health factor below 1.0 — repay debt or add collateral immediately.");
    } else if (hf < 1.2) {
      warnings.push(`⚠️ HIGH RISK: health factor ${hf.toFixed(2)} is dangerously close to liquidation (1.0). Add collateral or repay debt.`);
    } else if (hf < 1.5) {
      warnings.push(`⚠️ MODERATE RISK: health factor ${hf.toFixed(2)}. Recommend keeping above 1.5 as a safety buffer.`);
    }
  }

  const fmtUSD = (v: number) => v >= 1e6 ? "$" + (v/1e6).toFixed(2) + "M"
    : v >= 1e3 ? "$" + (v/1e3).toFixed(2) + "K" : "$" + v.toFixed(2);
  const v2 = version === "v2";
  const fmtBase = (v: number) => v2 ? `${v.toFixed(4)} ETH` : fmtUSD(v);

  d["_dashboard"] = {
    healthFactor: formatHf(hf),
    healthStatus: hf === null ? "No debt — no liquidation risk" :
      hf >= 2.0 ? "Safe" : hf >= 1.5 ? "Moderate" : hf >= 1.0 ? "High Risk" : "LIQUIDATABLE",
    ...(v2
      ? { collateralWeightedETH: fmtBase(collateralUSD), debtETH: fmtBase(debtUSD) }
      : { collateralWeightedUSD: fmtUSD(collateralUSD), debtUSD: fmtUSD(debtUSD) }),
    activePositions: positions,
    warnings: warnings.length > 0 ? warnings : ["No warnings — position looks healthy."],
    note: v2
      ? "V2 subgraph prices are ETH-denominated. These dashboard totals are an estimate until the live pool read succeeds."
      : "USD values from the subgraph oracle snapshot (USD × 1e8). Health factor uses subgraph liquidation thresholds.",
  };

  return d;
}

// ---------------------------------------------------------------------------
// Tool 1 — list_aave_chains
// ---------------------------------------------------------------------------
server.registerTool(
  "list_aave_chains",
  {
    description:
      "Use this when the user asks which AAVE chains are supported, wants to pick a network, " +
      "or needs to discover available AAVE deployments. " +
      "Returns all supported chains with their subgraph IDs, protocol version (V2/V3), " +
      "chain name, 30-day query volume, and key entities. " +
      "Chains: Ethereum, Base, Arbitrum, Polygon, Optimism, Avalanche (V3 + V2 legacy), " +
      "plus AAVE Governance V3. Always call this first if chain is ambiguous.",
  },
  async () => {
    const list = Object.entries(CHAINS)
      .map(([key, cfg]) => ({
        id: key,
        name: cfg.name,
        chain: cfg.chain,
        version: cfg.version,
        subgraphId: cfg.subgraphId,
        idKind: cfg.idKind ?? "deployment",
        queries30d: cfg.queries30d,
        isGovernance: cfg.isGovernance ?? false,
        description: cfg.description,
        keyEntities: cfg.keyEntities,
        available: true,
      }))
      .sort((a, b) => b.queries30d - a.queries30d);
    return textResult(list);
  }
);

// ---------------------------------------------------------------------------
// Tool 2 — get_aave_reserves
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_reserves",
  {
    description:
      "Use this when the user asks about AAVE lending markets, available assets, " +
      "supply APY, borrow APY, TVL, utilization rate, collateral factors, or " +
      "liquidation thresholds on a specific chain. " +
      "Returns all active reserves sorted by total liquidity (TVL). " +
      "RATE CONVERSION: liquidityRate and variableBorrowRate are RAY (1e27) APR. " +
      "_humanReadable.supplyAPY and variableBorrowAPY are compounded (Aave UI / official MCP). " +
      "supplyAPR is the linear ray/1e27 figure. " +
      "_humanReadable.availableLiquidity is derived (aToken supply − variable − stable debt), " +
      "not the subgraph's raw availableLiquidity. _freshness.lagSeconds is wall-clock lag vs _meta.block.timestamp. " +
      "On Avalanche V2, _humanReadable.totalLiquidity is availableLiquidity + total debt, " +
      "because subgraph totalLiquidity and totalDeposits are negative on some reserves. " +
      "Ideal for: 'What assets can I lend on Arbitrum?', 'What is USDC supply rate on Base?', " +
      "'Show me all AAVE V3 markets on Polygon'. " +
      "SIZE: unfiltered this returns every active reserve (~28k tokens on Ethereum). " +
      "Pass `symbols` for a named asset, or `compact: true` for rates only.",
    inputSchema: {
      chain: z
        .enum(LENDING_CHAIN_NAMES)
        .describe(
          "Chain identifier (e.g. ethereum, base, arbitrum, polygon, optimism, avalanche). " +
            "Use list_aave_chains to see all options."
        ),
      includeInactive: z
        .boolean()
        .default(false)
        .describe(
          "Set true to include frozen, paused, or inactive reserves. Default false (active only)."
        ),
      symbols: z
        .array(z.string())
        .optional()
        .describe(
          "Only return these asset symbols, e.g. [\"USDC\",\"WETH\"]. Case-insensitive. " +
            "Strongly recommended — the unfiltered Ethereum response is ~28k tokens."
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Max reserves to return, highest TVL first. Default 100 (all)."),
      compact: z
        .boolean()
        .default(false)
        .describe(
          "Return only symbol, address and the pre-formatted _humanReadable APY/LTV block. " +
            "Cuts the payload roughly 5x and is enough for most rate questions."
        ),
    },
  },
  async ({ chain, includeInactive, symbols, limit, compact }) => {
    try {
      const cfg = CHAINS[chain];

      const isPausedField = cfg.hasIsPaused !== false ? "\n          isPaused" : "";
      const updatedField = cfg.hasIsPaused !== false ? "\n          lastUpdateTimestamp" : "";
      const where = includeInactive ? "" : ", where: { isActive: true }";
      const query = `{
        _meta { block { number timestamp } }
        reserves(first: 100, orderBy: totalLiquidity, orderDirection: desc${where}) {
          id
          symbol
          name
          decimals
          underlyingAsset
          isActive
          isFrozen${isPausedField}${updatedField}
          borrowingEnabled
          usageAsCollateralEnabled
          availableLiquidity
          totalLiquidity
          totalATokenSupply
          totalCurrentVariableDebt
          totalPrincipalStableDebt
          utilizationRate
          liquidityRate
          variableBorrowRate
          stableBorrowRate
          baseLTVasCollateral
          reserveLiquidationThreshold
          reserveLiquidationBonus
          reserveFactor
          price { priceInEth }
          aToken { id }
          vToken { id }
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      const annotated = annotateReserves(attachSubgraphMeta(data), {
        tvlFromAvailablePlusDebt: cfg.tvlFromAvailablePlusDebt,
      });
      return textResult(
        shapeReserves(cfg.tvlFromAvailablePlusDebt ? sortByReportedTvl(annotated) : annotated, {
          symbols,
          limit,
          compact,
        })
      );
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 3 — get_aave_reserve
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_reserve",
  {
    description:
      "Use this when the user asks about a specific AAVE asset in detail — " +
      "e.g. 'Tell me everything about USDC on Ethereum AAVE', 'What are the WETH borrow parameters?', " +
      "'What is the liquidation threshold for WBTC collateral?'. " +
      "Returns full reserve config: current rates, TVL, LTV, liquidation parameters, " +
      "lifetime stats (total borrows/repayments/liquidations), and token addresses. " +
      "_humanReadable.*APY is compounded (Aave UI style). Raw liquidityRate stays RAY APR. " +
      "_humanReadable.availableLiquidity is aToken supply minus debt. " +
      "_freshness.lagSeconds is wall-clock lag versus _meta.block.timestamp. " +
      "On Avalanche V2, _humanReadable.totalLiquidity is availableLiquidity + total debt.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      symbol: z
        .string()
        .describe(
          "Token symbol — case-insensitive (e.g. USDC, WETH, WBTC, DAI, USDT, LINK, AAVE)"
        ),
    },
  },
  async ({ chain, symbol }) => {
    try {
      const cfg = CHAINS[chain];
      const symbolNorm = requireSymbol(symbol);

      const resolved = await resolveReserveSymbols(chain, symbolNorm);
      const v3Only = cfg.hasIsPaused !== false;
      const isPausedField = v3Only ? "\n          isPaused" : "";
      const updatedField = v3Only ? "\n          lastUpdateTimestamp" : "";
      const lifetimeFields = v3Only ? "\n          lifetimeSuppliersInterestEarned\n          lifetimeFlashLoanPremium" : "";
      // V3 reserves can have a null sToken. Requesting it fails the whole query.
      const sTokenField = v3Only ? "" : "\n          sToken { id }";
      const query = `query($ids: [String!]) {
        _meta { block { number timestamp } }
        reserves(where: { id_in: $ids }) {
          id
          symbol
          name
          decimals
          underlyingAsset
          isActive
          isFrozen${isPausedField}${updatedField}
          borrowingEnabled
          usageAsCollateralEnabled
          availableLiquidity
          totalLiquidity
          totalATokenSupply
          totalCurrentVariableDebt
          totalPrincipalStableDebt
          utilizationRate
          liquidityRate
          variableBorrowRate
          stableBorrowRate
          averageStableRate
          baseLTVasCollateral
          reserveLiquidationThreshold
          reserveLiquidationBonus
          reserveFactor
          price { priceInEth }
          aToken { id }
          vToken { id }
          ${sTokenField}${lifetimeFields}
          lifetimeBorrows
          lifetimeRepayments
          lifetimeWithdrawals
          lifetimeLiquidated
          lifetimeFlashLoans
        }
      }`;
      const data = await queryConfiguredChain(cfg, query, { ids: resolved.map((row) => row.id) }) as { reserves?: unknown[]; markets?: unknown[] };
      const rows = data.reserves ?? data.markets ?? [];
      if (!rows.length) {
        throw new Error(`Unknown reserve symbol "${symbolNorm}" on ${chain}.`);
      }
      return textResult(
        annotateReserves(attachSubgraphMeta(data), {
          tvlFromAvailablePlusDebt: cfg.tvlFromAvailablePlusDebt,
        })
      );
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 4 — get_aave_user_position
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_user_position",
  {
    description:
      "Use this when the user asks about a wallet's AAVE position — " +
      "'What is my health factor?', 'What have I supplied to AAVE?', 'How much have I borrowed?', " +
      "'Am I at risk of liquidation?', 'Show me my collateral and debt on Arbitrum'. " +
      "Returns all supplied assets (with aToken balances), all borrowed assets " +
      "(variable + stable debt), collateral flags, and e-mode category. " +
      "Health Factor ≈ sum(collateral_i * price_i * liqThreshold_i) / sum(debt_i * price_i). " +
      "HF < 1.0 = liquidatable. Amounts in native token units — divide by 10^decimals.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      userAddress: z
        .string()
        .describe(
          "Ethereum wallet address of the user (0x..., lowercase). " +
            "Returns empty arrays if address has no AAVE positions."
        ),
    },
  },
  async ({ chain, userAddress }) => {
    try {
      const cfg = CHAINS[chain];
      const addr = requireAddress(userAddress, "userAddress");
      const eModeField = cfg.hasIsPaused !== false
        ? "\n          eModeCategoryId { id label ltv liquidationThreshold }" : "";
      const query = `{
        userReserves(where: { user: "${addr}" }, first: 100) {
          reserve {
            symbol
            name
            decimals
            underlyingAsset
            liquidityRate
            variableBorrowRate
            stableBorrowRate
            baseLTVasCollateral
            reserveLiquidationThreshold
            reserveLiquidationBonus
            utilizationRate
            availableLiquidity
            totalATokenSupply
            totalCurrentVariableDebt
            totalPrincipalStableDebt
            price { priceInEth }
          }
          scaledATokenBalance
          currentATokenBalance
          usageAsCollateralEnabledOnUser
          scaledVariableDebt
          currentVariableDebt
          principalStableDebt
          currentStableDebt
          currentTotalDebt
          liquidityRate
          stableBorrowLastUpdateTimestamp
        }
        user(id: "${addr}") {
          id
          borrowedReservesCount
          unclaimedRewards${eModeField}
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      const payload = computePositionDashboard(data, cfg.version) as Record<string, unknown>;
      try {
        const live = await readLiveAccount(chain, addr);
        return textResult(applyLiveDashboard(payload, live));
      } catch (liveError) {
        const dash = { ...((payload._dashboard as Record<string, unknown>) ?? {}) };
        dash.healthFactorSource = "subgraph-estimate";
        dash.estimate = true;
        dash.estimateReason = liveError instanceof Error ? liveError.message : String(liveError);
        dash.note = "On-chain health factor read failed. The dashboard health factor, collateral, and debt are a subgraph estimate, not Pool.getUserAccountData.";
        return textResult({ ...payload, _dashboard: dash });
      }
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 5 — simulate_health_factor
// ---------------------------------------------------------------------------
server.registerTool(
  "simulate_health_factor",
  {
    description:
      "Use this when the user wants to simulate how a price change affects their AAVE health factor — " +
      "'What happens to my health factor if ETH drops 20%?', " +
      "'How much can WBTC fall before I get liquidated?', " +
      "'Simulate a 30% drop in my collateral asset'. " +
      "Fetches the user's full position, computes current health factor, " +
      "then recalculates it after applying the specified price change to the target asset. " +
      "Health Factor < 1.0 means the position is liquidatable. " +
      "On V3 the current health factor is Pool.getUserAccountData when RPC is reachable. " +
      "An asset the wallet does not hold leaves the health factor unchanged and returns a warning. " +
      "An unknown symbol is an error.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      userAddress: z.string().describe("Wallet address of the user (0x...)"),
      assetSymbol: z
        .string()
        .describe(
          "Symbol of the asset whose price changes (e.g. WETH, WBTC, USDC)"
        ),
      priceChangePct: z
        .number()
        .describe(
          "Price change percentage — negative for drops, positive for gains. " +
            "E.g. -20 means the asset price falls 20%."
        ),
    },
  },
  async ({ chain, userAddress, assetSymbol, priceChangePct }) => {
    try {
      return textResult(await simulateHealthFactor({ chain, userAddress, assetSymbol, priceChangePct }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 6 — get_recent_borrows
// ---------------------------------------------------------------------------
server.registerTool(
  "get_recent_borrows",
  {
    description:
      "Use this when the user asks about recent borrowing activity on AAVE — " +
      "'Who has been borrowing USDC on Ethereum?', 'Show me recent WETH borrows on Arbitrum', " +
      "'What has address 0x... borrowed recently?', 'Show borrow volume by asset'. " +
      "Returns borrow events with: borrower address, asset, raw amount, borrow rate, " +
      "rate mode (variable=2/stable=1), and timestamp. " +
      "Divide amount by 10^decimals for human-readable value.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Number of borrow events to return (1–100, default 20)"),
      userAddress: z
        .string()
        .optional()
        .describe("Optional: filter by borrower Ethereum address (0x...)"),
      reserveSymbol: z
        .string()
        .optional()
        .describe("Optional: filter by asset symbol (e.g. USDC, WETH, DAI)"),
    },
  },
  async ({ chain, first, userAddress, reserveSymbol }) => {
    try {
      const cfg = CHAINS[chain];
      const user = optionalAddress(userAddress, "userAddress");
      const reserveIds = await reserveIdsForSymbol(chain, reserveSymbol ? requireSymbol(reserveSymbol, "reserveSymbol") : undefined);

      const filters: string[] = [];
      if (user) filters.push(`user: "${user}"`);
      if (reserveIds)
        filters.push(`reserve_in: [${reserveIds.map((id) => `"${id}"`).join(", ")}]`);
      const where =
        filters.length > 0 ? `, where: { ${filters.join(", ")} }` : "";

      const query = `{
        borrows(first: ${first}, orderBy: timestamp, orderDirection: desc${where}) {
          id
          txHash
          timestamp
          user { id }
          reserve { symbol name decimals }
          amount
          borrowRate
          borrowRateMode
          referrer
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 7 — get_recent_supplies
// ---------------------------------------------------------------------------
server.registerTool(
  "get_recent_supplies",
  {
    description:
      "Use this when the user asks about recent deposit/supply activity on AAVE — " +
      "'Who has been supplying ETH on Base?', 'Show me recent USDC deposits on Polygon', " +
      "'What has address 0x... deposited recently?'. " +
      "V3 chains use the 'supply' entity; V2 chains use 'deposit' — handled automatically. " +
      "Returns: supplier address, asset symbol, raw amount, and timestamp. " +
      "Divide amount by 10^decimals for human-readable value.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Number of supply events to return (1–100, default 20)"),
      userAddress: z
        .string()
        .optional()
        .describe("Optional: filter by supplier address (0x...)"),
      reserveSymbol: z
        .string()
        .optional()
        .describe("Optional: filter by asset symbol (e.g. USDC, WETH, WBTC)"),
    },
  },
  async ({ chain, first, userAddress, reserveSymbol }) => {
    try {
      const cfg = CHAINS[chain];
      const user = optionalAddress(userAddress, "userAddress");
      const reserveIds = await reserveIdsForSymbol(chain, reserveSymbol ? requireSymbol(reserveSymbol, "reserveSymbol") : undefined);
      const filters: string[] = [];
      if (user) filters.push(`user: "${user}"`);
      if (reserveIds)
        filters.push(`reserve_in: [${reserveIds.map((id) => `"${id}"`).join(", ")}]`);
      const where =
        filters.length > 0 ? `, where: { ${filters.join(", ")} }` : "";

      // V2 uses "deposit" entity, V3 uses "supply"
      const entity = cfg.version === "v2" ? "deposits" : "supplies";

      const query = `{
        ${entity}(first: ${first}, orderBy: timestamp, orderDirection: desc${where}) {
          id
          txHash
          timestamp
          user { id }
          reserve { symbol name decimals }
          amount
          referrer
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 8 — get_aave_liquidations
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_liquidations",
  {
    description:
      "Use this when the user asks about AAVE liquidation events — " +
      "'Show me recent liquidations on Ethereum', 'Has address 0x... been liquidated?', " +
      "'Who are the top liquidators on Arbitrum?', 'What collateral is being seized most?'. " +
      "Returns: liquidator address, liquidated user, collateral asset seized, " +
      "debt asset repaid, amounts, and timestamp. " +
      "Liquidations occur when a user's health factor drops below 1.0.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Number of liquidation events to return (1–100, default 20)"),
      userAddress: z
        .string()
        .optional()
        .describe("Optional: filter by the address that was liquidated"),
      liquidator: z
        .string()
        .optional()
        .describe("Optional: filter by liquidator address"),
    },
  },
  async ({ chain, first, userAddress, liquidator }) => {
    try {
      const cfg = CHAINS[chain];
      const user = optionalAddress(userAddress, "userAddress");
      const liq = optionalAddress(liquidator, "liquidator");

      const filters: string[] = [];
      if (user) filters.push(`user: "${user}"`);
      if (liq)
        filters.push(`liquidator: "${liq}"`);
      const where =
        filters.length > 0 ? `, where: { ${filters.join(", ")} }` : "";

      const query = `{
        liquidationCalls(first: ${first}, orderBy: timestamp, orderDirection: desc${where}) {
          id
          txHash
          timestamp
          user { id }
          liquidator
          collateralReserve { symbol name decimals }
          principalReserve { symbol name decimals }
          collateralAmount
          principalAmount
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 9 — get_aave_repays
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_repays",
  {
    description:
      "Use this when the user asks about AAVE debt repayment activity — " +
      "'Show me recent repayments on Ethereum', 'Has address 0x... repaid any debt?', " +
      "'What assets are being repaid most on Arbitrum?', 'Show USDC repay history'. " +
      "Returns repay events with: repayer address, asset, raw amount, and timestamp. " +
      "Divide amount by 10^decimals for human-readable value.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Number of repay events to return (1–100, default 20)"),
      userAddress: z
        .string()
        .optional()
        .describe("Optional: filter by repayer address (0x...)"),
      reserveSymbol: z
        .string()
        .optional()
        .describe("Optional: filter by asset symbol (e.g. USDC, WETH, DAI)"),
    },
  },
  async ({ chain, first, userAddress, reserveSymbol }) => {
    try {
      const cfg = CHAINS[chain];
      const user = optionalAddress(userAddress, "userAddress");
      const reserveIds = await reserveIdsForSymbol(chain, reserveSymbol ? requireSymbol(reserveSymbol, "reserveSymbol") : undefined);

      const filters: string[] = [];
      if (user) filters.push(`user: "${user}"`);
      if (reserveIds)
        filters.push(`reserve_in: [${reserveIds.map((id) => `"${id}"`).join(", ")}]`);
      const where =
        filters.length > 0 ? `, where: { ${filters.join(", ")} }` : "";

      const useATokensField = cfg.hasIsPaused !== false ? "\n          useATokens" : "";
      const query = `{
        repays(first: ${first}, orderBy: timestamp, orderDirection: desc${where}) {
          id
          txHash
          timestamp
          user { id }
          repayer
          reserve { symbol name decimals }
          amount${useATokensField}
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 10 — get_aave_flash_loans
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_flash_loans",
  {
    description:
      "Use this when the user asks about AAVE flash loans — " +
      "'Show me recent flash loans on Ethereum', 'What assets are flash-loaned most?', " +
      "'How much in flash loan fees has AAVE earned?'. " +
      "Returns: initiator address, asset borrowed, amount, fee paid (totalFee), and timestamp. " +
      "Flash loans must be borrowed and repaid within a single transaction.",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(20)
        .describe("Number of flash loan events to return (1–100, default 20)"),
    },
  },
  async ({ chain, first }) => {
    try {
      const cfg = CHAINS[chain];

      const v3Fields = cfg.hasIsPaused !== false ? "\n          lpFee\n          protocolFee" : "";
      const query = `{
        flashLoans(first: ${first}, orderBy: timestamp, orderDirection: desc) {
          id
          timestamp
          initiator { id }
          reserve { symbol name decimals }
          amount
          totalFee${v3Fields}
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 10 — get_reserve_rate_history
// ---------------------------------------------------------------------------
server.registerTool(
  "get_reserve_rate_history",
  {
    description:
      "Use this when the user asks about historical AAVE rates or TVL trends — " +
      "'How has USDC supply rate changed over time?', 'Show me ETH borrow rate history on Polygon', " +
      "'What was the utilization rate last week?'. " +
      "Returns timestamped snapshots of: liquidityRate, variableBorrowRate, stableBorrowRate, " +
      "utilizationRate, availableLiquidity, totalLiquidity, totalCurrentVariableDebt. " +
      "On Avalanche V2, each snapshot's tvl is availableLiquidity + total debt; raw totalLiquidity can be negative. " +
      "Rates are RAY APR (1e27). Compounded APY is ((1 + apr/31536000)^31536000 - 1). " +
      "Get the reserve ID from get_aave_reserves (the 'id' field = underlyingAsset + poolAddress).",
    inputSchema: {
      chain: z.enum(LENDING_CHAIN_NAMES).describe("Chain identifier"),
      reserveId: z
        .string()
        .describe(
          "Reserve ID — from get_aave_reserves 'id' field. " +
            "For AAVE V2/V3: concatenation of underlyingAsset + pool address (lowercase)."
        ),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(30)
        .describe("Number of historical snapshots to return (default 30)"),
    },
  },
  async ({ chain, reserveId, first }) => {
    try {
      const cfg = CHAINS[chain];
      const id = requireReserveId(reserveId);

      const reserve = await queryConfiguredChain(cfg, `{ reserve(id: "${id}") { id } }`) as { reserve?: { id: string } | null };
      if (!reserve.reserve) throw new Error(`Unknown reserveId "${reserveId}" on ${chain}.`);

      const stableDebtField = cfg.tvlFromAvailablePlusDebt ? "\n          totalPrincipalStableDebt" : "";
      const query = `{
        reserveParamsHistoryItems(
          first: ${first},
          orderBy: timestamp,
          orderDirection: desc,
          where: { reserve: "${id}" }
        ) {
          timestamp
          liquidityRate
          variableBorrowRate
          stableBorrowRate
          utilizationRate
          availableLiquidity
          totalLiquidity
          totalCurrentVariableDebt${stableDebtField}
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(cfg.tvlFromAvailablePlusDebt ? attachAvailablePlusDebtTvl(data) : data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 11 — find_best_rates
// ---------------------------------------------------------------------------
server.registerTool(
  "find_best_rates",
  {
    description:
      "Use this when the user asks 'Where should I supply USDC for the best yield?', " +
      "'Which chain has the lowest WETH borrow rate?', " +
      "'Compare AAVE rates across chains for USDC', " +
      "'Best AAVE lending rates for DAI'. " +
      "Queries all AAVE lending deployments in parallel for the given asset, then ranks by APY. " +
      "Skips anomalous pools. " +
      "Returns a ranked table with chain, supply APY, variable borrow APY, utilization, and approx available liquidity. " +
      "Includes a _recommendation field with the best option. " +
      "For a live quote across every Aave V3 market (Core, Lido, EtherFi, Horizon, and newer chains), use compare_aave_rates — this tool reads subgraph deployments and needs GRAPH_API_KEY.",
    inputSchema: {
      asset: z
        .string()
        .describe(
          "Token symbol to compare, e.g. 'USDC', 'WETH', 'USDT', 'WBTC', 'DAI'. " +
            "Case-insensitive partial match (e.g. 'USDC' matches 'USDC.e')."
        ),
      side: z
        .enum(["supply", "borrow"])
        .default("supply")
        .describe(
          "'supply' = rank by highest supply APY; 'borrow' = rank by lowest variable borrow APY. Default: supply."
        ),
      minLiquidityUSD: z
        .number()
        .default(100_000)
        .describe(
          "Minimum available liquidity (approx USD) to include a market. Default $100K. Set to 0 to include all."
        ),
    },
  },
  async ({ asset, side, minLiquidityUSD }) => {
    try {
      const assetUpper = asset.toUpperCase();
      const chains = LENDING_CHAIN_NAMES;

      const query = `{
        reserves(
          where: { symbol_contains_nocase: "${assetUpper}" }
          first: 20
        ) {
          symbol
          decimals
          liquidityRate
          variableBorrowRate
          utilizationRate
          totalLiquidity
          availableLiquidity
          totalATokenSupply
          totalCurrentVariableDebt
          totalPrincipalStableDebt
          price { priceInEth }
        }
      }`;

      const settled = await Promise.allSettled(
        chains.map(async (chainKey) => {
          const cfg = CHAINS[chainKey];
          const data = await queryConfiguredChain(cfg, query);
          return { chainKey, cfg, data };
        })
      );

      type Row = {
        chain: string;
        chainKey: string;
        symbol: string;
        supplyAPY: number;
        variableBorrowAPY: number;
        utilization: number;
        availLiqUSD: number;
        warning?: string;
      };

      const rows: Row[] = [];

      for (const result of settled) {
        if (result.status !== "fulfilled") continue;
        const { chainKey, cfg, data } = result.value;
        const reserves = (data as Record<string, unknown>)["reserves"] as
          | Array<Record<string, unknown>>
          | undefined;
        if (!reserves || reserves.length === 0) continue;

        for (const reserve of reserves) {
          const sym = reserve["symbol"] as string;
          const decimals = Number(reserve["decimals"] ?? 18);
          const supplyAPY = rayToApyNumber(String(reserve["liquidityRate"] ?? "0"));
          const borrowAPY = rayToApyNumber(String(reserve["variableBorrowRate"] ?? "0"));
          const util = Number(reserve["utilizationRate"] ?? "0");
          const totalLiq = Number(reserve["totalLiquidity"] ?? "0");
          const derivedAvail = availableRawUnits(reserve);
          const availLiq = Number(derivedAvail?.units ?? reserve["availableLiquidity"] ?? "0");
          const rawPrice = Number(
            ((reserve["price"] as Record<string, unknown>)?.["priceInEth"] as string) ?? "0"
          );
          // V3 subgraphs store oracle price as USD × 1e8 (Chainlink standard).
          // V2 subgraphs store as ETH × 1e18. Distinguish by magnitude.
          const priceUSD = cfg.version !== "v2"
            ? rawPrice / 1e8                     // V3: USD with 8 decimals
            : (rawPrice / 1e18) * 3000;          // V2: ETH with 18 decimals × ~$3k

          const availTokens = availLiq / Math.pow(10, decimals);
          const availLiqUSD = priceUSD > 0 ? availTokens * priceUSD : 0;

          let warning: string | undefined;
          // Avalanche V2 totalLiquidity/totalDeposits go negative on some reserves.
          // TVL is not taken from those fields, so a negative totalLiquidity is not
          // a reason to drop the market. Utilization still comes from the subgraph.
          if (totalLiq < 0 && !cfg.tvlFromAvailablePlusDebt) {
            warning = "NEGATIVE_LIQUIDITY — accounting artifact from token migration";
          } else if (util > 1.0) {
            warning = `OVER_UTILIZED (${(util * 100).toFixed(0)}%) — accounting artifact`;
          }

          rows.push({ chain: cfg.chain, chainKey, symbol: sym, supplyAPY, variableBorrowAPY: borrowAPY, utilization: util, availLiqUSD, warning });
        }
      }

      if (rows.length === 0) {
        return textResult({ message: `No AAVE markets found for '${asset}'.` });
      }

      const healthy = rows.filter((r) => !r.warning && r.availLiqUSD >= minLiquidityUSD);
      const anomalous = rows.filter((r) => !!r.warning);
      const tooSmall = rows.filter((r) => !r.warning && r.availLiqUSD < minLiquidityUSD);

      if (side === "supply") {
        healthy.sort((a, b) => b.supplyAPY - a.supplyAPY);
      } else {
        healthy.sort((a, b) => a.variableBorrowAPY - b.variableBorrowAPY);
      }

      const fmtUSD = (usd: number) =>
        usd >= 1e9 ? "$" + (usd / 1e9).toFixed(2) + "B"
        : usd >= 1e6 ? "$" + (usd / 1e6).toFixed(1) + "M"
        : usd >= 1e3 ? "$" + (usd / 1e3).toFixed(0) + "K"
        : "$" + usd.toFixed(0);

      const ranked = healthy.map((r, i) => ({
        rank: i + 1,
        chain: r.chain,
        symbol: r.symbol,
        supplyAPY: r.supplyAPY.toFixed(2) + "%",
        variableBorrowAPY: r.variableBorrowAPY.toFixed(2) + "%",
        utilization: (r.utilization * 100).toFixed(1) + "%",
        availLiq_approxUSD: fmtUSD(r.availLiqUSD),
      }));

      const response: Record<string, unknown> = {
        asset: assetUpper,
        side,
        ranked,
        _note:
          "supplyAPY / variableBorrowAPY are compounded (Aave UI style). Raw subgraph rates are APR in RAY. " +
          "Available liquidity is aToken supply minus debt when those fields are present. " +
          "availLiq_approxUSD: V3 chains use on-chain USD oracle (8 dec); V2 uses ETH oracle × $3,000 estimate. " +
          "V2 legacy chains included.",
      };

      const best = ranked[0];
      if (best) {
        response["_recommendation"] =
          side === "supply"
            ? `Best supply rate: ${best.chain} ${best.symbol} at ${best.supplyAPY} APY (~${best.availLiq_approxUSD} available to deposit).`
            : `Lowest borrow rate: ${best.chain} ${best.symbol} at ${best.variableBorrowAPY} variable APY.`;
      } else {
        response["_recommendation"] = `No healthy markets found for '${asset}' meeting the liquidity threshold ($${minLiquidityUSD.toLocaleString()}).`;
      }

      if (anomalous.length > 0) {
        response["_skippedAnomalous"] = anomalous.map(
          (r) => `${r.chain} ${r.symbol}: ${r.warning}`
        );
      }
      if (tooSmall.length > 0) {
        response["_skippedLowLiquidity"] = tooSmall.map(
          (r) => `${r.chain} ${r.symbol}: ~${fmtUSD(r.availLiqUSD)} available`
        );
      }

      return textResult(response);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 12 — get_governance_proposals
// ---------------------------------------------------------------------------
server.registerTool(
  "get_governance_proposals",
  {
    description:
      "Use this when the user asks about AAVE governance — " +
      "'Show me recent AAVE governance proposals', 'What proposals are currently active?', " +
      "'What is the status of AAVE proposal #X?', 'Show me governance voting activity'. " +
      "Queries the AAVE Governance V3 subgraph on Ethereum. " +
      "Returns: proposal ID, creator, access level (1=short executor/2=long executor), " +
      "current state integer, stateName, voting duration (seconds), for/against votes, title, and payload info. " +
      "Governance V3 states match IGovernanceCore: Null=0, Created=1, Active=2, Queued=3, " +
      "Executed=4, Failed=5, Cancelled=6, Expired=7. Filter by that integer or by the state name.",
    inputSchema: {
      first: z
        .number()
        .min(1)
        .max(50)
        .default(10)
        .describe("Number of proposals to return (1–50, default 10)"),
      state: z
        .union([z.number(), z.string()])
        .optional()
        .describe(
          "Optional: filter by Governance V3 state. Integer or name. " +
            "0=Null, 1=Created, 2=Active, 3=Queued, 4=Executed, 5=Failed, 6=Cancelled, 7=Expired"
        ),
    },
  },
  async ({ first, state }) => {
    try {
      const cfg = CHAINS["governance"];
      const stateFilter = resolveGovernanceStateFilter(state);
      const where = stateFilter !== undefined ? `, where: { state: ${stateFilter} }` : "";
      const query = `{
        proposals(first: ${first}, orderBy: proposalId, orderDirection: desc${where}) {
          proposalId
          creator
          accessLevel
          ipfsHash
          state
          votingDuration
          snapshotBlockHash
          proposalMetadata { title }
          votes {
            forVotes
            againstVotes
          }
          payloads {
            id
            accessLevel
          }
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(annotateGovernanceProposals(data));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 13 — get_proposal_votes
// ---------------------------------------------------------------------------
server.registerTool(
  "get_proposal_votes",
  {
    description:
      "Use this when the user asks about the vote totals on a specific AAVE governance proposal — " +
      "'How did proposal #X vote?', 'Show me the for/against breakdown for proposal #185', " +
      "'Did proposal #X pass?'. " +
      "Returns aggregate vote totals: total forVotes and againstVotes for the proposal. " +
      "Note: individual per-voter records are not indexed in this subgraph.",
    inputSchema: {
      proposalId: z
        .string()
        .describe("AAVE governance proposal ID (numeric string, e.g. '185')"),
    },
  },
  async ({ proposalId }) => {
    try {
      const cfg = CHAINS["governance"];
      const query = `{
        proposalVotes_collection(
          where: { id: "${proposalId}" }
        ) {
          id
          forVotes
          againstVotes
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 13 — query_aave_subgraph
// ---------------------------------------------------------------------------
server.registerTool(
  "query_aave_subgraph",
  {
    description:
      "Use this when a pre-built tool doesn't cover the user's need — " +
      "execute a raw GraphQL query against any AAVE chain's subgraph. " +
      "Use get_aave_schema first to explore available entities and fields. " +
      "Lending schema entities: reserves, userReserves, borrows, supplies (V3) / deposits (V2), " +
      "repays, liquidationCalls, flashLoans, pool, protocol, reserveParamsHistoryItems. " +
      "Governance schema entities: proposals, proposalVotes_collection, payloads, " +
      "votingPortals, votingConfigs, proposalMetadata_collection.",
    inputSchema: {
      chain: z.enum(CHAIN_NAMES).describe("Chain identifier (includes 'governance')"),
      query: z.string().describe("GraphQL query string"),
      variables: z
        .record(z.unknown())
        .optional()
        .describe("Optional GraphQL variables"),
    },
  },
  async ({ chain, query, variables }) => {
    try {
      const cfg = CHAINS[chain];
      const data = await queryConfiguredChain(cfg, query, variables);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 14 — get_aave_schema
// ---------------------------------------------------------------------------
server.registerTool(
  "get_aave_schema",
  {
    description:
      "Use this to introspect the full GraphQL schema for any AAVE chain's subgraph. " +
      "Returns all queryable root fields and their types. " +
      "Useful before writing a custom query_aave_subgraph call, or to understand " +
      "what data is available on a specific chain/version.",
    inputSchema: {
      chain: z.enum(CHAIN_NAMES).describe("Chain identifier (includes 'governance')"),
    },
  },
  async ({ chain }) => {
    try {
      const cfg = CHAINS[chain];
      const query = `{
        __schema {
          queryType {
            fields {
              name
              description
              type { name kind ofType { name kind } }
            }
          }
        }
      }`;
      const data = await queryConfiguredChain(cfg, query);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ===========================================================================
// LIQUIDATION RISK TOOLS — 5 chains via permanent subgraph IDs (/subgraphs/id/)
// ===========================================================================

// ---------------------------------------------------------------------------
// Tool 15 — get_at_risk_positions
// ---------------------------------------------------------------------------
server.registerTool(
  "get_at_risk_positions",
  {
    description:
      "Find Aave positions at risk of liquidation across 5 chains. " +
      "Risk Intelligence v5.1.0 Position rows include debtUSD, collateralUSD, hasDebt, and riskSource when present. " +
      "Returns positions with health factor, risk score (0–100), risk level " +
      "(critical/danger/warning), collateral, and debt amounts. " +
      "By default, positions with debt under minDebtUsd (default 1000) are omitted so dust accounts do not bury real liquidation risk. " +
      "Pass minDebtUsd=0 to include dust. The applied filter is reported on the response. " +
      "Use when asked: 'Which positions are close to liquidation on Arbitrum?', " +
      "'Show me the riskiest Aave positions on Base', 'How many critical positions are there?'",
    inputSchema: {
      chain: z.enum(RISK_CHAIN_NAMES).describe(
        "Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"
      ),
      riskLevel: z
        .enum(["critical", "danger", "warning"])
        .optional()
        .describe("Filter by risk level (omit to get all non-safe positions)"),
      first: z
        .number()
        .min(1)
        .max(100)
        .default(25)
        .describe("Number of positions to return (default 25), sorted by riskScore desc"),
      minDebtUsd: z
        .number()
        .min(0)
        .default(1000)
        .describe("Minimum debt in USD. Default 1000. Pass 0 to include dust accounts."),
    },
  },
  async ({ chain, riskLevel, first, minDebtUsd }) => {
    try {
      const data = await getAtRiskPositions(chain, riskLevel, first, minDebtUsd);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 16 — get_user_risk_profile
// ---------------------------------------------------------------------------
server.registerTool(
  "get_user_risk_profile",
  {
    description:
      "Get a user's full liquidation risk profile on a specific chain — " +
      "all their positions with health factors, risk scores, collateral, and debt. " +
      "Use when asked: 'Is wallet 0x... at risk of liquidation?', " +
      "'What's the health factor for this address on Base?', " +
      "'Show me this user's risk across all their Aave positions'.",
    inputSchema: {
      chain: z.enum(RISK_CHAIN_NAMES).describe(
        "Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"
      ),
      userAddress: z.string().describe("Wallet address (0x...)"),
    },
  },
  async ({ chain, userAddress }) => {
    try {
      const data = await getUserRiskPositions(chain, requireAddress(userAddress, "userAddress"));
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 17 — get_protocol_risk_stats
// ---------------------------------------------------------------------------
server.registerTool(
  "get_protocol_risk_stats",
  {
    description:
      "Get aggregate risk statistics for Aave on a chain — total positions, " +
      "and how many are in danger, warning, or critical state. " +
      "Use when asked: 'How healthy is Aave on Ethereum right now?', " +
      "'How many positions are at risk on Arbitrum?', " +
      "'Give me a risk overview of the protocol'.",
    inputSchema: {
      chain: z.enum(RISK_CHAIN_NAMES).describe(
        "Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"
      ),
    },
  },
  async ({ chain }) => {
    try {
      const data = await getProtocolRiskStats(chain);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 18 — get_risk_alerts
// ---------------------------------------------------------------------------
server.registerTool(
  "get_risk_alerts",
  {
    description:
      "Get recent risk level transitions — when positions moved between " +
      "safe/warning/danger/critical states. Shows previous and new risk level, " +
      "health factor at transition, and timestamp. " +
      "Use when asked: 'Which positions recently became at risk?', " +
      "'Show me health factor drops on Polygon', " +
      "'Has wallet 0x... had any risk alerts?'.",
    inputSchema: {
      chain: z.enum(RISK_CHAIN_NAMES).describe(
        "Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"
      ),
      first: z.number().min(1).max(100).default(25).describe("Number of alerts (default 25)"),
      userAddress: z.string().optional().describe("Optional: filter by wallet address"),
    },
  },
  async ({ chain, first, userAddress }) => {
    try {
      const data = await getRiskAlerts(chain, first, optionalAddress(userAddress, "userAddress"));
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 19 — get_risk_liquidations
// ---------------------------------------------------------------------------
server.registerTool(
  "get_risk_liquidations",
  {
    description:
      "Get liquidation events from the risk subgraph — includes collateral asset, " +
      "debt asset, amounts, liquidator, and transaction hash. " +
      "Complements get_aave_liquidations with risk-specific context. " +
      "Use when asked: 'Show recent liquidations on Base', " +
      "'Was this wallet liquidated?', 'What collateral was seized?'.",
    inputSchema: {
      chain: z.enum(RISK_CHAIN_NAMES).describe(
        "Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"
      ),
      first: z.number().min(1).max(100).default(25).describe("Number of events (default 25)"),
      userAddress: z.string().optional().describe("Optional: filter by liquidated user"),
    },
  },
  async ({ chain, first, userAddress }) => {
    try {
      const data = await getRiskLiquidations(chain, first, optionalAddress(userAddress, "userAddress"));
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 20 — get_health_factor_history
// ---------------------------------------------------------------------------
server.registerTool(
  "get_health_factor_history",
  {
    description:
      "Get a user's health factor history over time — shows how their risk " +
      "has changed block by block. Useful for trend analysis and understanding " +
      "if a position is deteriorating. " +
      "Use when asked: 'How has this wallet's health factor changed?', " +
      "'Is this position getting riskier over time?', " +
      "'Show me the health factor trend for 0x...'.",
    inputSchema: {
      chain: z.enum(RISK_CHAIN_NAMES).describe(
        "Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"
      ),
      userAddress: z.string().describe("Wallet address (0x...)"),
      first: z.number().min(1).max(200).default(50).describe("Number of snapshots (default 50)"),
    },
  },
  async ({ chain, userAddress, first }) => {
    try {
      const data = await getHealthFactorHistory(chain, requireAddress(userAddress, "userAddress"), first);
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 21 — get_cross_chain_risk_summary
// ---------------------------------------------------------------------------
server.registerTool(
  "get_cross_chain_risk_summary",
  {
    description:
      "Get a cross-chain risk overview across all 5 chains (Ethereum, Arbitrum, " +
      "Base, Polygon, Optimism) in a single call. Returns protocol-level risk stats " +
      "for each chain: total positions, danger/warning/critical counts. " +
      "Use when asked: 'Which chain has the most at-risk positions?', " +
      "'Give me a risk dashboard across all chains', " +
      "'Compare Aave risk levels across networks'.",
    inputSchema: {},
  },
  async () => {
    try {
      const data = await getCrossChainRiskSummary();
      return textResult(data);
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool 22 — list_risk_chains
// ---------------------------------------------------------------------------
server.registerTool(
  "list_risk_chains",
  {
    description:
      "List all available liquidation risk chains with their names, networks, " +
      "permanent subgraph IDs (gateway /subgraphs/id/, so republishes including " +
      "Risk Intelligence v5.1.0 are followed automatically), and 30-day query volumes. " +
      "Use when asked: 'Which chains have liquidation risk data?', " +
      "'What risk subgraphs are available?'.",
    inputSchema: {},
  },
  async () => {
    try {
      return textResult(
        Object.entries(LIQUIDATION_RISK_CHAINS).map(([key, cfg]) => ({
          chainKey: key,
          ...cfg,
        }))
      );
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool — get_top_liquidators (Risk Intelligence v5.1.0)
// ---------------------------------------------------------------------------
server.registerTool(
  "get_top_liquidators",
  {
    description:
      "Rank Aave V3 liquidators from Risk Intelligence v5.1.0 by liquidationCount. " +
      "Returns each liquidator's lifetime liquidation count, first/last liquidation block, " +
      "and last liquidation timestamp. When a liquidator address is given, or for the top few rows, " +
      "also returns per-asset debt repaid and collateral seized, with symbols resolved from aaveReserveAssets. " +
      "Each liquidator's assets list is capped by assetsLimit (default 5) and reports totalAssetsCount. " +
      "Legacy MKR (bytes32 symbol) falls back to MKR / 18 decimals. " +
      "Use when asked: 'Who are the top liquidators on Aave Ethereum?', " +
      "'What has liquidator 0x... seized on Arbitrum?'.",
    inputSchema: {
      chain: z
        .enum(RISK_CHAIN_NAMES)
        .default("risk-ethereum")
        .describe("Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"),
      liquidator: z.string().optional().describe("Optional liquidator wallet address (0x...)"),
      limit: z
        .number()
        .min(1)
        .max(50)
        .default(15)
        .describe("Number of liquidators to return (default 15, max 50), ordered by liquidationCount desc"),
      assetsLimit: z
        .number()
        .min(1)
        .max(50)
        .default(5)
        .describe("Max asset legs returned per liquidator (default 5, max 50). totalAssetsCount reports the full count."),
    },
  },
  async ({ chain, liquidator, limit, assetsLimit }) => {
    try {
      return textResult(await getTopLiquidators({ chain, liquidator, limit, assetsLimit }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool — get_account_risk_history (Risk Intelligence v5.1.0)
// ---------------------------------------------------------------------------
server.registerTool(
  "get_account_risk_history",
  {
    description:
      "Lifetime Aave account risk history from Risk Intelligence v5.1.0: " +
      "minimum observed health factor, risk-category transitions, liquidation count, " +
      "latest account state (collateral/debt USD and raw base units, LTV/LT bps, health factor, riskCategory), " +
      "and recent account observations. NO_DEBT accounts report healthFactorDisplay \"infinite\". " +
      "Wallet addresses are normalized to lowercase. " +
      "Use when asked: 'What is the lowest health factor this wallet has had?', " +
      "'How many times has 0x... been liquidated?', 'Show recent risk observations for this account'.",
    inputSchema: {
      user: z.string().describe("Wallet address (0x...), normalized to lowercase"),
      chain: z
        .enum(RISK_CHAIN_NAMES)
        .default("risk-ethereum")
        .describe("Liquidation risk chain: risk-ethereum, risk-arbitrum, risk-base, risk-polygon, risk-optimism"),
      observationsLimit: z
        .number()
        .min(1)
        .max(50)
        .default(10)
        .describe("Recent aaveAccountObservations to return (default 10, max 50)"),
    },
  },
  async ({ user, chain, observationsLimit }) => {
    try {
      return textResult(await getAccountRiskHistory({ user, chain, observationsLimit }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool — get_protocol_deficit (Deficit & Recovery)
// ---------------------------------------------------------------------------
server.registerTool(
  "get_protocol_deficit",
  {
    description:
      "Aave V3 Ethereum protocol deficit and recovery: per-reserve bad debt created, covered, " +
      "still outstanding, and peak deficit, plus active or recent deficit episodes and recent movements. " +
      "Backed by the Deficit & Recovery subgraph (deficit-recovery-ethereum). " +
      "Use when asked: 'How much Aave Ethereum bad debt is still outstanding?', " +
      "'Show active WETH deficit episodes', 'What recent deficit movements happened on USDT?'.",
    inputSchema: {
      activeOnly: z
        .boolean()
        .optional()
        .describe("If true, keep reserves with outstanding deficit, only active episodes, and only movements on those active episodes"),
      symbol: z.string().optional().describe("Optional token symbol filter, case-insensitive (e.g. WETH, USDT)"),
      limit: z.number().min(1).max(100).default(20).describe("Rows per collection (default 20)"),
    },
  },
  async ({ activeOnly, symbol, limit }) => {
    try {
      return textResult(await getProtocolDeficit({ activeOnly, symbol, limit }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Tool — get_risk_parameter_changes (Governance Risk)
// ---------------------------------------------------------------------------
server.registerTool(
  "get_risk_parameter_changes",
  {
    description:
      "Aave V3 Ethereum risk-parameter history from the Governance Risk subgraph: " +
      "current parameters (LTV, liquidation threshold, caps, and related keys) and recent parameterChanges. " +
      "ParameterChange uses `transaction` (not transactionHash) and includes timestampIso. " +
      "Optional symbol filter is case-insensitive. Optional key filters parameters and parameterChanges " +
      "(e.g. reserveFactor, liquidationThreshold, ltv, borrowCap, supplyCap). " +
      "Use when asked: 'What Aave Ethereum risk parameters changed recently?', " +
      "'Show USDC borrow cap changes', 'What is the current WETH liquidation threshold?'.",
    inputSchema: {
      symbol: z.string().optional().describe("Optional token symbol filter, case-insensitive (e.g. USDC, WETH)"),
      key: z
        .string()
        .optional()
        .describe("Optional parameter key filter, e.g. reserveFactor, liquidationThreshold, ltv, borrowCap, supplyCap"),
      limit: z.number().min(1).max(100).default(25).describe("Rows per collection (default 25)"),
    },
  },
  async ({ symbol, key, limit }) => {
    try {
      return textResult(await getRiskParameterChanges({ symbol, key, limit }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Live on-chain reads (view contracts) — fresh as of current block,
// complements subgraph queries which lag chainhead.
// ---------------------------------------------------------------------------

// Tool: get_live_user_account_data — canonical current-block health factor
server.registerTool(
  "get_live_user_account_data",
  {
    description:
      "LIVE on-chain read of a user's Aave V3 account state via Pool.getUserAccountData. " +
      "Returns current-block health factor, total collateral/debt (base units, 8 decimals), " +
      "available borrows, current liquidation threshold, and LTV. " +
      "Use this BEFORE reporting any 'critical' or 'liquidatable' position from subgraph " +
      "data — subgraphs lag chainhead by N blocks and a position rated CRITICAL in the " +
      "index may already be liquidated (or no longer at risk). " +
      "Response includes as_of.block so freshness survives context compaction.",
    inputSchema: {
      chain: z.enum(RPC_CHAIN_NAMES).describe("RPC chain key: ethereum, base, arbitrum, polygon, optimism, avalanche"),
      userAddress: z.string().describe("0x-prefixed wallet address to query"),
    },
  },
  async ({ chain, userAddress }) => {
    try {
      return textResult(await getLiveUserAccountData(chain, userAddress));
    } catch (error) {
      // A timeout here is nearly always the unconfigured public RPC,
      // so say which env var fixes it rather than surfacing a bare
      // 'HTTP request failed'.
      const e = error instanceof Error ? error : new Error(String(error));
      e.message = e.message + rpcHint(chain);
      return errorResult(e);
    }
  }
);

// Tool: get_live_reserve_detail — single reserve, full state + config
server.registerTool(
  "get_live_reserve_detail",
  {
    description:
      "LIVE on-chain read of one reserve via AaveProtocolDataProvider — " +
      "current rates (supply/variable/stable APY), totals (aToken/stable/variable debt), " +
      "indexes, plus config (LTV, liquidation threshold/bonus, reserve factor, " +
      "active/frozen flags), token addresses (aToken/sDebt/vDebt), and caps. " +
      "Authoritative current-block snapshot for a single asset.",
    inputSchema: {
      chain: z.enum(RPC_CHAIN_NAMES).describe("RPC chain key"),
      assetAddress: z.string().describe("Underlying asset 0x address (e.g. USDC, WETH)"),
    },
  },
  async ({ chain, assetAddress }) => {
    try {
      return textResult(await getLiveReserveDetail(chain, assetAddress));
    } catch (error) {
      // A timeout here is nearly always the unconfigured public RPC,
      // so say which env var fixes it rather than surfacing a bare
      // 'HTTP request failed'.
      const e = error instanceof Error ? error : new Error(String(error));
      e.message = e.message + rpcHint(chain);
      return errorResult(e);
    }
  }
);

// Tool: get_v3_position_risk — live oracle valuation, shocks, and risk flags.
// Subgraph prices lag AaveOracle; this is the read to use before quoting HF.
server.registerTool(
  "get_v3_position_risk",
  {
    description:
      "LIVE Aave V3 position risk priced by AaveOracle at the current block, not by the V3 subgraph. " +
      "Subgraph oracle snapshots can lag badly (a collateral health factor then looks safer than it is). " +
      "Reads Pool.getUserAccountData, getReservesList, and e-mode; PoolDataProvider user balances, " +
      "configuration, caps, aToken supply, total debt, and rates; AaveOracle.getAssetPrice. " +
      "Returns block timestamp, health factor, collateral and debt USD, current LTV, max LTV, " +
      "weighted liquidation threshold, per-asset collateral (amount, USD, LTV, liquidation threshold, " +
      "used-as-collateral, supply APY) and debt (variable/stable, borrow APY). " +
      "Scenarios: health factor after a joint drop of all non-stable collateral by each shock percent, " +
      "the joint drop that reaches HF 1, and each collateral asset's price at HF 1 holding the others constant " +
      "('cannot liquidate alone' when HF stays above 1 at price 0). " +
      "Also the repay of each debt asset or collateral add needed to reach targetHealthFactor (0 if already above), " +
      "borrow and withdraw headroom at that target, and risk flags: LTV-0 collateral (counts toward HF, adds no borrow power, " +
      "blocks withdrawing other collateral), frozen or paused reserves, supply caps over 95% full with remaining headroom, " +
      "single-asset concentration, and a subgraph-vs-oracle warning above 2% when GRAPH_API_KEY is set. " +
      "Supply-cap flags are skipped for dust (user supply under $1 or under 0.1% of collateral), for frozen reserves " +
      "(those only say frozen), and when cap utilization is not a sane percentage — never a multi-million percent. " +
      "A malformed userAddress returns an invalid-address error and does not mention RPC endpoints. " +
      "A wallet with no supply and no debt is reported as no open position. " +
      "E-mode uses the category LTV and liquidation threshold for assets on the collateral bitmap, and a non-zero category price source. " +
      "Markets: ethereum, base, arbitrum, polygon, optimism, avalanche — add one by extending the V3 market map " +
      "(Pool, PoolDataProvider, Oracle). Optional rpcUrl overrides ETHEREUM_RPC_URL / BASE_RPC_URL / ...; " +
      "otherwise public fallbacks are used (Ethereum starts at https://ethereum-rpc.publicnode.com).",
    inputSchema: {
      chain: z.enum(V3_MARKET_NAMES).describe(
        "V3 market: ethereum, base, arbitrum, polygon, optimism, avalanche"
      ),
      userAddress: z.string().describe("Wallet address (0x...)"),
      shocks: z.array(z.number().min(0).max(100)).default([5, 10, 20, 30, 50]).describe(
        "Percent drops applied jointly to every non-stable collateral asset. Default [5, 10, 20, 30, 50]."
      ),
      targetHealthFactor: z.number().positive().default(1.8).describe(
        "Health factor to reach by repaying or adding collateral, and the floor for borrow/withdraw headroom. Default 1.8."
      ),
      rpcUrl: z.string().url().optional().describe(
        "Optional JSON-RPC URL for this call. When omitted, the chain's *_RPC_URL env var is used, then public fallbacks."
      ),
    },
  },
  async ({ chain, userAddress, shocks, targetHealthFactor, rpcUrl }) => {
    try {
      return textResult(await getV3PositionRisk({
        chain,
        userAddress,
        shocks,
        targetHealthFactor,
        rpcUrl,
      }));
    } catch (error) {
      return errorResult(positionRiskError(chain, error));
    }
  }
);

// Tool: compare_aave_rates — live V3 APYs from the public Aave API, every market.
server.registerTool(
  "compare_aave_rates",
  {
    description:
      "Compare live Aave V3 borrow and supply APYs across every mainnet market the public Aave API lists: " +
      "Ethereum Core, Lido, EtherFi, Horizon, Base, Arbitrum, Optimism, Polygon, Avalanche, BNB, Gnosis, " +
      "Linea, Plasma, Scroll, zkSync, Sonic, Soneium, and the rest. " +
      "Reads https://api.v3.aave.com/graphql (override with AAVE_V3_API_URL). No Graph API key and no RPC. " +
      "Default symbols are USDC, USDT, USDT0, USDC.e, GHO, DAI, USDS, RLUSD, PYUSD, and USDe " +
      "(USD₮0 matches USDT0; USDC does not match USDC.e). " +
      "side 'borrow' (default) sorts cheapest borrow APY first. side 'supply' sorts highest supply APY first. " +
      "Frozen, paused, and non-borrowable reserves are listed after markets you can actually use. " +
      "Each row has market, chain, APY, available liquidity USD, and borrowing state. " +
      "minLiquidityUsd drops a market whose available liquidity is below that size, so a $60k borrow does not rank a $6k pool. " +
      "amountUsd drops markets that cannot fill the size and warns when the size is more than 20% of available liquidity, because the rate would jump. " +
      "Horizon is flagged permissioned/institutional. EtherFi and Lido are flagged restricted-collateral. " +
      "excludePermissioned omits Horizon. The call times out instead of hanging when the API is slow.",
    inputSchema: {
      symbols: z
        .array(z.string())
        .optional()
        .describe(
          "Symbols to compare. Default: USDC, USDT, USDT0, USDC.e, GHO, DAI, USDS, RLUSD, PYUSD, USDe."
        ),
      side: z
        .enum(["borrow", "supply"])
        .default("borrow")
        .describe("'borrow' = cheapest borrow APY first. 'supply' = highest supply APY first. Default borrow."),
      minLiquidityUsd: z
        .number()
        .nonnegative()
        .optional()
        .describe("Drop markets with less available liquidity than this many USD."),
      amountUsd: z
        .number()
        .positive()
        .optional()
        .describe(
          "Intended size in USD. Markets with less available liquidity are omitted. " +
            "Markets where this is more than 20% of available liquidity are kept and warned."
        ),
      excludePermissioned: z
        .boolean()
        .default(false)
        .describe("Omit permissioned institutional markets (Horizon). EtherFi and Lido stay, with a collateral note."),
    },
  },
  async ({ symbols, side, minLiquidityUsd, amountUsd, excludePermissioned }) => {
    try {
      return textResult(
        await compareAaveRates({ symbols, side, minLiquidityUsd, amountUsd, excludePermissioned })
      );
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Session state — durable findings store, survives compaction & restart.
// Stored as JSONL at $GRAPH_AAVE_MCP_STATE_DIR/findings.jsonl
// (default ~/.graph-aave-mcp/findings.jsonl).
// ---------------------------------------------------------------------------

// Tool: note_finding
server.registerTool(
  "note_finding",
  {
    description:
      "Persist a user-stated preference, watchlist entry, threshold, or any context " +
      "that should survive conversation compaction and MCP restart. Examples: " +
      "'monitor wallet 0xabc... on Base and Arbitrum', 'ignore stETH HF dips above 1.5', " +
      "'alert only when collateral > $10k'. Returns the saved finding with an id. " +
      "Call get_session_state at workflow start to recover saved findings.",
    inputSchema: {
      text: z.string().describe("The finding to remember verbatim"),
      tags: z.array(z.string()).optional().describe("Optional tags for filtering (e.g. ['watchlist','wallet'])"),
      namespace: z.string().optional().describe("Optional namespace to scope findings (default: 'default')"),
    },
  },
  async ({ text, tags, namespace }) => {
    try {
      return textResult(await noteFinding(text, { tags, namespace }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// Tool: get_session_state
server.registerTool(
  "get_session_state",
  {
    description:
      "Recover saved findings from the durable store — call this at the START of any " +
      "monitoring workflow (e.g. cross_chain_risk_monitor) to re-orient after compaction " +
      "or restart. Returns user-stated preferences, watchlists, and thresholds saved " +
      "via note_finding. Treat returned findings as standing instructions for the session.",
    inputSchema: {
      namespace: z.string().optional().describe("Namespace to read (default: 'default')"),
    },
  },
  async ({ namespace }) => {
    try {
      return textResult(await getSessionState(namespace));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// Tool: list_findings — filtered/paginated read
server.registerTool(
  "list_findings",
  {
    description:
      "List saved findings with filters. Use get_session_state for the simple case; " +
      "use this when you need tag or pagination filtering.",
    inputSchema: {
      namespace: z.string().optional(),
      tag: z.string().optional().describe("Return only findings with this tag"),
      limit: z.number().optional().describe("Max findings to return (default 200)"),
    },
  },
  async ({ namespace, tag, limit }) => {
    try {
      return textResult(await listFindings({ namespace, tag, limit }));
    } catch (error) {
      return errorResult(error);
    }
  }
);

// Tool: delete_finding
server.registerTool(
  "delete_finding",
  {
    description:
      "Remove a finding from the durable store by id. Use when the user retracts a " +
      "previously saved preference. Returns { removed: true|false }.",
    inputSchema: {
      id: z.string().describe("Finding id returned by note_finding"),
    },
  },
  async ({ id }) => {
    try {
      const removed = await deleteFinding(id);
      return textResult({ id, removed });
    } catch (error) {
      return errorResult(error);
    }
  }
);

// ---------------------------------------------------------------------------
// Prompts — multi-step guided workflows for any AI agent
// ---------------------------------------------------------------------------
server.registerPrompt(
  "analyze_aave_user",
  {
    description:
      "Full analysis of a wallet's AAVE position: supplied assets, borrowed assets, " +
      "estimated health factor, liquidation risk, and recent activity",
    argsSchema: {
      address: z.string().describe("Ethereum wallet address (0x...)"),
      chain: z
        .string()
        .default("ethereum")
        .describe("Chain to analyze — use list_aave_chains to see options"),
    },
  },
  ({ address, chain }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Analyze the AAVE position of wallet ${address} on ${chain}. Steps:
1. Call get_aave_user_position(chain="${chain}", userAddress="${address}") to get all deposits and borrows
2. Identify supplied assets: those with currentATokenBalance > 0 (divide by 10^decimals)
3. Identify borrowed assets: those with currentTotalDebt > 0 (divide by 10^decimals)
4. Read _humanReadable.supplyAPY / variableBorrowAPY (compounded). Raw liquidityRate is RAY APR, not the UI APY.
5. Call get_v3_position_risk(chain="${chain}", userAddress="${address}") for the live health factor,
   shock distance, and risk flags. Do this whenever ${chain} is ethereum, base, arbitrum, polygon,
   optimism, or avalanche. Subgraph priceInEth can lag AaveOracle by a wide margin, so do not quote
   liquidation distance from the subgraph alone. Use the tool's healthFactor, scenarios, and riskFlags.
6. Call get_recent_borrows(chain="${chain}", userAddress="${address}", first=5) for recent history
7. Report: total supplied, total borrowed, live health factor, collateral assets, liquidation risk level`,
        },
      },
    ],
  })
);

server.registerPrompt(
  "aave_chain_overview",
  {
    description:
      "Comprehensive overview of an AAVE deployment: top markets by TVL, " +
      "current supply/borrow rates, protocol activity, and recent liquidations",
    argsSchema: {
      chain: z
        .string()
        .default("ethereum")
        .describe("Chain to analyze (ethereum, base, arbitrum, polygon, etc.)"),
    },
  },
  ({ chain }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Give a comprehensive overview of AAVE on ${chain}. Steps:
1. Call list_aave_chains to confirm chain metadata and 30d query volume
2. Call get_aave_reserves(chain="${chain}") to get all active markets
3. Read _humanReadable.supplyAPY and variableBorrowAPY (compounded to match the Aave UI). Raw rates are RAY APR.
4. Identify: top 5 reserves by _humanReadable.totalLiquidity (on Avalanche V2 this is available liquidity + debt, because subgraph totalLiquidity and totalDeposits can be negative), highest supply APY assets, highest borrow APY assets
5. Call get_recent_borrows(chain="${chain}", first=10) for latest borrowing activity
6. Call get_aave_liquidations(chain="${chain}", first=5) to check recent liquidations
7. Summarize: protocol TVL, top markets, rate opportunities, and recent activity highlights`,
        },
      },
    ],
  })
);

server.registerPrompt(
  "compare_aave_rates",
  {
    description:
      "Compare live supply APY and borrow APY for one asset across every Aave V3 market via compare_aave_rates",
    argsSchema: {
      symbol: z
        .string()
        .describe("Token symbol to compare — e.g. USDC, WETH, WBTC, DAI, USDT"),
    },
  },
  ({ symbol }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Compare live Aave V3 ${symbol.toUpperCase()} rates across every mainnet market. Steps:
1. Call compare_aave_rates(symbols: ["${symbol.toUpperCase()}"], side: "borrow") for the cheapest borrow, and side: "supply" for the best supply APY.
2. Read market, chain, apy, availableLiquidityUsd, and borrowingState. Borrow results are cheapest first. Frozen, paused, and disabled borrows are listed after markets you can use.
3. If the user has a size in mind, pass amountUsd so a market that cannot fill it is dropped, and heed warnings when the size is more than 20% of available liquidity (the rate would jump). minLiquidityUsd is the same idea without naming a trade size.
4. Horizon is permissioned/institutional. EtherFi and Lido restrict collateral. Do not recommend them as Ethereum Core.
5. find_best_rates is the subgraph comparison and needs GRAPH_API_KEY. Use it only when you need that subgraph view. For history on the market you picked, call get_reserve_rate_history.
6. Highlight: cheapest market to borrow ${symbol}, best market to supply ${symbol}, liquidity, and any permission or collateral restriction.`,
        },
      },
    ],
  })
);

server.registerPrompt(
  "aave_liquidation_analysis",
  {
    description:
      "Monitor and analyze recent liquidations on an AAVE chain: patterns, top liquidators, at-risk assets",
    argsSchema: {
      chain: z
        .string()
        .default("ethereum")
        .describe("Chain to monitor"),
      count: z
        .string()
        .default("20")
        .describe("Number of recent liquidations to analyze"),
    },
  },
  ({ chain, count }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Analyze recent liquidations on AAVE ${chain}. Steps:
1. Call get_aave_liquidations(chain="${chain}", first=${count}) to get recent liquidation events
2. Tally: which collateral assets were most commonly seized, which debt assets were most repaid
3. Identify the top liquidators by frequency and total volume. On the 5 risk chains, also call get_top_liquidators.
4. Call get_aave_reserves(chain="${chain}") to check current LTV and liquidation thresholds for top collateral assets. On Ethereum, get_risk_parameter_changes shows recent LTV / threshold / cap changes.
5. Identify: which markets currently have high utilization (>80%) or low health buffers. On Ethereum, get_protocol_deficit shows outstanding bad debt.
6. Summarize: liquidation frequency, most at-risk asset pairs, top liquidators, and market risk indicators`,
        },
      },
    ],
  })
);

server.registerPrompt(
  "aave_governance_overview",
  {
    description:
      "Overview of AAVE governance: recent proposals, voting results, and active/pending decisions",
    argsSchema: {},
  },
  () => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Give me an overview of AAVE governance activity. Steps:
1. Call get_governance_proposals(first=10) to get the 10 most recent proposals
2. For each proposal, note: proposalId, title, creator, stateName (Governance V3: Null=0, Created=1, Active=2, Queued=3, Executed=4, Failed=5, Cancelled=6, Expired=7), for/against votes
3. Identify any currently Active (state=2) or Queued (state=3) proposals
4. For the most voted proposal, call get_proposal_votes(proposalId=X, first=10) to show top voters and their voting power
5. Summarize: recent governance decisions, current active votes, and overall governance participation`,
        },
      },
    ],
  })
);

// ===========================================================================
// Aave V4 Tools — powered by AaveKit GraphQL API (api.aave.com)
// No API key needed. V4 is not yet live — tools will return a helpful
// message until the API is reachable, then work automatically.
// When V4 subgraphs ship on The Graph, these can be migrated by adding
// entries to subgraphs.ts.
// ===========================================================================

const v4ChainDescribe =
  "Optional chain filter (1=Ethereum, 8453=Base, 43114=Avalanche). Omit to query Ethereum + Base + Avalanche. Unsupported ids such as 999 are rejected.";

function v4Read(data: unknown, chainId?: number) {
  return {
    source: "aave-v4-api",
    chainsCovered: chainId != null ? [chainId] : [...V4_DEFAULT_CHAIN_IDS],
    data,
  };
}

// Tool 16: get_v4_hubs
server.registerTool("get_v4_hubs", {
  description: "Get Aave V4 liquidity hubs (Ethereum Core, Plus, Prime, Global Dollar, Sentora; Base Coinbase Stocks; Avalanche Core) with TVL, utilization, and supply/borrow caps. Defaults to Ethereum + Base + Avalanche. No API key needed.",
  inputSchema: { chainId: z.number().optional().describe(v4ChainDescribe) },
}, async ({ chainId }) => { try { await assertSupportedV4ChainId(chainId); return textResult(v4Read(await getV4Hubs(chainId), chainId)); } catch (e) { return errorResult(e); } });

// Tool 17: get_v4_spokes
server.registerTool("get_v4_spokes", {
  description: "Get Aave V4 spokes. Ethereum has two spokes both named Bluechip; use the address to tell them apart (0x973a023A77420ba610f06b3858aD991Df6d85A08 on Core/Prime, 0xA37e7cdC557f3C7f745FB3F337b6439979662c46 on Sentora). Defaults to Ethereum + Base + Avalanche. No API key needed.",
  inputSchema: { chainId: z.number().optional().describe(v4ChainDescribe) },
}, async ({ chainId }) => { try { await assertSupportedV4ChainId(chainId); return textResult(v4Read(await getV4Spokes(chainId), chainId)); } catch (e) { return errorResult(e); } });

// Tool 18: get_v4_reserves
server.registerTool("get_v4_reserves", {
  description: "Get Aave V4 reserves with supply/borrow APYs, risk params (collateral factor, caps), and status. Defaults to Ethereum + Base + Avalanche, so Coinbase stock and Avalanche reserves are included unless chainId is set. Use get_aave_reserves for V2/V3. No API key needed. " +
    "SIZE: unfiltered this returns every reserve (~31k tokens). Pass `symbols` for a named asset, or `compact: true` for rates only.",
  inputSchema: {
    chainId: z.number().optional().describe(v4ChainDescribe),
    symbols: z.array(z.string()).optional().describe("Only return these asset symbols, e.g. [\"USDC\",\"WETH\"]. Case-insensitive."),
    limit: z.number().int().min(1).max(200).optional().describe("Max reserves to return. Default all."),
    compact: z.boolean().default(false).describe("Return only symbol, address, spoke and APYs. Cuts the payload ~10x."),
  },
}, async ({ chainId, symbols, limit, compact }) => { try {
    await assertSupportedV4ChainId(chainId);
    const shaped = shapeV4Reserves(await getV4Reserves(chainId), { symbols, limit, compact }) as { reserves?: unknown[] };
    if (symbols && symbols.length > 0 && (!shaped.reserves || shaped.reserves.length === 0)) {
      throw new Error(`Unknown V4 reserve symbol(s): ${symbols.join(", ")}.`);
    }
    return textResult(v4Read(shaped, chainId));
  } catch (e) { return errorResult(e); } });

// Tool 19: get_v4_chains
server.registerTool("get_v4_chains", {
  description: "List all chains supported by Aave V4 (mainnet and testnet). No API key needed.",
  inputSchema: {},
}, async () => { try { return textResult({ source: "aave-v4-api", data: await getV4Chains() }); } catch (e) { return errorResult(e); } });

// Tool 20: get_v4_exchange_rate
server.registerTool("get_v4_exchange_rate", {
  description: "Get exchange rate for any token via Aave V4's Chainlink oracle integration. Supports ERC-20 tokens, native tokens (ETH), and fiat currencies. Pass EITHER tokenAddress OR native:true. No API key needed.",
  inputSchema: {
    tokenAddress: z.string().optional().describe("ERC-20 token address (e.g. WETH: 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2). Required unless native:true."),
    chainId: z.number().default(1).describe("Chain ID for the token"),
    native: z.boolean().optional().describe("Set true to get native token (ETH) price instead of ERC-20"),
    to: z.string().default("USD").describe("Target currency: USD, EUR, or GBP"),
  },
}, async ({ tokenAddress, chainId, native, to }) => {
  try {
    // Neither field is schema-required because exactly one of the two is, and
    // the schema cannot express that. Without this check the erc20 branch sent
    // `address: undefined` and the caller got a raw GraphQL type error naming
    // an argument they never passed.
    if (!native && !tokenAddress) {
      throw new Error(
        "Pass either tokenAddress (an ERC-20 address) or native:true (for the chain's native token). " +
          "Example: { native: true, chainId: 1 } for ETH/USD."
      );
    }
    const from = native ? { type: "native" as const, chainId } : { type: "erc20" as const, chainId, address: tokenAddress! };
    return textResult({ source: "aave-v4-api", data: await getV4ExchangeRate(from, to) });
  } catch (e) { return errorResult(e); }
});

// Tool 21: get_v4_asset
server.registerTool("get_v4_asset", {
  description: "Get Aave V4 asset details: total supplied/borrowed across all hubs, average supply/borrow APY, and current price. No API key needed.",
  inputSchema: {
    tokenAddress: z.string().describe("ERC-20 token contract address"),
    chainId: z.number().default(1).describe("Chain ID"),
  },
}, async ({ tokenAddress, chainId }) => { try { return textResult({ source: "aave-v4-api", data: await getV4Asset(tokenAddress, chainId) }); } catch (e) { return errorResult(e); } });

// Tool 22: get_v4_asset_price_history
server.registerTool("get_v4_asset_price_history", {
  description: "Get historical price data for an Aave V4 asset. Powered by Chainlink oracles. No API key needed.",
  inputSchema: {
    tokenAddress: z.string().describe("ERC-20 token contract address"),
    chainId: z.number().default(1).describe("Chain ID"),
    window: z.enum(["LAST_DAY", "LAST_WEEK", "LAST_MONTH"]).default("LAST_WEEK").describe("Time window"),
  },
}, async ({ tokenAddress, chainId, window }) => { try { return textResult({ source: "aave-v4-api", data: await getV4AssetPriceHistory(tokenAddress, chainId, window) }); } catch (e) { return errorResult(e); } });

// Tool 23: get_v4_protocol_history
server.registerTool("get_v4_protocol_history", {
  description: "Get Aave V4 protocol-wide historical data: total deposits and borrows over time in USD. No API key needed.",
  inputSchema: {
    window: z.enum(["LAST_DAY", "LAST_WEEK", "LAST_MONTH"]).default("LAST_WEEK").describe("Time window"),
  },
}, async ({ window }) => { try { return textResult({ source: "aave-v4-api", data: await getV4ProtocolHistory(window) }); } catch (e) { return errorResult(e); } });

// Tool 24: get_v4_user_positions
server.registerTool("get_v4_user_positions", {
  description: "Get a user's Aave V4 positions across spokes — health factor, collateral, debt, borrowing power, net APY. Defaults to Ethereum + Base + Avalanche. chainsCovered lists the chains that were read. No API key needed.",
  inputSchema: {
    userAddress: z.string().describe("EVM wallet address (0x...)"),
    chainId: z.number().optional().describe(v4ChainDescribe),
  },
}, async ({ userAddress, chainId }) => { try { requireAddress(userAddress, "userAddress"); await assertSupportedV4ChainId(chainId); return textResult(v4Read(await getV4UserPositions(userAddress, chainId), chainId)); } catch (e) { return errorResult(e); } });

// Tool 25: get_v4_user_summary
server.registerTool("get_v4_user_summary", {
  description: "Get aggregated Aave V4 portfolio summary for a user: total positions, net balance, collateral, debt, net APY, lowest health factor. No API key needed.",
  inputSchema: { userAddress: z.string().describe("EVM wallet address (0x...)") },
}, async ({ userAddress }) => { try { requireAddress(userAddress, "userAddress"); return textResult({ source: "aave-v4-api", chainsCovered: "all", data: await getV4UserSummary(userAddress) }); } catch (e) { return errorResult(e); } });

// Tool 26: get_v4_user_supplies
server.registerTool("get_v4_user_supplies", {
  description: "Get a user's Aave V4 supply positions with principal, interest, and collateral status. Defaults to Ethereum + Base + Avalanche. No API key needed.",
  inputSchema: {
    userAddress: z.string().describe("EVM wallet address (0x...)"),
    chainId: z.number().optional().describe(v4ChainDescribe),
  },
}, async ({ userAddress, chainId }) => { try { requireAddress(userAddress, "userAddress"); await assertSupportedV4ChainId(chainId); return textResult(v4Read(await getV4UserSupplies(userAddress, chainId), chainId)); } catch (e) { return errorResult(e); } });

// Tool 27: get_v4_user_borrows
server.registerTool("get_v4_user_borrows", {
  description: "Get a user's Aave V4 borrow positions with principal, debt, interest. Defaults to Ethereum + Base + Avalanche. No API key needed.",
  inputSchema: {
    userAddress: z.string().describe("EVM wallet address (0x...)"),
    chainId: z.number().optional().describe(v4ChainDescribe),
  },
}, async ({ userAddress, chainId }) => { try { requireAddress(userAddress, "userAddress"); await assertSupportedV4ChainId(chainId); return textResult(v4Read(await getV4UserBorrows(userAddress, chainId), chainId)); } catch (e) { return errorResult(e); } });

// Tool 28: get_v4_user_balances
server.registerTool("get_v4_user_balances", {
  description: "Get a user's token balances in Aave V4 with highest supply APY and lowest borrow APY per token. Defaults to Ethereum + Base + Avalanche. No API key needed.",
  inputSchema: {
    userAddress: z.string().describe("EVM wallet address (0x...)"),
    chainId: z.number().optional().describe(v4ChainDescribe),
  },
}, async ({ userAddress, chainId }) => { try { requireAddress(userAddress, "userAddress"); await assertSupportedV4ChainId(chainId); return textResult(v4Read(await getV4UserBalances(userAddress, chainId), chainId)); } catch (e) { return errorResult(e); } });

// Tool 29: get_v4_user_activities
server.registerTool("get_v4_user_activities", {
  description: "Get a user's Aave V4 transaction history. Defaults to every ActivityType, including BORROW_SWAP, supply/withdraw swaps, repay-with-supply, leverage, liquidations, and collateral toggles. Pass `types` to narrow. Defaults to Ethereum + Base + Avalanche. No API key needed.",
  inputSchema: {
    userAddress: z.string().describe("EVM wallet address (0x...)"),
    chainId: z.number().optional().describe(v4ChainDescribe),
    types: z.array(z.enum(V4_ACTIVITY_TYPES)).optional().describe(
      "Activity types to include. Omit for all types (SUPPLY, BORROW, REPAY, WITHDRAW, LIQUIDATED, SET_AS_COLLATERAL, UPDATED_DYNAMIC_CONFIG, UPDATED_RISK_PREMIUM, TOKEN_TO_TOKEN_SWAP, SUPPLY_SWAP, BORROW_SWAP, REPAY_WITH_SUPPLY, WITHDRAW_SWAP, LEVERAGE)."
    ),
    pageSize: z.enum(["TEN", "FIFTY"]).optional().describe("Page size. Default TEN."),
  },
}, async ({ userAddress, chainId, types, pageSize }) => {
  try {
    requireAddress(userAddress, "userAddress");
    await assertSupportedV4ChainId(chainId);
    return textResult(v4Read(await getV4UserActivities(userAddress, chainId, types, pageSize ?? "TEN"), chainId));
  } catch (e) { return errorResult(e); }
});

// Tool 30: get_v4_claimable_rewards
server.registerTool("get_v4_claimable_rewards", {
  description: "Get a user's claimable Merkl rewards on Aave V4: token amounts, USD values, claim chain, and campaign window. Each reward is flagged expired when claimUntil is in the past. totalUsd counts only rewards that are still inside the claim window. Points programs are reserve APY/multiplier campaigns, not claimable balances on this query. No API key needed.",
  inputSchema: {
    userAddress: z.string().describe("EVM wallet address (0x...)"),
    chainId: z.number().default(1).describe("Chain ID"),
  },
}, async ({ userAddress, chainId }) => {
  try {
    requireAddress(userAddress, "userAddress");
    await assertSupportedV4ChainId(chainId);
    return textResult({
      source: "aave-v4-api",
      chainsCovered: [chainId],
      data: formatV4ClaimableRewards(await getV4ClaimableRewards(userAddress, chainId)),
    });
  } catch (e) { return errorResult(e); }
});

// Tool 31: get_v4_swap_quote
server.registerTool("get_v4_swap_quote", {
  description: "Get a read-only swap price quote from Aave V4 (powered by CoW Protocol with MEV protection). Returns sell/buy amounts, USD values, rate, fees, and slippage. Does not prepare, sign, or submit an order — quote ids and approvals are not requested. No API key needed.",
  inputSchema: {
    sellTokenAddress: z.string().describe("Token to sell (ERC-20 address)"),
    buyTokenAddress: z.string().describe("Token to buy (ERC-20 address)"),
    sellAmount: z.string().describe("Amount to sell (human-readable, e.g. '100.5')"),
    userAddress: z.string().describe("User's wallet address"),
    chainId: z.number().default(1).describe("Chain ID"),
  },
}, async ({ sellTokenAddress, buyTokenAddress, sellAmount, userAddress, chainId }) => {
  try {
    requireAddress(sellTokenAddress, "sellTokenAddress");
    requireAddress(buyTokenAddress, "buyTokenAddress");
    requireAddress(userAddress, "userAddress");
    await assertSupportedV4ChainId(chainId);
    const quote = formatV4SwapQuote(await getV4SwapQuote(
      { chainId, address: sellTokenAddress }, { chainId, address: buyTokenAddress }, sellAmount, userAddress
    ));
    return textResult({
      source: "aave-v4-api",
      quoteOnly: true,
      orderPreparation: "omitted",
      data: quote,
    });
  } catch (e) { return errorResult(e); }
});

const loanSwapChainDescribe =
  "Optional chain filter (1=Ethereum, 8453=Base, 43114=Avalanche). Omit for all three chains where Aave loan swaps are live.";

server.registerTool("get_v4_loan_swaps", {
  description:
    "Recent Aave V4 loan swaps (borrow swaps), launched 2026-11-12 on Ethereum, Base, and Avalanche via CoW Swap. " +
    "Reads ActivityType.BORROW_SWAP from the Aave V4 API and cross-checks Ethereum, Base, and Avalanche against same-transaction " +
    "REPAY+BORROW rows in the V4 subgraphs (CoW flash-loan router 0x9da8b48441583a2b93e2ef8213aad0ec0b392c69 and " +
    "settlement 0x9008D19f58AAbD9eD0D60971565AA8510560ab41). Returns from-asset, to-asset, amounts, user, tx, time, and chain. " +
    "Read-only. Subgraph cross-check needs GRAPH_API_KEY and is reported in crossCheck.errors when unavailable.",
  inputSchema: {
    chainId: z.number().optional().describe(loanSwapChainDescribe),
    user: z.string().optional().describe("Optional user address filter (0x...)"),
    limit: z.number().int().min(1).max(200).optional().describe("Max swaps to return (default 50)"),
    windowHours: z.number().positive().max(24 * 90).optional().describe("Only swaps newer than this many hours"),
  },
}, async ({ chainId, user, limit, windowHours }) => {
  try {
    const loaded = await loadLoanSwaps({ chainId, user, limit: limit ?? 50, windowHours, maxPages: 3 });
    return textResult({
      source: "aave-v4-api+v4-subgraph",
      chains: loaded.chains,
      count: loaded.swaps.length,
      apiCount: loaded.apiCount,
      swaps: loaded.swaps,
      crossCheck: loaded.crossCheck,
      note: "fromAsset is the debt rotated out of (API sell). toAsset is the debt rotated into (API buy).",
    });
  } catch (e) { return errorResult(e); }
});

server.registerTool("get_v4_loan_swap_stats", {
  description:
    "Aggregate Aave V4 loan-swap flow over a time window: swap count, unique users, USD volume of debt rotated out, " +
    "and the top from-asset → to-asset pairs. Same sources as get_v4_loan_swaps. Read-only.",
  inputSchema: {
    chainId: z.number().optional().describe(loanSwapChainDescribe),
    user: z.string().optional().describe("Optional user address filter"),
    windowHours: z.number().positive().max(24 * 90).optional().describe("Lookback window in hours. Default 168 (7 days)."),
  },
}, async ({ chainId, user, windowHours }) => {
  try {
    const hours = windowHours ?? 168;
    const loaded = await loadLoanSwaps({ chainId, user, windowHours: hours, limit: 500, maxPages: 5 });
    return textResult({
      source: "aave-v4-api+v4-subgraph",
      chains: loaded.chains,
      ...aggregateLoanSwaps(loaded.swaps, { windowHours: hours }),
      crossCheck: loaded.crossCheck,
    });
  } catch (e) { return errorResult(e); }
});

server.registerTool("get_v4_borrow_swap_quote", {
  description:
    "Read-only Aave V4 loan-swap quote (borrowSwapQuote). Returns sell/buy amounts, slippage, and fee amounts. " +
    "Does not prepare, sign, or submit an order — quote ids and approvals are not requested. " +
    "debtPositionId is a UserBorrowItem id from get_v4_user_borrows. buyReserveId is the reserve to rotate into.",
  inputSchema: {
    debtPositionId: z.string().describe("UserBorrowItem id of the debt being swapped"),
    buyReserveId: z.string().describe("Reserve id of the asset to borrow instead"),
    amount: z.string().describe("Debt amount to swap, decimal string (e.g. \"100\")"),
    userAddress: z.string().describe("Wallet that owns the debt (0x...)"),
    selectedSlippage: z.string().optional().describe("Slippage as a decimal fraction string, e.g. \"0.01\" for 1%"),
    accuracy: z.enum(["FAST", "ACCURATE"]).optional().describe("Quote accuracy. Default FAST."),
  },
}, async ({ debtPositionId, buyReserveId, amount, userAddress, selectedSlippage, accuracy }) => {
  try {
    const quote = await getV4BorrowSwapQuote({
      debtPosition: debtPositionId,
      buyReserve: buyReserveId,
      amount,
      user: userAddress,
      selectedSlippage,
      accuracy,
    });
    return textResult({
      source: "aave-v4-api",
      quoteOnly: true,
      orderPreparation: "omitted",
      data: quote,
    });
  } catch (e) { return errorResult(e); }
});

// ---------------------------------------------------------------------------
// Prompt: cross_chain_risk_monitor
// ---------------------------------------------------------------------------
server.registerPrompt(
  "cross_chain_risk_monitor",
  {
    description:
      "Monitor Aave liquidation risk across all 5 chains — identify the riskiest " +
      "positions, recent risk alerts, and protocol health per network",
    argsSchema: {
      userAddress: z.string().optional().describe("Optional: focus on a specific wallet's risk across chains"),
    },
  },
  ({ userAddress }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Perform a cross-chain Aave liquidation risk analysis.

STEP 0 — Re-orient (run every time, including mid-conversation):
   Call get_session_state to recover any standing user preferences from prior
   turns — watchlists, thresholds, "ignore X" rules. These survive compaction;
   conversation memory does not. Treat returned findings as binding instructions.

STEP 1 — Subgraph sweep (fast, may lag chainhead by minutes):
   Call get_cross_chain_risk_summary. Every per-chain entry now carries an
   as_of.block + as_of.timestamp + hasIndexingErrors flag — note these. If any
   chain is more than ~10 minutes behind wall-clock, flag it as STALE and treat
   its risk counts as a lower bound, not the truth.

STEP 2 — Pick the chain with the most critical/danger positions.

STEP 3 — Drill in (still subgraph):
   - get_at_risk_positions(chain=<that chain>, riskLevel="critical")
   - get_risk_alerts(chain=<that chain>) for recent HF transitions

STEP 4 — LIVE confirmation (REQUIRED before reporting any position as critical):
   For every position you're about to call "critical" or "liquidatable":
   - Call get_live_user_account_data(chain, userAddress) — this is the
     current-block health factor straight from Pool.getUserAccountData.
   - When you need shock distance or per-asset liquidation prices, call
     get_v3_position_risk for that wallet. simulate_health_factor uses subgraph
     prices, which can be far from AaveOracle.
   - If the live HF disagrees materially with the subgraph HF (e.g. subgraph
     says 0.97 but live says 1.4), TRUST THE LIVE READ and downgrade the
     finding. Note the discrepancy explicitly.
   - If a position the subgraph flagged is now liquidated (live HF returns
     no debt), say so — don't report it as "currently critical".
${userAddress ? `
STEP 5 — Targeted wallet (${userAddress}):
   For each RPC-supported chain (ethereum, base, arbitrum, polygon, optimism, avalanche):
   - get_v3_position_risk(chain, "${userAddress}") for live HF, shocks, and risk flags
   - get_live_user_account_data(chain, "${userAddress}") if you only need the headline HF
   - On chains where they have positions, get_user_risk_profile + get_health_factor_history for trend
   - Assess: live HF, trend direction, headroom to liquidation threshold.` : ""}

STEP 6 — Persist what matters:
   If the user states a preference, watchlist, or threshold during this
   conversation ("only alert me above $10k", "ignore wallet 0xabc"), call
   note_finding to save it so future invocations of this prompt pick it up
   in STEP 0.

OUTPUT — Summarize:
   - Live-confirmed critical positions per chain (NOT raw subgraph counts)
   - Subgraph staleness flags
   - Recent risk transitions
   - ${userAddress ? "Wallet's live HF + trend on each chain it has positions" : "Monitoring priorities"}
   - Any findings you saved this turn`,
        },
      },
    ],
  })
);

// ---------------------------------------------------------------------------
// Prompt: aave_full_stack_analysis (combines V2/V3 subgraphs + V4 API)
// ---------------------------------------------------------------------------
server.registerPrompt(
  "aave_full_stack_analysis",
  {
    description:
      "Full-stack Aave analysis combining V2/V3 subgraph data with V4 API data — compare rates, positions, and liquidity across all versions",
    argsSchema: {
      userAddress: z.string().optional().describe("Optional user address to analyze positions across V2/V3/V4"),
    },
  },
  ({ userAddress }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Do a full-stack Aave analysis across V2, V3, and V4. Follow these steps:
1. Call get_v4_hubs to see V4's cross-chain liquidity hubs
2. Call get_v4_reserves to get V4 supply/borrow rates and utilization
3. Call get_aave_reserves(chain="ethereum") to get V3 Ethereum rates for comparison
4. Compare V3 vs V4: which version has better supply APY for major assets (USDC, ETH, WBTC)?
5. Call get_v4_spokes to understand V4's cross-chain deployment topology
${userAddress ? `6. Call get_v4_user_positions(userAddress="${userAddress}") for their V4 positions
7. Call get_aave_user_position(chain="ethereum", userAddress="${userAddress}") for their V3 positions
8. Compare: which version has better rates for this user's specific assets?` : ""}
Summarize: V4 hub/spoke architecture overview, rate comparison V3 vs V4, liquidity distribution, ${userAddress ? "and user position analysis across versions" : "and migration opportunities"}`,
        },
      },
    ],
  })
);

// ---------------------------------------------------------------------------
// Tool — get_v4_hub_flows (Aave V4 Omnigraph subgraph + AaveKit JOIN)
// ---------------------------------------------------------------------------
server.registerTool(
  "get_v4_hub_flows",
  {
    description:
      "Use this for Aave V4 Hub<->Spoke liquidity routing events that AaveKit's " +
      "GraphQL API does NOT expose: Add, Remove, Draw, Restore, RefreshPremium, " +
      "ReportDeficit, TransferShares. Returns event-level flow data enriched with " +
      "human spoke names (Main, Bluechip, Kelp, Lido, Ethena Correlated, Ethena " +
      "Ecosystem, EtherFi, Forex, Gold, Lombard) and asset symbols. " +
      "Use when the user asks 'where is liquidity moving in V4', 'which spoke is " +
      "draining the Hub', 'show me recent borrows on Main', or wants the routing " +
      "primitive that V4's official API hides. Backed by aave-v4-omnigraph subgraph.",
    inputSchema: {
      network: z
        .enum(["ethereum", "avalanche"])
        .optional()
        .describe("V4 subgraph network. Default ethereum. avalanche queries the Avalanche V4 subgraph."),
      hubName: z
        .string()
        .optional()
        .describe("Filter to one Hub by name or address. Ethereum: Core, Plus, Prime, Global Dollar, Sentora. Avalanche: Core."),
      spokeName: z
        .string()
        .optional()
        .describe(
          "Filter to one spoke by human name or address. Case-insensitive. " +
            "Ethereum has two spokes named Bluechip: pass the address, or 'Bluechip Sentora' for the Sentora spoke. " +
            "An unknown or ambiguous name is an error and never returns unfiltered flows."
        ),
      flowTypes: z
        .array(
          z.enum([
            "ADD",
            "REMOVE",
            "DRAW",
            "RESTORE",
            "REFRESH_PREMIUM",
            "REPORT_DEFICIT",
            "TRANSFER_SHARES",
          ])
        )
        .optional()
        .describe(
          "Filter to specific event types. DRAW = spoke borrows liquidity " +
            "from hub; ADD = spoke supplies liquidity to hub; RESTORE = spoke " +
            "returns drawn liquidity; REPORT_DEFICIT = bad debt reported."
        ),
      limit: z
        .number()
        .min(1)
        .max(200)
        .default(25)
        .describe("Max flows to return (1-200, default 25)."),
      sinceMinutes: z
        .number()
        .min(0)
        .optional()
        .describe(
          "Only return flows from the last N minutes. Omit for any-time."
        ),
    },
  },
  async ({ network, hubName, spokeName, flowTypes, limit, sinceMinutes }) => {
    try {
      const result = await getV4HubFlows({
        network,
        hubName,
        spokeName,
        flowTypes: flowTypes as FlowType[] | undefined,
        limit,
        sinceMinutes,
      });
      return textResult({
        ...result,
        notes: [
          "Spoke filters resolve by unique name, alias, or address. Two Ethereum spokes are named Bluechip; output includes address and displayName.",
          "spoke.marketSpoke=false means the hub counterparty is a fee receiver or tokenization vault, not a user-market spoke.",
          "Amounts are raw on-chain values; *Human fields are decoded by token decimals.",
          "Cross-reference current spoke utilization/APY with get_v4_reserves.",
        ],
      });
    } catch (err) {
      return errorResult(
        `Failed to fetch V4 Hub flows: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
);

// ---------------------------------------------------------------------------
// Tools — V4 Omnigraph extras (gaps AaveKit REST doesn't expose)
// Subgraph deployment: QmcKrCRSPrMABEfQjyPF6DqhbY7zzcEj6h5QxQmKLcHFSs
//
// Curl-test recipe (substitute GRAPH_API_KEY):
//   curl -sX POST \
//     -H "Authorization: Bearer $GRAPH_API_KEY" "https://gateway.thegraph.com/api/deployments/id/QmcKrCRSPrMABEfQjyPF6DqhbY7zzcEj6h5QxQmKLcHFSs" \
//     -H 'content-type: application/json' \
//     -d '{"query":"{ _meta { block { number } } liquidationCalls(first: 1) { txHash user { id } } }"}'
// ---------------------------------------------------------------------------

server.registerTool(
  "get_v4_user_risk_trajectory",
  {
    description:
      "Aave V4 per-user risk-premium history. Returns the user's risk-premium snapshots over time " +
      "(one per RefreshPremium event), plus the latest premium and the spoke it was set on. " +
      "Use for: agent-side modeling of a borrower's risk drift, identifying users approaching liquidation, " +
      "or auditing premium accrual against AaveKit's aggregate risk view. Data AaveKit's REST API doesn't expose.",
    inputSchema: {
      userAddress: z.string().describe("EVM address of the user (e.g. 0x42c056dd...)"),
      limit: z.number().int().positive().max(500).optional().describe("Snapshot count cap (default 50, max 500)"),
      network: z.enum(["ethereum", "avalanche"]).optional().describe("Default ethereum. Pass avalanche for the Avalanche V4 subgraph."),
    },
  },
  async ({ userAddress, limit, network }) => {
    try {
      const result = await getV4UserRiskTrajectory({ userAddress, limit, network });
      return textResult({
        source: "aave-v4-omnigraph",
        ...result,
        notes: [
          "riskPremium is in basis points (BPS): 10000 = 100%. riskPremiumPct is riskPremium / 100. It is not a ray value.",
          "Empty history likely means the user hasn't triggered a RefreshPremium event yet.",
        ],
      });
    } catch (err) {
      return errorResult(
        `Failed to fetch V4 user risk trajectory: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
);

server.registerTool(
  "get_v4_liquidation_postmortem",
  {
    description:
      "Aave V4 liquidation event details with full premium-delta context. Look up by tx hash or by user " +
      "address. Returns the spoke, collateral/debt reserves, exact amounts, the liquidator, and the " +
      "premium-share/offset-ray deltas that V4 records for each liquidation. Use for: forensic analysis " +
      "of a specific liquidation, building a user's liquidation history, or auditing liquidator behavior. " +
      "Data AaveKit's REST API doesn't expose.",
    inputSchema: {
      txHash: z.string().optional().describe("Transaction hash that contained the LiquidationCall (recommended for single-event lookup)"),
      userAddress: z.string().optional().describe("User address — returns all liquidations of this user, latest first"),
      limit: z.number().int().positive().max(200).optional().describe("Max liquidations to return (default 25, max 200)"),
      network: z.enum(["ethereum", "avalanche"]).optional().describe("Default ethereum. Pass avalanche for the Avalanche V4 subgraph."),
    },
  },
  async ({ txHash, userAddress, limit, network }) => {
    try {
      const result = await getV4LiquidationPostmortem({ txHash, userAddress, limit, network });
      return textResult({
        source: "aave-v4-omnigraph",
        ...result,
        notes: [
          "Reserve IDs are composed of spokeAddress + reserveId-bytes (the trailing 1-2 bytes encode the reserve slot).",
          "premiumSharesDelta / premiumOffsetRayDelta capture V4's risk-premium adjustment during the liquidation.",
          "Pair with get_v4_user_risk_trajectory(user) for the full pre/post-liquidation premium picture.",
        ],
      });
    } catch (err) {
      return errorResult(
        `Failed to fetch V4 liquidation postmortem: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
);

server.registerTool(
  "get_v4_treasury_flows",
  {
    description:
      "Aave V4 treasury / fee-share / deficit accounting. Returns a merged stream of FeeMint, Sweep, Reclaim, " +
      "and DeficitEliminated events ordered by block desc. Optionally filter by hub (Core, Plus, Prime, Global Dollar, Sentora) and time " +
      "window. Use for: treasury reporting, fee-receiver attribution, identifying deficit events, monitoring " +
      "reinvestment-controller activity. Data AaveKit's REST API doesn't expose.",
    inputSchema: {
      hubName: z.string().optional().describe("Filter to a single hub by name or address. Ethereum: Core, Plus, Prime, Global Dollar, Sentora."),
      sinceMinutes: z.number().int().positive().optional().describe("Look back N minutes from now (default: unbounded)"),
      limit: z.number().int().positive().max(200).optional().describe("Max merged rows to return (default 25, max 200)"),
      network: z.enum(["ethereum", "avalanche"]).optional().describe("Default ethereum. Pass avalanche for the Avalanche V4 subgraph."),
    },
  },
  async ({ hubName, sinceMinutes, limit, network }) => {
    try {
      const result = await getV4TreasuryFlows({ hubName, sinceMinutes, limit, network });
      return textResult({
        source: "aave-v4-omnigraph",
        ...result,
        notes: [
          "Empty result is normal for new V4 deployments — these events haven't fired yet.",
          "FeeMint = fee accrual to feeReceiver. Sweep/Reclaim = reinvestment controller moves. DeficitEliminated = cross-spoke deficit cover.",
          "Amounts are raw on-chain values in the asset's native decimals.",
        ],
      });
    } catch (err) {
      return errorResult(
        `Failed to fetch V4 treasury flows: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
);

server.registerTool(
  "get_v4_spoke_config_history",
  {
    description:
      "Aave V4 spoke liquidation-config history. Returns the current targetHealthFactor / " +
      "healthFactorForMaxBonus / liquidationBonusFactor for a spoke and its full snapshot history " +
      "(one row per governance update). Use for: auditing parameter drift, modeling how config changes " +
      "affected liquidation behavior, governance-trail reporting. Data AaveKit's REST API doesn't expose.",
    inputSchema: {
      spokeAddress: z.string().describe("Spoke contract address, or a known spoke name such as Main or Bluechip Sentora."),
      limit: z.number().int().positive().max(500).optional().describe("Max history snapshots (default 50, max 500)"),
      network: z.enum(["ethereum", "avalanche"]).optional().describe("Default ethereum. Pass avalanche for the Avalanche V4 subgraph."),
    },
  },
  async ({ spokeAddress, limit, network }) => {
    try {
      const result = await getV4SpokeConfigHistory({ spokeAddress, limit, network });
      return textResult({
        source: "aave-v4-omnigraph",
        ...result,
        notes: [
          "Health factor values are 1e18-scaled (e.g. 1307500000000000000 = 1.3075).",
          "liquidationBonusFactor is in basis points (10000 = 100%).",
          "history[] is sorted block desc; current is the latest snapshot.",
        ],
      });
    } catch (err) {
      return errorResult(
        `Failed to fetch V4 spoke config history: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }
);


// ---------------------------------------------------------------------------
// Tools — Aave V4 subgraph, network-aware (Base default; Coinbase stocks hub)
// Base subgraph: 9x1tg7KX3RXspnK7R1mahAZsM5gTmFhLrmJSbkoBsDdq
// ---------------------------------------------------------------------------
const v4Net = z.enum(["base", "ethereum", "avalanche"]).optional()
  .describe("V4 deployment: 'base' (default, Coinbase tokenized-stocks hub), 'ethereum' (Core/Plus/Prime/Global Dollar/Sentora), or 'avalanche' (Core)");

function v4Tool(name: string, description: string, inputSchema: Record<string, z.ZodTypeAny>,
  fn: (args: any) => Promise<unknown>) {
  server.registerTool(name, { description, inputSchema: { network: v4Net, ...inputSchema } }, async (args: any) => {
    try {
      return textResult(await fn({ ...args, network: args.network ?? "base" }));
    } catch (err) {
      return errorResult(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

v4Tool("get_v4_recent_liquidations",
  "Aave V4 liquidations from the subgraph (Base by default): liquidator, borrower, spoke, collateral/debt " +
  "reserves, debt restored, collateral seized, shares moved and premium deltas, newest first, plus a per-liquidator " +
  "count. Filter by liquidator or user. Not exposed by the official Aave V4 API.",
  {
    liquidator: z.string().optional().describe("Only liquidations by this liquidator address"),
    user: z.string().optional().describe("Only liquidations of this borrower address"),
    sinceHours: z.number().positive().optional().describe("Look back N hours (default: all time)"),
    limit: z.number().int().positive().max(200).optional().describe("Max rows (default 25)"),
  }, getRecentLiquidations);

v4Tool("get_v4_hub_assets",
  "Aave V4 hub assets with borrow rate (drawnRate as %), liquidity fee %, accrued protocol fees (human units), " +
  "fee receiver, IR strategy and reinvestment controller. Base by default.",
  { hub: z.string().optional().describe("Hub address or known hub name (omit for all hubs)") }, getHubAssets);

v4Tool("get_v4_config_changes",
  "Aave V4 config-change history: hub<->spoke caps/risk-premium threshold/active/halted snapshots, reserve " +
  "config snapshots (collateralRisk, paused, frozen, borrowable), spoke liquidation config snapshots " +
  "(targetHealthFactor 1e18, bonus factor bps) and the position-manager whitelist. Base by default.",
  {
    spoke: z.string().optional().describe("Spoke address or known spoke name"),
    limit: z.number().int().positive().max(200).optional().describe("Max rows per section (default 25)"),
  }, getConfigChanges);

v4Tool("get_v4_hub_daily_flows",
  "Aave V4 daily hub<->spoke flow totals per hub asset (supplied, withdrawn, borrowed, repaid, deficit, flow count), " +
  "optionally with the raw recent flow events. Base by default.",
  {
    underlying: z.string().optional().describe("Underlying token address filter"),
    days: z.number().int().positive().max(365).optional().describe("Days back (default 30)"),
    includeRaw: z.boolean().optional().describe("Also return recent raw HubSpokeFlow events"),
    limit: z.number().int().positive().max(200).optional().describe("Max raw flows (default 20)"),
  }, getHubDailyFlows);

v4Tool("get_v4_user_activity",
  "Aave V4 per-user view from the subgraph: latest risk premium (BPS), risk-premium history, liquidations " +
  "suffered, and spoke activity (supply/withdraw/borrow/repay/collateral toggles). Base by default.",
  {
    user: z.string().describe("User address"),
    limit: z.number().int().positive().max(200).optional().describe("Max rows per section (default 25)"),
  }, getUserActivity);

v4Tool("get_v4_treasury_events",
  "Aave V4 treasury events merged newest-first: FeeMint, Sweep, Reclaim, DeficitEliminated and spoke ReportDeficit, " +
  "with per-type counts. Base by default.",
  {
    sinceHours: z.number().positive().optional().describe("Look back N hours (default: all time)"),
    limit: z.number().int().positive().max(200).optional().describe("Max merged rows (default 25)"),
  }, getTreasuryEvents);

server.registerTool("simulate_stock_gap_shock", {
  description:
    "Simulate a Monday-open price gap on Aave V4 Base Coinbase tokenized-stock collateral " +
    `(${STOCKS.join(", ")}). ` +
    "Health factor is Σ(collateralUsd × (1+gap) × collateralFactor) / debtUsd. V4 risk premium is not applied. " +
    "Positions are the largest reserve holders from the Aave V4 API; the Base subgraph supplies the block clock. " +
    "Returns accounts that would be liquidatable (HF<1), debt at risk, the oracle freeze clock, and subgraph freshness. " +
    "Requires GRAPH_API_KEY. Independent model — not affiliated with Aave; not financial advice.",
  inputSchema: {
    gapPct: z.number().min(-50).max(20).default(-10)
      .describe("Uniform gap percent, e.g. -10 = −10% Monday open. Default −10."),
    overrides: z.record(z.number()).optional()
      .describe("Per-symbol gap percent overrides, e.g. {\"TSLAc\": -15}"),
    minDebtUsd: z.number().optional().default(0),
    limit: z.number().int().min(1).max(200).optional().default(50),
  },
}, async ({ gapPct, overrides, minDebtUsd, limit }) => {
  try {
    const snap = await fetchBaseStocksSnapshot();
    const minDebt = minDebtUsd ?? 0;
    const accounts = snap.accounts.filter((account) => account.debt >= minDebt);
    const gaps = gapsFromPct(gapPct, overrides);
    const shock = simulateGapShock(accounts, snap.params, gaps, limit ?? 50);
    return textResult({
      gapPct,
      gaps,
      market: marketState(new Date()),
      _freshness: snap._freshness,
      sources: snap.sources,
      coverage: snap.coverage,
      truncated: snap.truncated,
      reserves: snap.reserves.map((reserve) => ({
        symbol: reserve.symbol,
        collateralFactor: reserve.collateralFactor,
        maxLiquidationBonus: reserve.maxLiquidationBonus,
        suppliedUsd: reserve.suppliedUsd,
        borrowedUsd: reserve.borrowedUsd,
      })),
      scannedAccounts: shock.accounts,
      liquidatableCount: shock.liquidatableCount,
      debtAtRisk: shock.debtAtRisk,
      liquidatable: shock.liquidatable,
      disclaimer: "Simplified HF model for research. Not an Aave liquidation quote and not financial advice.",
    });
  } catch (err) {
    return errorResult(err);
  }
});

server.registerTool("get_oracle_status", {
  description:
    "Check Base Chainlink 24/5 US equity feeds used by Aave V4 Coinbase Stocks (TSLAc, NVDAc, AAPLc). " +
    "Reports the latest round timestamp, whether oracles should be frozen (Friday 20:00–Sunday 20:00 ET), " +
    "and flags anomaly=weekend_update if a feed updated during that freeze (possible move to 24/7). " +
    "US market holidays are not on this clock. Uses Base RPC (set BASE_RPC_URL; public fallbacks are tried).",
  inputSchema: {
    asOf: z.string().datetime({ offset: true }).optional()
      .describe("ISO time to evaluate the freeze window; default now"),
  },
}, async ({ asOf }) => {
  try {
    return textResult(await getOracleStatus(asOf ? new Date(asOf) : undefined));
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    error.message = error.message + rpcHint("base");
    return errorResult(error);
  }
});

server.registerTool(
  "where_is_cheaper",
  {
    description:
      "Cross-protocol borrow and supply comparison for an Aave position, in the style of a DeFi Saver 'where is it cheaper' check. " +
      "Pass an Ethereum wallet (read from the Aave V3 subgraph when GRAPH_API_KEY is set, otherwise the public Aave V3 API) " +
      "or pass collateral and debt symbols with amounts. " +
      "Collateral and debt USD values are repriced from the live Aave V3 oracle so a stale subgraph price cannot understate LTV. " +
      "Compares Aave V3 Ethereum markets (Core, Lido, EtherFi, Horizon), SparkLend, Compound v3, Morpho Blue, " +
      "Fluid vaults, and reports Liquity V2, Maker vaults, Sky Savings Rate, and Aave V4 with explicit gaps. " +
      "A suggestion is returned only when another protocol's borrow APY is at least minAprDeltaPct (default 0.25 percentage points) cheaper, " +
      "the destination accepts the collateral, max LTV covers the debt, liquidity covers the size, and the health factor would be at least minHealthFactor (default 1.2). " +
      "Different debt assets (BOLD, DAI) are listed separately and are not treated as a USDC saving. " +
      "Missing rates stay missing. Ethereum mainnet only; other chain names return a coverage gap. " +
      "This does not build, sign, or submit a transaction. A DeFi Saver recipe is not encoded.",
    inputSchema: {
      chain: z
        .enum(WHERE_CHEAPER_CHAIN_NAMES)
        .default("ethereum")
        .describe("Network. Only ethereum is queried. base, arbitrum, optimism, and polygon return a coverage gap."),
      userAddress: z
        .string()
        .optional()
        .describe("Wallet with an Aave V3 Ethereum Core position (0x...). Omit when passing collateral and debt yourself."),
      collateral: z
        .array(z.object({
          symbol: z.string().describe("Collateral symbol, e.g. WETH or cbBTC"),
          amount: z.number().positive().describe("Amount in whole tokens"),
          amountUsd: z.number().positive().optional().describe("USD value. Priced from the Aave oracle when omitted."),
        }))
        .optional()
        .describe("Collateral legs, used only when userAddress is omitted."),
      debt: z
        .array(z.object({
          symbol: z.string().describe("Debt symbol, e.g. USDC"),
          amount: z.number().positive().describe("Amount in whole tokens"),
          amountUsd: z.number().positive().optional().describe("USD value. Priced from the Aave oracle when omitted."),
        }))
        .optional()
        .describe("Debt legs, used only when userAddress is omitted."),
      minAprDeltaPct: z
        .number()
        .min(0)
        .max(100)
        .default(0.25)
        .describe("Minimum borrow-APY gap, in percentage points, before a move is called cheaper. Default 0.25."),
      minHealthFactor: z
        .number()
        .min(1)
        .max(10)
        .default(1.2)
        .describe("Destination health factor below this is reported but not recommended. Default 1.2."),
    },
  },
  async (args) => {
    try {
      return textResult(await whereIsCheaper(args));
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerTool(
  "draft_defisaver_recipe",
  {
    description:
      "Draft an unsigned DeFi Saver recipe that moves an Ethereum Aave V3 or Spark position to Spark, Aave V3, Compound v3, Morpho Blue, or a Fluid Vault T1. " +
      "Uses @defisaver/sdk and checks every action id against defisaver/defisaver-v3-contracts mainnet addresses (commit pinned in the server). " +
      "The recipe is a Balancer flash loan, payback, withdraw, supply or open, collateral switch when the destination is Aave or Spark, and a borrow sized to repay the flash loan. " +
      "Returns RecipeExecutor calldata for a Safe, or DSProxy.execute calldata. " +
      "UNSIGNED. This tool does not simulate, sign, submit, hold keys, or move funds. " +
      "Liquity V2, Maker, Sky, and Aave V4 are listed as contract coverage and are not encoded. " +
      "Run where_is_cheaper first. This draft does not check health factor.",
    inputSchema: {
      smartWallet: z.string().describe("The user's own DSProxy or Safe address. Calldata is for this wallet to execute."),
      walletKind: z.enum(["safe", "dsproxy"]).default("safe").describe("safe sends calldata to RecipeExecutor. dsproxy wraps it in execute()."),
      source: z.enum(["aave-v3", "aave-v3-lido", "aave-v3-etherfi", "spark"]).describe("Market to repay and withdraw."),
      destination: z.enum([
        "aave-v3", "aave-v3-lido", "aave-v3-etherfi", "spark",
        "compound-v3", "morpho-blue", "fluid-t1",
        "liquity-v2", "maker", "sky", "aave-v4",
      ]).describe("Market to open. liquity-v2, maker, sky, and aave-v4 return a coverage reason and no calldata."),
      collateral: z.array(z.object({
        symbol: z.string(),
        amount: z.string().describe("Whole-token amount, for the record. The withdraw uses the full balance."),
        assetId: z.number().int().min(0).max(65535).optional().describe("Aave/Spark reserve id. Read from the pool when omitted."),
      })).min(1).max(8),
      debt: z.object({
        symbol: z.string(),
        amount: z.string().describe("Whole-token debt. The flash loan is this amount plus debtBufferBps."),
        assetId: z.number().int().min(0).max(65535).optional(),
      }),
      debtBufferBps: z.number().int().min(0).max(100).default(10)
        .describe("Extra flash-loan size in basis points. Default 10. The new debt is larger by this buffer."),
      morphoMarket: z.object({
        loanToken: z.string(),
        collateralToken: z.string(),
        oracle: z.string(),
        irm: z.string(),
        lltv: z.string().describe("LLTV wad, 1e18 = 100%."),
      }).optional().describe("Required for morpho-blue. Do not invent these; copy them from a Morpho market read."),
      fluidVault: z.string().optional().describe("Fluid Vault T1 address. Required for fluid-t1."),
    },
  },
  async (args) => {
    try {
      return textResult(await draftDefiSaverRecipe(args));
    } catch (error) {
      return errorResult(error);
    }
  }
);

server.registerPrompt(
  "where_is_cheaper",
  {
    description:
      "Compare an Aave Ethereum position with Spark, Compound v3, Morpho, Fluid, Liquity, Maker, and Sky, and say if a move is actually cheaper",
    argsSchema: {
      userAddress: z.string().describe("Wallet address (0x...)"),
    },
  },
  ({ userAddress }) => ({
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text: `Where is this Aave position cheaper? Wallet: ${userAddress}.
1. Call where_is_cheaper with userAddress "${userAddress}" and chain "ethereum".
2. Read suggestion first. Quote its text only when recommendMove is true. Otherwise say no move is recommended and why.
3. Use suggestions for cheaper borrows that fail the health-factor buffer or lose collateral yield. Use blocked for markets that do not accept the collateral, cannot cover the debt at max LTV, or lack liquidity.
4. otherDebtAsset is a different token (BOLD on Liquity V2, DAI on Maker). Do not call that a saving on the current debt asset.
5. referenceRates are supply products (Morpho vaults, Fluid lending, Sky Savings Rate). Do not move collateral that is backing a borrow into a vault.
6. If a source status is unavailable, or a gap says a risk parameter was missing, say so. Do not fill in a rate.
7. A move is encoded only by draft_defisaver_recipe, and only after the user asks. That calldata is unsigned. Do not sign or send it.`
        },
      },
    ],
  })
);

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------
async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("Graph AAVE MCP server running on stdio");
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
