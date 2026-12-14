import { getAddress } from "viem";

/** ETH and WETH are the same collateral for a move that can wrap. cbBTC is not WBTC. */
export function canonicalSymbol(symbol: string): string {
  const normalized = symbol.trim().toUpperCase().replace(/₮/g, "T").replace(/\s+/g, "");
  if (normalized === "ETH") return "WETH";
  return normalized;
}

export function symbolsMatch(a: string, b: string): boolean {
  return canonicalSymbol(a) === canonicalSymbol(b);
}

export interface KnownToken {
  symbol: string;
  address: `0x${string}`;
  decimals: number;
}

function token(symbol: string, address: string, decimals: number): KnownToken {
  return { symbol, address: getAddress(address), decimals };
}

/**
 * Addresses used to filter Morpho and to price a hand-entered amount.
 * Spark and Compound discover their own listings from chain reads; a symbol
 * missing here is reported as uncovered rather than given a guessed address.
 */
export const ETHEREUM_TOKENS: Record<string, KnownToken> = {
  WETH: token("WETH", "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", 18),
  WBTC: token("WBTC", "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", 8),
  cbBTC: token("cbBTC", "0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf", 8),
  USDC: token("USDC", "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", 6),
  USDT: token("USDT", "0xdAC17F958D2ee523a2206206994597C13D831ec7", 6),
  DAI: token("DAI", "0x6B175474E89094C44Da98b954EedeAC495271d0F", 18),
  USDS: token("USDS", "0xdC035D45d973E3EC169d2276DDab16f1e407384F", 18),
  sUSDS: token("sUSDS", "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD", 18),
  GHO: token("GHO", "0x40D16FC0246aD3160Ccc09B8D0D3A2cD28aE6C2f", 18),
  wstETH: token("wstETH", "0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", 18),
  rETH: token("rETH", "0xae78736Cd615f374D3085123A210448E74Fc6393", 18),
  weETH: token("weETH", "0xCd5fE23C85820F7B72D0926FC9b05b43E359b7ee", 18),
};

const BY_ADDRESS = new Map(
  Object.values(ETHEREUM_TOKENS).map((entry) => [entry.address.toLowerCase(), entry])
);
const BY_SYMBOL = new Map(
  Object.values(ETHEREUM_TOKENS).map((entry) => [canonicalSymbol(entry.symbol), entry])
);

export function tokenBySymbol(symbol: string): KnownToken | null {
  return BY_SYMBOL.get(canonicalSymbol(symbol)) ?? null;
}

export function tokenByAddress(address: string): KnownToken | null {
  return BY_ADDRESS.get(address.toLowerCase()) ?? null;
}

export function assertAddress(input: string): `0x${string}` {
  const value = input.trim();
  if (!/^0x[a-fA-F0-9]{40}$/.test(value)) {
    throw new Error(`Invalid Ethereum address: ${input}`);
  }
  return getAddress(value);
}

export function unitsToNumber(value: bigint, decimals: number): number {
  if (decimals < 0 || decimals > 36) return Number.NaN;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const scale = 10n ** BigInt(decimals);
  const whole = abs / scale;
  const frac = abs % scale;
  if (whole > BigInt(Number.MAX_SAFE_INTEGER)) return Number.NaN;
  const fracNum = Number(frac) / Number(scale);
  const out = Number(whole) + fracNum;
  return negative ? -out : out;
}

/** Ray-scaled Maker RAD (1e45) to a human DAI amount. */
export function radToNumber(rad: bigint): number | null {
  const scale = 10n ** 45n;
  const whole = rad / scale;
  if (whole > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const frac = ((rad % scale) * 100n) / scale;
  return Number(whole) + Number(frac) / 100;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function formatPct(n: number): string {
  return `${round2(n).toFixed(2)}%`;
}

export function formatUsd(n: number): string {
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const digits = abs >= 100 ? 0 : 2;
  const rounded = digits === 0 ? Math.round(abs) : Math.round(abs * 100) / 100;
  const [whole, frac] = rounded.toFixed(digits).split(".");
  const withCommas = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${sign}$${withCommas}${frac ? `.${frac}` : ""}`;
}

export function finiteOrNull(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}
