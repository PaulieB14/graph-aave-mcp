/**
 * Risk Intelligence v5.1.0 helpers — liquidator leaderboards and per-account
 * risk history. Queries the same 5 permanent risk-* subgraph IDs as
 * liquidationRisk.ts, via `/subgraphs/id/`.
 */

import { querySubgraphId } from "./graphClient.js";
import { humanAmount } from "./format.js";
import { optionalAddress, requireAddress } from "./inputCheck.js";
import { LIQUIDATION_RISK_CHAINS } from "./liquidationRisk.js";

const META = "_meta { block { number timestamp } hasIndexingErrors }";

export const DEFAULT_LIQUIDATOR_LIMIT = 15;
export const MAX_LIQUIDATOR_LIMIT = 50;
export const DEFAULT_ASSETS_LIMIT = 5;
export const MAX_ASSETS_LIMIT = 50;
export const DEFAULT_OBSERVATIONS_LIMIT = 10;
export const MAX_OBSERVATIONS_LIMIT = 50;
/** When no liquidator is named, attach asset legs for this many top rows. */
export const TOP_LIQUIDATOR_ASSET_ROWS = 5;
/** Aave V3 healthFactorWad for accounts with no debt (uint256.max). */
export const INFINITE_HEALTH_FACTOR_WAD =
  "115792089237316195423570985008687907853269984665640564039457584007913129639935";
const MKR_ETHEREUM = "0x9f8f72aa9304c8b593d555f12ef6589cc3a579a2";
const KNOWN_TOKEN_FALLBACKS: Record<string, { symbol: string; decimals: number }> = {
  [MKR_ETHEREUM]: { symbol: "MKR", decimals: 18 },
};

type Meta = {
  _meta?: {
    block?: { number?: number; timestamp?: number };
    hasIndexingErrors?: boolean;
  };
};

export interface ReserveAssetMeta {
  id: string;
  reserve: string;
  symbol: string | null;
  decimals: number | null;
  metadataAvailable: boolean;
}

export interface LiquidatorAssetRow {
  id?: string;
  liquidator: string;
  asset: string;
  symbol: string | null;
  decimals: number | null;
  debtLegCount: string;
  collateralLegCount: string;
  debtRepaidRaw: string;
  collateralSeizedRaw: string;
  debtRepaid: string | null;
  collateralSeized: string | null;
}

function riskSubgraphId(chain: string): string {
  const cfg = LIQUIDATION_RISK_CHAINS[chain];
  if (!cfg) throw new Error(`Unknown liquidation risk chain: ${chain}`);
  return cfg.subgraphId;
}

function queryRisk(
  chain: string,
  query: string,
  variables?: Record<string, unknown>
): Promise<unknown> {
  return querySubgraphId(riskSubgraphId(chain), query, variables);
}

export function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function asOf(meta: Meta | undefined, chain: string) {
  const cfg = LIQUIDATION_RISK_CHAINS[chain];
  return {
    source: "subgraph" as const,
    chainKey: chain,
    subgraphId: cfg?.subgraphId,
    block: meta?._meta?.block?.number ?? null,
    timestamp: meta?._meta?.block?.timestamp ?? null,
    hasIndexingErrors: meta?._meta?.hasIndexingErrors ?? false,
  };
}

function lower(value: string | null | undefined): string {
  return (value ?? "").toLowerCase();
}

function formatRaw(raw: string | null | undefined, decimals: number | null, symbol: string | null): string | null {
  if (raw == null || decimals == null) return null;
  return humanAmount(raw, decimals, symbol ?? "");
}

export function unixToIso(value: unknown): string | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

export function baseRawToUsd(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.round((n / 1e8) * 100) / 100;
}

export function isInfiniteHealthFactor(
  healthFactorWad: unknown,
  riskCategory?: unknown,
  hasDebt?: unknown
): boolean {
  if (String(healthFactorWad ?? "") === INFINITE_HEALTH_FACTOR_WAD) return true;
  if (riskCategory === "NO_DEBT") return true;
  if (hasDebt === false) return true;
  return false;
}

