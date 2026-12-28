/**
 * Aave liquidation risk client — 5 chains, queried by permanent subgraph ID.
 *
 * Gateway path is `/subgraphs/id/<id>` via `querySubgraphId`. `GRAPH_API_KEY`
 * is sent in the Authorization header by the shared gateway client, never in
 * the URL. The gateway follows republishes, so an upgrade (including
 * @iban_ginto's Risk Intelligence V5, once syncing completes) is picked up
 * without a code change.
 *
 * Risk Intelligence v5.1.0 keeps the original entities and field names:
 * positions, protocolStats_collection, riskAlerts, liquidationCalls,
 * healthFactorSnapshots. Position now also exposes debtUSD, collateralUSD,
 * hasDebt, and riskSource. New v5.1.0 entities (aaveLiquidators,
 * aaveRiskHistories, aaveAccountStates, …) are queried from riskIntelligence.ts.
 */

import { querySubgraphId } from "./graphClient.js";

// ── Permanent subgraph IDs per chain (gateway /subgraphs/id/) ───────────────
export const LIQUIDATION_RISK_CHAINS: Record<
  string,
  {
    name: string;
    chain: string;
    subgraphId: string;
    /** Gateway resolves /subgraphs/id/ and follows republishes. */
    idKind: "subgraph";
    queries30d: number;
  }
> = {
  "risk-ethereum": {
    name: "Aave V3 and Compound V3 Risk Intelligence — Ethereum",
    chain: "Ethereum",
    subgraphId: "AQhBTEUat8EKFz7sntqTo3fMYusJ3BbQbi4uGiwT5oD3",
    idKind: "subgraph",
    queries30d: 21_100,
  },
  "risk-arbitrum": {
    name: "Risk Intelligence — Arbitrum",
    chain: "Arbitrum",
    subgraphId: "C4EGD574KuKV8GeAnaTkwjQ5fRtZYAMBMFSyimRXijqY",
    idKind: "subgraph",
    queries30d: 19_300,
  },
  "risk-base": {
    name: "Risk Intelligence — Base",
    chain: "Base",
    subgraphId: "Bf9yBDX9XrpNXLkfktdaSYBbfswdxcFkXzdMmBvL83SF",
    idKind: "subgraph",
    queries30d: 16_200,
  },
  "risk-polygon": {
    name: "Risk Intelligence — Polygon",
    chain: "Polygon",
    subgraphId: "FBVyahKnFFc1b6E7CpRHK59whHta3AkLCAgqfpReXAvK",
    idKind: "subgraph",
    queries30d: 13_200,
  },
  "risk-optimism": {
    name: "Risk Intelligence — Optimism",
    chain: "Optimism",
    subgraphId: "9hdBacnHPDmiMCNjdFUcPFgGcPPnYWrofsKvqjoEvcKu",
    idKind: "subgraph",
    queries30d: 13_000,
  },
};

export const RISK_CHAIN_NAMES = Object.keys(LIQUIDATION_RISK_CHAINS) as [
  string,
  ...string[],
];

// ── Query helpers ───────────────────────────────────────────────────────────

function riskSubgraphId(chain: string): string {
  const cfg = LIQUIDATION_RISK_CHAINS[chain];
  if (!cfg) throw new Error(`Unknown liquidation risk chain: ${chain}`);
  return cfg.subgraphId;
}

/** Query a risk chain by permanent subgraph ID (`/subgraphs/id/`). */
function queryRiskChain(chain: string, query: string): Promise<unknown> {
  return querySubgraphId(riskSubgraphId(chain), query);
}

/** Default minimum debt so dust accounts do not dominate at-risk lists. */
export const DEFAULT_MIN_DEBT_USD = 1000;

export interface PositionSchema {
  fields: string[];
  hasDebtUsd: boolean;
  hasCollateralUsd: boolean;
  hasHasDebt: boolean;
  hasRiskSource: boolean;
}

export interface AtRiskFilterReport {
  minDebtUsd: number;
  riskLevel: string | null;
  first: number;
  debtField: "debtUSD" | "debt" | null;
  debtScale: number | null;
  schemaHasDebtUsd: boolean;
  note: string;
}

