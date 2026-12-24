import { CHAINS, queryConfiguredChain, type ChainConfig } from "./subgraphs.js";
import { requireSymbol, symbolsEqual } from "./inputCheck.js";

export interface ResolvedReserve {
  id: string;
  symbol: string;
  underlyingAsset?: string;
}

const POLYGON_NATIVE = new Set(["wmatic", "wpol"]);

export function symbolAliases(chain: string, symbol: string): string[] {
  const want = symbol.trim();
  if ((chain === "polygon" || chain === "polygon-v2") && POLYGON_NATIVE.has(want.toLowerCase())) {
    return ["WMATIC", "WPOL"];
  }
  return [want];
}

export function reserveSymbolMatches(chain: string, reserveSymbol: string, want: string): boolean {
  return symbolAliases(chain, want).some((alias) => symbolsEqual(reserveSymbol, alias));
}

export function closeSymbolMatches(rows: Array<{ symbol: string }>, want: string): string[] {
  const needle = want.trim().toLowerCase();
  const hits = rows
    .map((row) => row.symbol)
    .filter((symbol) => {
      const hay = symbol.toLowerCase();
      return hay !== needle && (hay.includes(needle) || needle.includes(hay));
    });
  return [...new Set(hits)].slice(0, 8);
}

function unknownSymbolError(chain: string, want: string, rows: Array<{ symbol: string }>): Error {
  const close = closeSymbolMatches(rows, want);
  const hint = close.length ? ` Close matches: ${close.join(", ")}.` : "";
  return new Error(`Unknown reserve symbol "${want}" on ${chain}.${hint}`);
}

/** All exact case-insensitive matches. Duplicate symbols such as USDC are kept. */
export async function resolveReserveSymbols(chain: string, symbol: string): Promise<ResolvedReserve[]> {
  const cfg = CHAINS[chain];
  if (!cfg) throw new Error(`Unknown chain: ${chain}`);
  const want = requireSymbol(symbol);
  if (cfg.isMessari) {
    const data = await queryConfiguredChain(
      cfg,
      `query { markets(first: 1000) { id name inputToken { symbol } } }`
    ) as { markets?: Array<{ id: string; name: string; inputToken?: { symbol?: string } }> };
    const rows = (data.markets ?? []).map((m) => ({
      id: m.id,
      symbol: m.inputToken?.symbol ?? m.name,
    }));
    const exact = rows.filter((row) => reserveSymbolMatches(chain, row.symbol, want) || symbolsEqual(row.symbol, want));
    if (exact.length) return exact;
    throw unknownSymbolError(chain, want, rows);
  }

  const data = await queryConfiguredChain(
    cfg,
    `query { reserves(first: 1000) { id symbol underlyingAsset } }`
  ) as { reserves?: Array<{ id: string; symbol: string; underlyingAsset?: string }> };
  const rows = data.reserves ?? [];
  const exact = rows.filter((row) => reserveSymbolMatches(chain, row.symbol, want));
  if (exact.length) return exact;
  throw unknownSymbolError(chain, want, rows);
}

export async function resolveReserveSymbol(chain: string, symbol: string): Promise<ResolvedReserve> {
  const matches = await resolveReserveSymbols(chain, symbol);
  return matches[0];
}

export async function canonicalSymbol(chain: string, symbol: string | undefined): Promise<string | undefined> {
  if (!symbol) return undefined;
  return (await resolveReserveSymbol(chain, symbol)).symbol;
}

export async function reserveIdsForSymbol(chain: string, symbol: string | undefined): Promise<string[] | undefined> {
  if (!symbol) return undefined;
  return (await resolveReserveSymbols(chain, symbol)).map((row) => row.id);
}

export function chainConfig(chain: string): ChainConfig {
  const cfg = CHAINS[chain];
  if (!cfg) throw new Error(`Unknown chain: ${chain}`);
  return cfg;
}
