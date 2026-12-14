/**
 * Where-cheaper networks.
 *
 * Ethereum mainnet is the only network the fetchers query. The other keys
 * exist so a new chain is a registry entry plus a fetcher, not a new tool.
 * Flipping `status` to "supported" without a fetcher would invent rates, so
 * planned chains return an explicit gap instead.
 */
export interface WhereCheaperChain {
  chainId: number;
  label: string;
  status: "supported" | "planned";
}

export const WHERE_CHEAPER_CHAINS: Record<string, WhereCheaperChain> = {
  ethereum: { chainId: 1, label: "Ethereum", status: "supported" },
  base: { chainId: 8453, label: "Base", status: "planned" },
  arbitrum: { chainId: 42161, label: "Arbitrum", status: "planned" },
  optimism: { chainId: 10, label: "Optimism", status: "planned" },
  polygon: { chainId: 137, label: "Polygon", status: "planned" },
};

export const WHERE_CHEAPER_CHAIN_NAMES = Object.keys(WHERE_CHEAPER_CHAINS) as [
  string,
  ...string[],
];
