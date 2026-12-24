import { CHAINS, queryConfiguredChain, type ChainConfig } from "./subgraphs.js";
import { requireSymbol, symbolsEqual } from "./inputCheck.js";

export interface ResolvedReserve {
  id: string;
  symbol: string;
}

/** Resolve a caller symbol to the subgraph's exact symbol, case-insensitively. */
export async function resolveReserveSymbol(chain: string, symbol: string): Promise<ResolvedReserve> {
  const cfg = CHAINS[chain];
  if (!cfg) throw new Error(`Unknown chain: ${chain}`);
  const want = requireSymbol(symbol);
  if (cfg.isMessari) {
    const data = await queryConfiguredChain(
      cfg,
      `query($q: String!) { markets(where: { name_contains: $q }, first: 20) { id name inputToken { symbol } } }`,
      { q: want }
    ) as { markets?: Array<{ id: string; name: string; inputToken?: { symbol?: string } }> };
    const exact = (data.markets ?? []).filter((m) =>
      symbolsEqual(m.inputToken?.symbol ?? "", want) || symbolsEqual(m.name ?? "", want)
    );
    if (exact.length === 1) return { id: exact[0].id, symbol: exact[0].inputToken?.symbol ?? exact[0].name };
    if (exact.length > 1) {
      throw new Error(`Symbol "${want}" matches more than one Fantom market: ${exact.map((m) => m.name).join(", ")}.`);
    }
    throw new Error(`Unknown reserve symbol "${want}" on ${chain}.`);
  }

  const data = await queryConfiguredChain(
    cfg,
    `query($q: String!) { reserves(where: { symbol_contains_nocase: $q }, first: 25) { id symbol } }`,
    { q: want }
  ) as { reserves?: Array<{ id: string; symbol: string }> };
  const exact = (data.reserves ?? []).filter((r) => symbolsEqual(r.symbol, want));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) {
    throw new Error(
      `Symbol "${want}" matches more than one reserve on ${chain}: ${exact.map((r) => `${r.symbol} ${r.id}`).join(", ")}.`
    );
  }
  throw new Error(`Unknown reserve symbol "${want}" on ${chain}.`);
}

export async function canonicalSymbol(chain: string, symbol: string | undefined): Promise<string | undefined> {
  if (!symbol) return undefined;
  return (await resolveReserveSymbol(chain, symbol)).symbol;
}

export function chainConfig(chain: string): ChainConfig {
  const cfg = CHAINS[chain];
  if (!cfg) throw new Error(`Unknown chain: ${chain}`);
  return cfg;
}
