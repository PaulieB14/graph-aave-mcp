/**
 * Aave V3 Ethereum Governance Risk v0.2.0
 * Subgraph ID 9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57
 *
 * Live Parameter / ParameterChange fields (verified):
 *   Parameter: id, subject, token { id symbol name decimals }, key, unit,
 *     lastReported, lastBlock, count, history
 *   ParameterChange: id, parameter { id key unit }, subject,
 *     token { id symbol name decimals }, key, unit, eventName, previous,
 *     previousSource, value, delta, blockNumber, timestamp, transaction,
 *     logIndex, configurator
 */

import { querySubgraphId } from "./graphClient.js";
import { requireSymbol } from "./inputCheck.js";
import { EXTRA_SUBGRAPHS } from "./subgraphs.js";

export const GOVERNANCE_RISK_CHAIN = "governance-risk-ethereum";
export const DEFAULT_PARAMETER_LIMIT = 25;
export const MAX_PARAMETER_LIMIT = 100;

const CFG = EXTRA_SUBGRAPHS[GOVERNANCE_RISK_CHAIN];
const META = "_meta { block { number timestamp } hasIndexingErrors }";
const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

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

function queryGovernanceRisk(query: string, variables?: Record<string, unknown>): Promise<unknown> {
  return querySubgraphId(CFG.subgraphId, query, variables);
}

export function unixToIso(value: unknown): string | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

function requireParameterKey(input: string): string {
  const raw = input.trim();
  if (!KEY_RE.test(raw)) {
    throw new Error(
      `Invalid key: "${input}". Expected a parameter key such as reserveFactor, liquidationThreshold, ltv, borrowCap, or supplyCap.`
    );
  }
  return raw;
}

async function tokenIdsForSymbol(symbol: string): Promise<string[]> {
  const data = (await queryGovernanceRisk(
    `query Tokens($symbol: String!) {
      nocase: tokens(first: 20, where: { symbol_contains_nocase: $symbol }) { id symbol }
    }`,
    { symbol }
  )) as { nocase?: Array<{ id: string; symbol?: string | null }> };
  const want = symbol.toLowerCase();
  const rows = data.nocase ?? [];
  const exact = rows.filter((row) => (row.symbol ?? "").toLowerCase() === want);
  return (exact.length > 0 ? exact : rows).map((row) => row.id.toLowerCase());
}

export async function getRiskParameterChanges(args: {
  symbol?: string;
  key?: string;
  limit?: number;
}): Promise<unknown> {
  const limit = clampLimit(args.limit, DEFAULT_PARAMETER_LIMIT, MAX_PARAMETER_LIMIT);
  const symbol = args.symbol ? requireSymbol(args.symbol, "symbol") : undefined;
  const key = args.key ? requireParameterKey(args.key) : undefined;

  let tokenIds: string[] | undefined;
  if (symbol) {
    tokenIds = await tokenIdsForSymbol(symbol);
    if (tokenIds.length === 0) {
      return {
        chain: GOVERNANCE_RISK_CHAIN,
        subgraphId: CFG.subgraphId,
        filters: { symbol, key: key ?? null, limit },
        parameters: [],
        parameterChanges: [],
        note: `No governance-risk token matched symbol "${symbol}".`,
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

  const clauses: string[] = [];
  if (tokenIds) clauses.push("token_in: $tokenIds");
  if (key) clauses.push("key: $key");
  const where = clauses.length ? `, where: { ${clauses.join(", ")} }` : "";
  const varDefs = ["$limit: Int!"];
  if (tokenIds) varDefs.push("$tokenIds: [String!]!");
  if (key) varDefs.push("$key: String!");

  const variables: Record<string, unknown> = { limit };
  if (tokenIds) variables.tokenIds = tokenIds;
  if (key) variables.key = key;

  const data = (await queryGovernanceRisk(
    `query RiskParameterChanges(${varDefs.join(", ")}) {
      ${META}
      parameters(first: $limit, orderBy: lastBlock, orderDirection: desc${where}) {
        id subject token { id symbol name decimals } key unit lastReported lastBlock count
      }
      parameterChanges(first: $limit, orderBy: timestamp, orderDirection: desc${where}) {
        id
        parameter { id key unit }
        subject
        token { id symbol name decimals }
        key unit eventName previous previousSource value delta
        blockNumber timestamp transaction logIndex configurator
      }
    }`,
    variables
  )) as Meta & {
    parameters?: Array<Record<string, unknown>>;
    parameterChanges?: Array<Record<string, unknown>>;
  };

  return {
    chain: GOVERNANCE_RISK_CHAIN,
    subgraphId: CFG.subgraphId,
    filters: { symbol: symbol ?? null, key: key ?? null, limit },
    parameters: data.parameters ?? [],
    parameterChanges: (data.parameterChanges ?? []).map((row) => ({
      ...row,
      timestampIso: unixToIso(row.timestamp),
    })),
    as_of: {
      source: "subgraph",
      subgraphId: CFG.subgraphId,
      block: data._meta?.block?.number ?? null,
      timestamp: data._meta?.block?.timestamp ?? null,
      hasIndexingErrors: data._meta?.hasIndexingErrors ?? false,
    },
  };
}
