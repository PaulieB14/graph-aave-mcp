/** Shared argument checks so bad input fails loudly instead of looking like empty data. */

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const TX_RE = /^0x[0-9a-fA-F]{64}$/;
const SYMBOL_RE = /^[\p{L}\p{N}][\p{L}\p{N}._+\-₮]{0,47}$/u;

export function requireAddress(input: string, label = "address"): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!ADDRESS_RE.test(raw)) {
    throw new Error(`Invalid ${label}: "${input}". Expected a 0x-prefixed 20-byte hex address.`);
  }
  return raw.toLowerCase();
}

export function optionalAddress(input: string | undefined, label = "address"): string | undefined {
  if (input == null || input === "") return undefined;
  return requireAddress(input, label);
}

export function requireTxHash(input: string, label = "txHash"): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!TX_RE.test(raw)) {
    throw new Error(`Invalid ${label}: "${input}". Expected a 0x-prefixed 32-byte transaction hash.`);
  }
  return raw.toLowerCase();
}

export function optionalTxHash(input: string | undefined, label = "txHash"): string | undefined {
  if (input == null || input === "") return undefined;
  return requireTxHash(input, label);
}

export function requireSymbol(input: string, label = "symbol"): string {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!SYMBOL_RE.test(raw)) {
    throw new Error(`Invalid ${label}: "${input}".`);
  }
  return raw;
}

/**
 * V2/V3 reserve ids from get_aave_reserves are underlying + pool, and both
 * halves keep their 0x prefix: 0x<40 hex>0x<40 hex>. Also accept a bare
 * 20-byte market address (Fantom) and the same ids without prefixes.
 */
export function requireReserveId(input: string): string {
  const raw = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (/^0x[0-9a-f]{40}0x[0-9a-f]{40}$/.test(raw)) return raw;
  if (/^0x[0-9a-f]{40}$/.test(raw) || /^0x[0-9a-f]{80}$/.test(raw)) return raw;
  if (/^[0-9a-f]{40}$/.test(raw) || /^[0-9a-f]{80}$/.test(raw)) return `0x${raw}`;
  if (/^[0-9a-f]{40}0x[0-9a-f]{40}$/.test(raw)) return `0x${raw}`;
  throw new Error(
    `Invalid reserveId: "${input}". Expected the reserve id from get_aave_reserves ` +
      `(underlying asset + pool address, both with 0x) or a market address.`
  );
}

export function symbolsEqual(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function looksLikeAddress(input: string): boolean {
  return ADDRESS_RE.test(input.trim());
}