const positionSchemaCache = new Map<string, PositionSchema>();

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function numeric(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

/** Publisher docs for v5.1.0 store `debt` as USD × 1e18. Plain USD stays unscaled. */
export function debtUsdFromPosition(
  row: Record<string, unknown>,
  schema: PositionSchema,
  debtScale: number
): number | null {
  if (schema.hasDebtUsd) {
    const usd = numeric(row.debtUSD);
    if (usd != null) return usd;
  }
  const raw = numeric(row.debt);
  if (raw == null) return null;
  return debtScale > 1 ? raw / debtScale : raw;
}

export function detectDebtScale(sampleDebt: unknown, hasDebtUsd: boolean): number {
  if (hasDebtUsd) return 1;
  const raw = numeric(sampleDebt);
  if (raw == null) return 1;
  return raw >= 1e12 ? 1e18 : 1;
}

export function filterPositionsByMinDebt(
  positions: unknown[],
  minDebtUsd: number,
  schema: PositionSchema,
  debtScale: number
): unknown[] {
  if (!(minDebtUsd > 0)) return positions;
  return positions.filter((row) => {
    const rec = asRecord(row);
    if (!rec) return false;
    const usd = debtUsdFromPosition(rec, schema, debtScale);
    if (usd == null) return true;
    return usd >= minDebtUsd;
  });
}

async function loadPositionSchema(chain: string): Promise<PositionSchema> {
  const cached = positionSchemaCache.get(chain);
  if (cached) return cached;
  const fallback: PositionSchema = {
    fields: ["id", "user", "reserve", "protocol", "network", "collateral", "debt", "healthFactor", "liquidationThreshold", "riskLevel", "riskScore", "lastUpdatedTimestamp"],
    hasDebtUsd: false,
    hasCollateralUsd: false,
    hasHasDebt: false,
    hasRiskSource: false,
  };
  try {
    const data = (await queryRiskChain(
      chain,
      `{ __type(name: "Position") { fields { name } } }`
    )) as { __type?: { fields?: Array<{ name?: string }> } };
    const fields = (data.__type?.fields ?? [])
      .map((field) => field.name)
      .filter((name): name is string => Boolean(name));
    const schema: PositionSchema = {
      fields: fields.length > 0 ? fields : fallback.fields,
      hasDebtUsd: fields.includes("debtUSD"),
      hasCollateralUsd: fields.includes("collateralUSD"),
      hasHasDebt: fields.includes("hasDebt"),
      hasRiskSource: fields.includes("riskSource"),
    };
    positionSchemaCache.set(chain, schema);
    return schema;
  } catch {
    positionSchemaCache.set(chain, fallback);
    return fallback;
  }
}

function positionSelection(schema: PositionSchema): string {
  const fields = [
    "id",
    "user",
    "reserve",
    "protocol",
    "network",
    "collateral",
    "debt",
    "healthFactor",
    "liquidationThreshold",
    "riskLevel",
    "riskScore",
    "lastUpdatedTimestamp",
  ];
  if (schema.hasCollateralUsd) fields.push("collateralUSD");
  if (schema.hasDebtUsd) fields.push("debtUSD");
  if (schema.hasHasDebt) fields.push("hasDebt");
  if (schema.hasRiskSource) fields.push("riskSource");
  return fields.join("\n      ");
}

function debtWhereClause(schema: PositionSchema, minDebtUsd: number, debtScale: number): string[] {
  if (!(minDebtUsd > 0)) return [];
  const clauses: string[] = [];
  if (schema.hasHasDebt) clauses.push("hasDebt: true");
  if (schema.hasDebtUsd) {
    clauses.push(`debtUSD_gte: "${minDebtUsd}"`);
  } else if (debtScale > 1) {
    clauses.push(`debt_gte: "${(minDebtUsd * debtScale).toFixed(0)}"`);
  } else {
    clauses.push(`debt_gte: "${minDebtUsd}"`);
  }
  return clauses;
}

/** Positions at risk — filterable by riskLevel, ordered by riskScore desc */
export async function getAtRiskPositions(
  chain: string,
  riskLevel?: string,
  first = 25,
  minDebtUsd = DEFAULT_MIN_DEBT_USD
): Promise<unknown> {
  if (!Number.isFinite(minDebtUsd) || minDebtUsd < 0) {
    throw new Error("minDebtUsd must be zero or a positive USD amount.");
  }
  const schema = await loadPositionSchema(chain);
  let debtScale = schema.hasDebtUsd ? 1 : 1;
  if (!schema.hasDebtUsd && minDebtUsd > 0) {
    try {
      const sample = (await queryRiskChain(
        chain,
        `{ positions(first: 1, where: { debt_gt: "0" }) { debt } }`
      )) as { positions?: Array<{ debt?: string }> };
      debtScale = detectDebtScale(sample.positions?.[0]?.debt, false);
    } catch {
      debtScale = 1;
    }
  }

  const level = riskLevel?.toUpperCase() ?? null;
  const clauses = [
    level ? `riskLevel: "${level}"` : `riskLevel_not: "SAFE"`,
    ...debtWhereClause(schema, minDebtUsd, debtScale),
  ];
  const query = `{
    positions(where: { ${clauses.join(", ")} }, first: ${first}, orderBy: riskScore, orderDirection: desc) {
      ${positionSelection(schema)}
    }
  }`;
  const data = (await queryRiskChain(chain, query)) as { positions?: unknown[] };
  const positions = filterPositionsByMinDebt(data.positions ?? [], minDebtUsd, schema, debtScale).slice(0, first);
  const debtField = minDebtUsd > 0 ? (schema.hasDebtUsd ? "debtUSD" : "debt") : null;
  const filter: AtRiskFilterReport = {
    minDebtUsd,
    riskLevel: riskLevel ?? null,
    first,
    debtField,
    debtScale: minDebtUsd > 0 ? debtScale : null,
    schemaHasDebtUsd: schema.hasDebtUsd,
    note: schema.hasDebtUsd
      ? "Live Position schema includes debtUSD; the query uses debtUSD_gte."
      : "Live Position schema has no debtUSD field; the query filters Position.debt and the response reports the scale used.",
  };
  return { ...data, positions, filter };
}

/** Single user's positions across all reserves on a chain */
export async function getUserRiskPositions(
  chain: string,
  userAddress: string
): Promise<unknown> {
  const query = `{
    positions(where: { user: "${userAddress.toLowerCase()}" }, orderBy: riskScore, orderDirection: desc) {
      id
      user
      reserve
      protocol
      network
      collateral
      debt
      healthFactor
      liquidationThreshold
      riskLevel
      riskScore
      lastUpdatedTimestamp
    }
  }`;
  return queryRiskChain(chain, query);
}

/** Protocol-wide risk stats (total/danger/warning/critical counts).
 *  Includes `_meta` so callers can detect indexer lag post-compaction. */
export async function getProtocolRiskStats(chain: string): Promise<unknown> {
  const query = `{
    _meta { block { number timestamp hash } deployment hasIndexingErrors }
    protocolStats_collection(first: 10) {
      id
      protocol
      network
      totalPositions
      dangerPositions
      warningPositions
      criticalPositions
      lastUpdated
    }
  }`;
  return queryRiskChain(chain, query);
}

/** Recent risk alerts — health factor transitions */
export async function getRiskAlerts(
  chain: string,
  first = 25,
  userAddress?: string
): Promise<unknown> {
  const where = userAddress
    ? `where: { user: "${userAddress.toLowerCase()}" }, `
    : "";
  const query = `{
    riskAlerts(${where}first: ${first}, orderBy: timestamp, orderDirection: desc) {
      id
      user
      protocol
      network
      healthFactor
      riskLevel
      previousRiskLevel
      riskScore
      blockNumber
      timestamp
    }
  }`;
  return queryRiskChain(chain, query);
}

/** Historical liquidation events from the risk subgraph */
export async function getRiskLiquidations(
  chain: string,
  first = 25,
  userAddress?: string
): Promise<unknown> {
  const where = userAddress
    ? `where: { user: "${userAddress.toLowerCase()}" }, `
    : "";
  const query = `{
    liquidationCalls(${where}first: ${first}, orderBy: timestamp, orderDirection: desc) {
      id
      user
      protocol
      network
      collateralAsset
      debtAsset
      debtToCover
      liquidatedCollateral
      liquidator
      blockNumber
      timestamp
      transactionHash
    }
  }`;
  return queryRiskChain(chain, query);
}

/** Health factor history for a user */
export async function getHealthFactorHistory(
  chain: string,
  userAddress: string,
  first = 50
): Promise<unknown> {
  const query = `{
    healthFactorSnapshots(
      where: { user: "${userAddress.toLowerCase()}" },
      first: ${first},
      orderBy: timestamp,
      orderDirection: desc
    ) {
      id
      user
      protocol
      network
      healthFactor
      riskLevel
      riskScore
      blockNumber
      timestamp
    }
  }`;
  return queryRiskChain(chain, query);
}

/** Cross-chain risk summary — queries all 5 chains in parallel.
 *  Preserves chainKey + subgraph metadata on per-chain failures so the agent
 *  can tell *which* chain failed (was previously masked as "unknown"). */
export async function getCrossChainRiskSummary(): Promise<unknown> {
  const chainKeys = RISK_CHAIN_NAMES;
  const results = await Promise.allSettled(
    chainKeys.map(async (chain) => {
      const stats = (await getProtocolRiskStats(chain)) as {
        _meta?: { block?: { number?: number; timestamp?: number }; hasIndexingErrors?: boolean };
        protocolStats_collection?: Array<{
          network: string;
          totalPositions: string;
          dangerPositions: string;
          warningPositions: string;
          criticalPositions: string;
        }>;
      };
      const cfg = LIQUIDATION_RISK_CHAINS[chain];
      return {
        chainKey: chain,
        name: cfg.name,
        network: cfg.chain,
        subgraphId: cfg.subgraphId,
        queries30d: cfg.queries30d,
        stats: stats?.protocolStats_collection ?? [],
        as_of: {
          source: "subgraph" as const,
          block: stats?._meta?.block?.number,
          timestamp: stats?._meta?.block?.timestamp,
          hasIndexingErrors: stats?._meta?.hasIndexingErrors ?? false,
        },
      };
    })
  );
  return results.map((r, i) => {
    if (r.status === "fulfilled") return r.value;
    const chain = chainKeys[i];
    const cfg = LIQUIDATION_RISK_CHAINS[chain];
    return {
      chainKey: chain,
      name: cfg?.name,
      network: cfg?.chain,
      subgraphId: cfg?.subgraphId,
      error: (r as PromiseRejectedResult).reason?.message ?? "unknown error",
    };
  });
}