function assetActivity(row: { debtLegCount?: string; collateralLegCount?: string }): number {
  return Number(row.debtLegCount ?? 0) + Number(row.collateralLegCount ?? 0);
}

export function attachReserveMetadata(
  assets: Array<{
    id?: string;
    liquidator: string;
    asset: string;
    debtLegCount: string;
    collateralLegCount: string;
    debtRepaidRaw: string;
    collateralSeizedRaw: string;
  }>,
  reserves: ReserveAssetMeta[]
): LiquidatorAssetRow[] {
  const byId = new Map(reserves.map((row) => [lower(row.id || row.reserve), row]));
  return assets.map((row) => {
    const meta = byId.get(lower(row.asset));
    const fallback = KNOWN_TOKEN_FALLBACKS[lower(row.asset)];
    const symbol =
      (meta?.metadataAvailable === false ? null : meta?.symbol ?? null) ?? fallback?.symbol ?? null;
    const decimals = meta?.decimals ?? fallback?.decimals ?? null;
    return {
      ...row,
      liquidator: lower(row.liquidator),
      asset: lower(row.asset),
      symbol,
      decimals,
      debtRepaid: formatRaw(row.debtRepaidRaw, decimals, symbol),
      collateralSeized: formatRaw(row.collateralSeizedRaw, decimals, symbol),
    };
  });
}

async function loadReserveAssets(chain: string, assetIds: string[]): Promise<ReserveAssetMeta[]> {
  const ids = [...new Set(assetIds.map(lower).filter(Boolean))];
  if (ids.length === 0) return [];
  const data = (await queryRisk(
    chain,
    `query ReserveAssets($ids: [ID!]!) {
      aaveReserveAssets(first: 1000, where: { id_in: $ids }) {
        id reserve symbol decimals metadataAvailable
      }
    }`,
    { ids }
  )) as { aaveReserveAssets?: ReserveAssetMeta[] };
  return data.aaveReserveAssets ?? [];
}

async function loadLiquidatorAssets(chain: string, liquidators: string[]): Promise<LiquidatorAssetRow[]> {
  const ids = [...new Set(liquidators.map(lower).filter(Boolean))];
  if (ids.length === 0) return [];
  const data = (await queryRisk(
    chain,
    `query LiquidatorAssets($liquidators: [Bytes!]!) {
      aaveLiquidatorAssets(
        first: 1000,
        where: { liquidator_in: $liquidators },
        orderBy: collateralLegCount,
        orderDirection: desc
      ) {
        id liquidator asset debtLegCount collateralLegCount debtRepaidRaw collateralSeizedRaw
      }
    }`,
    { liquidators: ids }
  )) as {
    aaveLiquidatorAssets?: Array<{
      id?: string;
      liquidator: string;
      asset: string;
      debtLegCount: string;
      collateralLegCount: string;
      debtRepaidRaw: string;
      collateralSeizedRaw: string;
    }>;
  };
  const assets = data.aaveLiquidatorAssets ?? [];
  const reserves = await loadReserveAssets(
    chain,
    assets.map((row) => row.asset)
  );
  return attachReserveMetadata(assets, reserves);
}

