/**
 * Aave liquidation risk client — 5 chains, queried by permanent subgraph ID.
 *
 * Gateway path is `/subgraphs/id/<id>` via `querySubgraphId`. `GRAPH_API_KEY`
 * is sent in the Authorization header by the shared gateway client, never in
 * the URL. The gateway follows republishes, so an upgrade (including
 * @iban_ginto's Risk Intelligence V5, once syncing completes) is picked up
 * without a code change.
 *
 * Risk Intelligence V5 keeps the original entities and field names:
 * positions, protocolStats_collection, riskAlerts, liquidationCalls,
 * healthFactorSnapshots.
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

/** Positions at risk — filterable by riskLevel, ordered by riskScore desc */
export async function getAtRiskPositions(
  chain: string,
  riskLevel?: string,
  first = 25
): Promise<unknown> {
  const level = riskLevel?.toUpperCase();
  const where = level
    ? `where: { riskLevel: "${level}" }, `
    : `where: { riskLevel_not: "SAFE" }, `;
  const query = `{
    positions(${where}first: ${first}, orderBy: riskScore, orderDirection: desc) {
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
