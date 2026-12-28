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
export const DEFAULT_OBSERVATIONS_LIMIT = 10;
export const MAX_OBSERVATIONS_LIMIT = 50;
/** When no liquidator is named, attach asset legs for this many top rows. */
export const TOP_LIQUIDATOR_ASSET_ROWS = 5;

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
    const symbol = meta?.metadataAvailable === false ? null : meta?.symbol ?? null;
    const decimals = meta?.decimals ?? null;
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
}): Promise<unknown> {
  const chain = args.chain ?? "risk-ethereum";
  if (!LIQUIDATION_RISK_CHAINS[chain]) {
    throw new Error(`Unknown liquidation risk chain: ${chain}`);
  }
  const limit = clampLimit(args.limit, DEFAULT_LIQUIDATOR_LIMIT, MAX_LIQUIDATOR_LIMIT);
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
    assetDetailFor: assetTargets,
    liquidators: liquidators.map((row) => ({
      ...row,
      assets: assetsByLiquidator.get(row.liquidator) ?? [],
    })),
    as_of: asOf(data, chain),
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
          minimumObservedHealthFactor: history.minimumObservedHealthFactor ?? null,
          minimumObservedHealthFactorWad: history.minimumObservedHealthFactorWad ?? null,
          minimumObservedBlock: history.minimumObservedBlock ?? null,
          riskCategoryTransitions: history.riskCategoryTransitions ?? null,
          liquidationEvents: history.liquidationEvents ?? null,
          latestRiskCategory: history.latestRiskCategory ?? null,
          hasObservedDebt: history.hasObservedDebt ?? null,
          lastLiquidationTimestamp: history.lastLiquidationTimestamp ?? null,
        }
      : null,
    latestState: latestState
      ? {
          totalCollateralBaseRaw: latestState.totalCollateralBaseRaw ?? null,
          totalDebtBaseRaw: latestState.totalDebtBaseRaw ?? null,
          availableBorrowsBaseRaw: latestState.availableBorrowsBaseRaw ?? null,
          liquidationThresholdBps: latestState.liquidationThresholdBps ?? null,
          ltvBps: latestState.ltvBps ?? null,
          healthFactor: latestState.healthFactor ?? null,
          healthFactorWad: latestState.healthFactorWad ?? null,
          hasDebt: latestState.hasDebt ?? null,
          riskCategory: latestState.riskCategory ?? null,
          blockNumber: latestState.blockNumber ?? null,
          timestamp: latestState.timestamp ?? null,
          transactionHash: latestState.transactionHash ?? null,
        }
      : null,
    history,
    observations,
    as_of: asOf(data, chain),
  };
}