export async function getTopLiquidators(args: {
  chain?: string;
  liquidator?: string;
  limit?: number;
  assetsLimit?: number;
}): Promise<unknown> {
  const chain = args.chain ?? "risk-ethereum";
  if (!LIQUIDATION_RISK_CHAINS[chain]) {
    throw new Error(`Unknown liquidation risk chain: ${chain}`);
  }
  const limit = clampLimit(args.limit, DEFAULT_LIQUIDATOR_LIMIT, MAX_LIQUIDATOR_LIMIT);
  const assetsLimit = clampLimit(args.assetsLimit, DEFAULT_ASSETS_LIMIT, MAX_ASSETS_LIMIT);
  const liquidator = optionalAddress(args.liquidator, "liquidator");

  const query = liquidator
    ? `query TopLiquidators($limit: Int!, $liquidator: Bytes!) {
        ${META}
        aaveLiquidators(
          first: $limit,
          orderBy: liquidationCount,
          orderDirection: desc,
          where: { liquidator: $liquidator }
        ) {
          id liquidator network protocol liquidationCount liquidationEventCount
          firstLiquidationBlock lastLiquidationBlock lastLiquidationTimestamp
        }
      }`
    : `query TopLiquidators($limit: Int!) {
        ${META}
        aaveLiquidators(first: $limit, orderBy: liquidationCount, orderDirection: desc) {
          id liquidator network protocol liquidationCount liquidationEventCount
          firstLiquidationBlock lastLiquidationBlock lastLiquidationTimestamp
        }
      }`;

  const data = (await queryRisk(
    chain,
    query,
    liquidator ? { limit, liquidator } : { limit }
  )) as Meta & {
    aaveLiquidators?: Array<{
      id: string;
      liquidator: string;
      network: string;
      protocol: string;
      liquidationCount: string;
      liquidationEventCount: string;
      firstLiquidationBlock: string;
      lastLiquidationBlock: string;
      lastLiquidationTimestamp: string;
    }>;
  };

  const liquidators = (data.aaveLiquidators ?? []).map((row) => ({
    ...row,
    liquidator: lower(row.liquidator),
  }));

  const assetTargets = liquidator
    ? [liquidator]
    : liquidators.slice(0, TOP_LIQUIDATOR_ASSET_ROWS).map((row) => row.liquidator);
  const assets = await loadLiquidatorAssets(chain, assetTargets);
  const assetsByLiquidator = new Map<string, LiquidatorAssetRow[]>();
  for (const row of assets) {
    const list = assetsByLiquidator.get(row.liquidator) ?? [];
    list.push(row);
    assetsByLiquidator.set(row.liquidator, list);
  }

  return {
    chain,
    liquidator: liquidator ?? null,
    limit,
    assetsLimit,
    assetDetailFor: assetTargets,
    liquidators: liquidators.map((row) => {
      const allAssets = [...(assetsByLiquidator.get(row.liquidator) ?? [])].sort(
        (a, b) => assetActivity(b) - assetActivity(a)
      );
      return {
        ...row,
        totalAssetsCount: allAssets.length,
        assets: allAssets.slice(0, assetsLimit),
      };
    }),
    as_of: asOf(data, chain),
  };
}

function formatAccountState(state: Record<string, unknown> | null) {
  if (!state) return null;
  const infinite = isInfiniteHealthFactor(state.healthFactorWad, state.riskCategory, state.hasDebt);
  return {
    totalCollateralBaseRaw: state.totalCollateralBaseRaw ?? null,
    totalDebtBaseRaw: state.totalDebtBaseRaw ?? null,
    totalCollateralUsd: baseRawToUsd(state.totalCollateralBaseRaw),
    totalDebtUsd: baseRawToUsd(state.totalDebtBaseRaw),
    availableBorrowsBaseRaw: state.availableBorrowsBaseRaw ?? null,
    liquidationThresholdBps: state.liquidationThresholdBps ?? null,
    ltvBps: state.ltvBps ?? null,
    healthFactor: infinite ? null : state.healthFactor ?? null,
    healthFactorWad: state.healthFactorWad ?? null,
    healthFactorDisplay: infinite ? "infinite" : state.healthFactor ?? null,
    hasDebt: state.hasDebt ?? null,
    riskCategory: state.riskCategory ?? null,
    blockNumber: state.blockNumber ?? null,
    timestamp: state.timestamp ?? null,
    timestampIso: unixToIso(state.timestamp),
    transactionHash: state.transactionHash ?? null,
  };
}

function formatObservation(row: unknown) {
  const state = row != null && typeof row === "object" ? (row as Record<string, unknown>) : {};
  return {
    ...formatAccountState(state),
    id: state.id ?? null,
    user: state.user ?? null,
    protocol: state.protocol ?? null,
    network: state.network ?? null,
    logIndex: state.logIndex ?? null,
  };
}

