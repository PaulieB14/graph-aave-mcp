// Aave V4 subgraph targets. Query by subgraph ID so republishes are picked up.
// AAVE_V4_OMNIGRAPH_DEPLOYMENT_ID pins a specific Ethereum deployment instead.
import { queryChain, querySubgraphId } from "./graphClient.js";
import type { V4SubgraphNetwork } from "./v4Registry.js";

export const V4_ETHEREUM_SUBGRAPH_ID =
  process.env.AAVE_V4_ETHEREUM_SUBGRAPH_ID || "2Gu5HCAnWrNk2pXidscdhNEQhrwLgMKmssuCe9JhZhAe";
export const V4_OMNIGRAPH_DEPLOYMENT_PIN = process.env.AAVE_V4_OMNIGRAPH_DEPLOYMENT_ID || "";
export const V4_BASE_SUBGRAPH_ID =
  process.env.AAVE_V4_BASE_SUBGRAPH_ID || "9x1tg7KX3RXspnK7R1mahAZsM5gTmFhLrmJSbkoBsDdq";
export const V4_AVALANCHE_SUBGRAPH_ID =
  process.env.AAVE_V4_AVALANCHE_SUBGRAPH_ID || "HeQQebaaFeS8vTU8aKiTYwYgzDnK2TZh9XBPXcyVkVwh";

export const V4_ETHEREUM_TARGET: { kind: "subgraph" | "deployment"; id: string } =
  V4_OMNIGRAPH_DEPLOYMENT_PIN
    ? { kind: "deployment", id: V4_OMNIGRAPH_DEPLOYMENT_PIN }
    : { kind: "subgraph", id: V4_ETHEREUM_SUBGRAPH_ID };

/** Human-readable identifier for tool output. */
export const V4_OMNIGRAPH_DEPLOYMENT_ID = V4_ETHEREUM_TARGET.id;

export function queryV4Ethereum(query: string, variables?: Record<string, unknown>): Promise<unknown> {
  return queryV4Network("ethereum", query, variables);
}

export function v4Target(network: V4SubgraphNetwork): { kind: "subgraph" | "deployment"; id: string; chainId: number } {
  if (network === "ethereum") {
    return { ...V4_ETHEREUM_TARGET, chainId: 1 };
  }
  if (network === "avalanche") {
    return { kind: "subgraph", id: V4_AVALANCHE_SUBGRAPH_ID, chainId: 43114 };
  }
  return { kind: "subgraph", id: V4_BASE_SUBGRAPH_ID, chainId: 8453 };
}

export function queryV4Network(
  network: V4SubgraphNetwork,
  query: string,
  variables?: Record<string, unknown>
): Promise<unknown> {
  const target = v4Target(network);
  return target.kind === "subgraph"
    ? querySubgraphId(target.id, query, variables)
    : queryChain(target.id, query, variables);
}
