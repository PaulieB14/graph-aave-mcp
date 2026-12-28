/**
 * Aave V3 Ethereum Deficit & Recovery v0.2.0
 * Subgraph ID 7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx
 */

import { querySubgraphId } from "./graphClient.js";
import { requireSymbol } from "./inputCheck.js";
import { EXTRA_SUBGRAPHS } from "./subgraphs.js";

export const DEFICIT_RECOVERY_CHAIN = "deficit-recovery-ethereum";
export const DEFAULT_DEFICIT_LIMIT = 20;
export const MAX_DEFICIT_LIMIT = 100;

const CFG = EXTRA_SUBGRAPHS[DEFICIT_RECOVERY_CHAIN];
const META = "_meta { block { number timestamp } hasIndexingErrors }";

type Meta = {
  _meta?: {
    block?: { number?: number; timestamp?: number };
    hasIndexingErrors?: boolean;
  };
};

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

function queryDeficit(query: string, variables?: Record<string, unknown>): Promise<unknown> {
  return querySubgraphId(CFG.subgraphId, query, variables);
}

async function tokenIdsForSymbol(symbol: string): Promise<string[]> {
  const data = (await queryDeficit(
    `query Tokens($symbol: String!) {
      nocase: tokens(first: 20, where: { symbol_contains_nocase: $symbol }) { id symbol }
    }`,
    { symbol }
  )) as {
    nocase?: Array<{ id: string; symbol?: string | null }>;
  };
  const want = symbol.toLowerCase();
  const rows = data.nocase ?? [];
  const exact = rows.filter((row) => (row.symbol ?? "").toLowerCase() === want);
  return (exact.length > 0 ? exact : rows).map((row) => row.id.toLowerCase());
}

export async function getProtocolDeficit(args: {
  activeOnly?: boolean;
  symbol?: string;
  limit?: number;
}): Promise<unknown> {
  const limit = clampLimit(args.limit, DEFAULT_DEFICIT_LIMIT, MAX_DEFICIT_LIMIT);
  const activeOnly = Boolean(args.activeOnly);
  const symbol = args.symbol ? requireSymbol(args.symbol, "symbol") : undefined;

  let tokenIds: string[] | undefined;
  if (symbol) {
    tokenIds = await tokenIdsForSymbol(symbol);
    if (tokenIds.length === 0) {
      return {
        chain: DEFICIT_RECOVERY_CHAIN,
        subgraphId: CFG.subgraphId,
        filters: { activeOnly, symbol, limit },
        reserves: [],
        episodes: [],
        movements: [],
        note: `No deficit-recovery token matched symbol "${symbol}".`,
        as_of: {
          source: "subgraph",
          subgraphId: CFG.subgraphId,
          block: null,
          timestamp: null,
          hasIndexingErrors: false,
        },
      };
    }
  }

  const reserveWhere: string[] = [];
  const episodeWhere: string[] = [];
  const movementWhere: string[] = [];
  if (activeOnly) {
    reserveWhere.push(`outstanding_gt: "0"`);
    episodeWhere.push("active: true");
    movementWhere.push("episode_: { active: true }");
  }
  if (tokenIds) {
    reserveWhere.push("id_in: $tokenIds");
    episodeWhere.push("reserve_in: $tokenIds");
    movementWhere.push("reserve_in: $tokenIds");
  }

  const varDefs = ["$limit: Int!"];
  if (tokenIds) varDefs.push("$tokenIds: [ID!]!");

  const reserveWhereClause = reserveWhere.length ? `, where: { ${reserveWhere.join(", ")} }` : "";
  const episodeWhereClause = episodeWhere.length ? `, where: { ${episodeWhere.join(", ")} }` : "";
  const movementWhereClause = movementWhere.length ? `, where: { ${movementWhere.join(", ")} }` : "";

  const data = (await queryDeficit(
    `query ProtocolDeficit(${varDefs.join(", ")}) {
      ${META}
      reserves(first: $limit, orderBy: outstandingNormalized, orderDirection: desc${reserveWhereClause}) {
        id
        token { id symbol name decimals }
        createdNormalized coveredNormalized outstandingNormalized peakNormalized
        created covered outstanding peak episodesCount
        current { id active }
        lastBlock lastTimestamp
      }
      episodes(first: $limit, orderBy: openedAt, orderDirection: desc${episodeWhereClause}) {
        id
        reserve { id token { symbol decimals } }
        openedAt openedBlock closedAt closedBlock durationSeconds active
        created covered outstanding peak coveragePpm
        createdNormalized coveredNormalized outstandingNormalized peakNormalized
      }
      movements(first: $limit, orderBy: timestamp, orderDirection: desc${movementWhereClause}) {
        id
        reserve { id token { symbol decimals } }
        episode { id active }
        kind borrower caller amount before after opened closed
        blockNumber timestamp tx logIndex sequence amountNormalized afterNormalized
      }
    }`,
    tokenIds ? { limit, tokenIds } : { limit }
  )) as Meta & {
    reserves?: unknown[];
    episodes?: Array<{ active?: boolean }>;
    movements?: Array<{ episode?: { active?: boolean } | null }>;
  };

  const episodes = data.episodes ?? [];
  const movements = (data.movements ?? []).filter((row) =>
    activeOnly ? row.episode?.active === true : true
  );

  return {
    chain: DEFICIT_RECOVERY_CHAIN,
    subgraphId: CFG.subgraphId,
    filters: { activeOnly, symbol: symbol ?? null, limit },
    reserves: data.reserves ?? [],
    episodes: activeOnly ? episodes.filter((row) => row.active === true) : episodes,
    movements,
    as_of: {
      source: "subgraph",
      subgraphId: CFG.subgraphId,
      block: data._meta?.block?.number ?? null,
      timestamp: data._meta?.block?.timestamp ?? null,
      hasIndexingErrors: data._meta?.hasIndexingErrors ?? false,
    },
  };
}