export async function getAccountRiskHistory(args: {
  user: string;
  chain?: string;
  observationsLimit?: number;
}): Promise<unknown> {
  const chain = args.chain ?? "risk-ethereum";
  if (!LIQUIDATION_RISK_CHAINS[chain]) {
    throw new Error(`Unknown liquidation risk chain: ${chain}`);
  }
  const user = requireAddress(args.user, "user");
  const observationsLimit = clampLimit(
    args.observationsLimit,
    DEFAULT_OBSERVATIONS_LIMIT,
    MAX_OBSERVATIONS_LIMIT
  );

  const data = (await queryRisk(
    chain,
    `query AccountRiskHistory($user: Bytes!, $userId: ID!, $limit: Int!) {
      ${META}
      aaveRiskHistory(id: $userId) {
        id user network protocol observations riskCategoryTransitions liquidationEvents
        firstObservedBlock firstObservedTimestamp lastObservedBlock lastObservedTimestamp
        latestRiskCategory hasObservedDebt minimumObservedHealthFactorWad
        minimumObservedHealthFactor minimumObservedBlock lastLiquidationBlock
        lastLiquidationTimestamp
      }
      aaveAccountState(id: $userId) {
        id user protocol network totalCollateralBaseRaw totalDebtBaseRaw
        availableBorrowsBaseRaw liquidationThresholdBps ltvBps healthFactorWad
        healthFactor hasDebt riskCategory blockNumber timestamp transactionHash
      }
      aaveAccountObservations(
        first: $limit,
        where: { user: $user },
        orderBy: timestamp,
        orderDirection: desc
      ) {
        id user protocol network totalCollateralBaseRaw totalDebtBaseRaw
        availableBorrowsBaseRaw liquidationThresholdBps ltvBps healthFactorWad
        healthFactor hasDebt riskCategory blockNumber timestamp transactionHash logIndex
      }
    }`,
    { user, userId: user, limit: observationsLimit }
  )) as Meta & {
    aaveRiskHistory?: Record<string, unknown> | null;
    aaveAccountState?: Record<string, unknown> | null;
    aaveAccountObservations?: unknown[];
  };

  const history = data.aaveRiskHistory ?? null;
  const latestState = data.aaveAccountState ?? null;
  const observations = data.aaveAccountObservations ?? [];

  return {
    chain,
    user,
    observationsLimit,
    found: Boolean(history || latestState || observations.length > 0),
    summary: history
      ? {
          observations: history.observations ?? null,
          minimumObservedHealthFactor: history.minimumObservedHealthFactor ?? null,
          minimumObservedHealthFactorWad: history.minimumObservedHealthFactorWad ?? null,
          minimumObservedBlock: history.minimumObservedBlock ?? null,
          riskCategoryTransitions: history.riskCategoryTransitions ?? null,
          liquidationEvents: history.liquidationEvents ?? null,
          latestRiskCategory: history.latestRiskCategory ?? null,
          hasObservedDebt: history.hasObservedDebt ?? null,
          firstObservedBlock: history.firstObservedBlock ?? null,
          firstObservedTimestamp: history.firstObservedTimestamp ?? null,
          firstObservedTimestampIso: unixToIso(history.firstObservedTimestamp),
          lastObservedBlock: history.lastObservedBlock ?? null,
          lastObservedTimestamp: history.lastObservedTimestamp ?? null,
          lastObservedTimestampIso: unixToIso(history.lastObservedTimestamp),
          lastLiquidationBlock: history.lastLiquidationBlock ?? null,
          lastLiquidationTimestamp: history.lastLiquidationTimestamp ?? null,
          lastLiquidationTimestampIso: unixToIso(history.lastLiquidationTimestamp),
        }
      : null,
    latestState: formatAccountState(latestState),
    observations: observations.map(formatObservation),
    as_of: asOf(data, chain),
  };
}
