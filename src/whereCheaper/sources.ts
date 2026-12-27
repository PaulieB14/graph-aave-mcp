/**
 * Live Ethereum reads for the where-cheaper comparison.
 *
 * Aave V3 Core prefers the existing subgraph when GRAPH_API_KEY is set, and
 * falls back to the public Aave V3 API. Spark, Compound, and Maker subgraphs
 * on The Graph were stale or unused, so those rates are read from contracts.
 * Morpho, Fluid, and Liquity V2 come from their public read-only APIs.
 * A missing field stays null. Callers must not fill it in.
 */

import {
  AaveV3Ethereum,
  AaveV3EthereumEtherFi,
  AaveV3EthereumHorizon,
  AaveV3EthereumLido,
} from "@aave-dao/aave-address-book";
import { erc20Abi, parseAbi, type Address } from "viem";
import { queryChain } from "../graphClient.js";
import { rayToApyNumber, SECONDS_PER_YEAR } from "../rates.js";
import { rpcClient } from "../rpcClient.js";
import { CHAINS } from "../subgraphs.js";
import { getLiveUserAccountData } from "../viewContracts.js";
import {
  assertAddress,
  canonicalSymbol,
  finiteOrNull,
  radToNumber,
  round2,
  symbolsMatch,
  tokenByAddress,
  tokenBySymbol,
  unitsToNumber,
} from "./tokens.js";
import type {
  CollateralParam,
  MarketQuote,
  ManualLeg,
  PositionLeg,
  PositionSnapshot,
  SourceReport,
  WhereCheaperInput,
} from "./types.js";

const SOURCE_TIMEOUT_MS = 18_000;
const AAVE_V3_API = process.env.AAVE_V3_API_URL?.trim() || "https://api.v3.aave.com/graphql";
const AAVE_V4_API = process.env.AAVE_V4_API_URL?.trim() || "https://api.v4.aave.com/graphql";
const MORPHO_API = "https://api.morpho.org/graphql";
const FLUID_VAULTS = "https://api.fluid.instadapp.io/v2/borrowing/1/vaults";
const FLUID_LEND = "https://api.fluid.instadapp.io/v2/lending/1/tokens";
const LIQUITY_STATS = "https://api.liquity.org/v2/ethereum.json";

const SPARK_DATA_PROVIDER = "0xFc21d6d146E6086B8359705C8b28512a983db0cb" as Address;
const SPARK_ORACLE = "0x8105f69D9C41644c6A0803fDA7D03Aa70996cFD9" as Address;
const MAKER_VAT = "0x35D1b3F3D7966A1DFe207aa4514C12a259A0492B" as Address;
const MAKER_JUG = "0x19c0976f590D67707E62397C87829d896Dc0f1F1" as Address;
const MAKER_SPOT = "0x65C79fcB50Ca1594B025960e539eD7A9a6D434A3" as Address;
const SUSDS = "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD" as Address;

const COMETS = [
  "0xc3d688B66703497DAA19211EEdff47f25384cdc3",
  "0xA17581A9E3356d9A858b789D68B4d866e593aE94",
  "0x3Afdc9BCA9213A35503b077a6072F3D0d5AB0840",
  "0x3D0bb1ccaB520A66e607822fC55BC921738fAFE3",
] as Address[];

const MAKER_ILKS: { name: string; collateral: string }[] = [
  { name: "ETH-A", collateral: "WETH" },
  { name: "ETH-B", collateral: "WETH" },
  { name: "ETH-C", collateral: "WETH" },
  { name: "WBTC-A", collateral: "WBTC" },
  { name: "WBTC-B", collateral: "WBTC" },
  { name: "WBTC-C", collateral: "WBTC" },
  { name: "WSTETH-A", collateral: "wstETH" },
  { name: "WSTETH-B", collateral: "wstETH" },
  { name: "RETH-A", collateral: "rETH" },
];

const DATA_PROVIDER_ABI = parseAbi([
  "function getAllReservesTokens() view returns ((string symbol, address tokenAddress)[])",
  "function getReserveData(address asset) view returns (uint256 unbacked, uint256 accruedToTreasuryScaled, uint256 totalAToken, uint256 totalStableDebt, uint256 totalVariableDebt, uint256 liquidityRate, uint256 variableBorrowRate, uint256 stableBorrowRate, uint256 averageStableBorrowRate, uint256 liquidityIndex, uint256 variableBorrowIndex, uint40 lastUpdateTimestamp)",
  "function getReserveConfigurationData(address asset) view returns (uint256 decimals, uint256 ltv, uint256 liquidationThreshold, uint256 liquidationBonus, uint256 reserveFactor, bool usageAsCollateralEnabled, bool borrowingEnabled, bool stableBorrowRateEnabled, bool isActive, bool isFrozen)",
]);

const ORACLE_ABI = parseAbi(["function getAssetPrice(address asset) view returns (uint256)"]);

const COMET_ABI = parseAbi([
  "function baseToken() view returns (address)",
  "function baseTokenPriceFeed() view returns (address)",
  "function decimals() view returns (uint8)",
  "function numAssets() view returns (uint8)",
  "function getUtilization() view returns (uint256)",
  "function getBorrowRate(uint256 utilization) view returns (uint64)",
  "function getSupplyRate(uint256 utilization) view returns (uint64)",
  "function totalSupply() view returns (uint256)",
  "function totalBorrow() view returns (uint256)",
  "function getPrice(address priceFeed) view returns (uint256)",
  "function getAssetInfo(uint8 i) view returns (uint8 offset, address asset, address priceFeed, uint64 scale, uint64 borrowCollateralFactor, uint64 liquidateCollateralFactor, uint64 liquidationFactor, uint128 supplyCap)",
  "function totalsCollateral(address asset) view returns (uint128 totalSupplyAsset, uint128 reserved)",
]);

const ILK_ABI = parseAbi([
  "function ilks(bytes32) view returns (uint256 Art, uint256 rate, uint256 spot, uint256 line, uint256 dust)",
]);
const JUG_ABI = parseAbi(["function ilks(bytes32) view returns (uint256 duty, uint256 rho)"]);
const SPOT_ABI = parseAbi(["function ilks(bytes32) view returns (address pip, uint256 mat)"]);
const SSR_ABI = parseAbi(["function ssr() view returns (uint256)"]);

interface AaveMarketRef {
  apiName: string;
  label: string;
  provider: Address;
  baseline: boolean;
  note: string | null;
  permissioned: boolean;
}

const AAVE_MARKETS: AaveMarketRef[] = [
  {
    apiName: "AaveV3Ethereum",
    label: "Ethereum Core",
    provider: AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
    baseline: true,
    note: null,
    permissioned: false,
  },
  {
    apiName: "AaveV3EthereumLido",
    label: "Ethereum Lido",
    provider: AaveV3EthereumLido.AAVE_PROTOCOL_DATA_PROVIDER,
    baseline: false,
    note: "Lido restricts collateral to Lido staking assets (wstETH).",
    permissioned: false,
  },
  {
    apiName: "AaveV3EthereumEtherFi",
    label: "Ethereum EtherFi",
    provider: AaveV3EthereumEtherFi.AAVE_PROTOCOL_DATA_PROVIDER,
    baseline: false,
    note: "EtherFi restricts collateral to EtherFi assets (weETH and related).",
    permissioned: false,
  },
  {
    apiName: "AaveV3EthereumHorizon",
    label: "Ethereum Horizon",
    provider: AaveV3EthereumHorizon.AAVE_PROTOCOL_DATA_PROVIDER,
    baseline: false,
    note: "Horizon is a permissioned institutional market.",
    permissioned: true,
  },
];

export interface LoadedMarkets {
  position: PositionSnapshot;
  quotes: MarketQuote[];
  reports: SourceReport[];
  notes: string[];
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

async function postJson(url: string, body: unknown, label: string): Promise<unknown> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}`);
  const json = (await response.json()) as { data?: unknown; errors?: Array<{ message?: string }> };
  if (json.errors?.length) {
    throw new Error(`${label}: ${json.errors.map((err) => err.message ?? "error").join("; ")}`);
  }
  return json.data;
}

async function getJson(url: string, label: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(SOURCE_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}`);
  return response.json();
}

function fractionToPct(value: number | null): number | null {
  if (value == null || !Number.isFinite(value) || value < 0 || value > 3) return null;
  return value * 100;
}

function perSecondToApyPct(perSecond: number): number | null {
  if (!Number.isFinite(perSecond) || perSecond <= 0 || perSecond > 1e-6) return null;
  const apy = (Math.pow(1 + perSecond, SECONDS_PER_YEAR) - 1) * 100;
  return Number.isFinite(apy) && apy < 1000 ? apy : null;
}

function rayApy(raw: bigint | null): number | null {
  if (raw == null || raw <= 0n) return null;
  const apy = rayToApyNumber(raw.toString());
  return Number.isFinite(apy) && apy < 1000 ? apy : null;
}

/** Chainlink-style 8-decimal prices, or 18-decimal prices above 1e15. */
export function oracleToUsd(price: bigint): number | null {
  if (price <= 0n) return null;
  const n = Number(price);
  if (!Number.isFinite(n)) return null;
  return n >= 1e15 ? n / 1e18 : n / 1e8;
}

/**
 * Overlay live AaveOracle USD prices onto a position. Subgraph `priceInEth`
 * is an oracle snapshot and can lag by a wide margin (cbBTC has printed
 * ~$104k on the Ethereum subgraph while the oracle was ~$50k).
 */
export function applyLiveOraclePrices(
  position: PositionSnapshot,
  prices: Map<string, number>
): PositionSnapshot {
  const reprice = (row: PositionLeg): PositionLeg => {
    const price = prices.get(canonicalSymbol(row.symbol));
    if (price == null || !Number.isFinite(price) || price <= 0) return row;
    return { ...row, amountUsd: row.amount * price };
  };
  const collateral = position.collateral.map(reprice);
  const debt = position.debt.map(reprice);
  return {
    ...position,
    collateral,
    debt,
    collateralUsd: sumUsd(collateral.filter((row) => row.collateralEnabled)),
    debtUsd: sumUsd(debt),
  };
}

function ilkId(name: string): `0x${string}` {
  const hex = Buffer.from(name, "utf8").toString("hex").padEnd(64, "0");
  return `0x${hex}`;
}

function asTuple(value: unknown): readonly bigint[] | null {
  return Array.isArray(value) ? (value as readonly bigint[]) : null;
}

function leg(partial: PositionLeg): PositionLeg {
  return partial;
}

export async function loadWhereCheaper(input: WhereCheaperInput): Promise<LoadedMarkets> {
  const reports: SourceReport[] = [];
  const notes: string[] = [];
  const user = input.userAddress ? assertAddress(input.userAddress) : null;
  const position = user
    ? await loadWalletPosition(user, reports, notes)
    : await loadManualPosition(input.collateral ?? [], input.debt ?? [], reports);

  const quoteJobs: Array<Promise<MarketQuote[]>> = [
    loadAaveV3Quotes(position).then((out) => {
      reports.push(out.report);
      return out.quotes;
    }).catch((error: unknown) => {
      reports.push({
        protocol: "Aave V3 markets",
        source: AAVE_V3_API,
        status: "unavailable",
        detail: error instanceof Error ? error.message : String(error),
      });
      return [];
    }),
    settle("Aave V4", AAVE_V4_API, () => loadAaveV4(position), reports),
    settle("Spark", `Ethereum RPC ${SPARK_DATA_PROVIDER}`, () => loadSpark(position), reports),
    settle("Compound v3", "Ethereum RPC Comet getBorrowRate / getAssetInfo", () => loadCompound(position), reports),
    settle("Morpho", MORPHO_API, () => loadMorpho(position), reports),
    settle("Fluid", FLUID_VAULTS, () => loadFluid(position), reports),
    settle("Liquity V2", LIQUITY_STATS, () => loadLiquity(position), reports),
    settle("Maker", `Ethereum RPC vat ${MAKER_VAT}`, () => loadMaker(position), reports),
    settle("Sky", `Ethereum RPC sUSDS ${SUSDS}`, () => loadSky(), reports),
  ];

  const settled = await Promise.all(quoteJobs);
  return { position, quotes: settled.flat(), reports, notes };
}

async function settle(
  protocol: string,
  source: string,
  fn: () => Promise<MarketQuote[]>,
  reports: SourceReport[]
): Promise<MarketQuote[]> {
  try {
    const quotes = await withTimeout(fn(), SOURCE_TIMEOUT_MS, protocol);
    reports.push({
      protocol,
      source,
      status: "ok",
      detail: quotes.length === 0 ? "No market matched this position." : `${quotes.length} market row(s).`,
    });
    return quotes;
  } catch (error) {
    reports.push({
      protocol,
      source,
      status: "unavailable",
      detail: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

async function loadWalletPosition(
  user: Address,
  reports: SourceReport[],
  notes: string[]
): Promise<PositionSnapshot> {
  let position: PositionSnapshot | null = null;
  if (process.env.GRAPH_API_KEY) {
    try {
      position = await withTimeout(positionFromSubgraph(user), SOURCE_TIMEOUT_MS, "Aave V3 subgraph");
      reports.push({
        protocol: "Aave V3",
        source: `The Graph deployment ${CHAINS.ethereum.subgraphId}`,
        status: "ok",
        detail: "Position and Core rates read from the Aave V3 Ethereum subgraph.",
      });
    } catch (error) {
      notes.push(
        `Aave subgraph read failed (${error instanceof Error ? error.message : String(error)}). Falling back to the public Aave V3 API.`
      );
    }
  } else {
    notes.push("GRAPH_API_KEY is unset. The Aave V3 position and Core rates came from the public Aave API, not the subgraph.");
  }

  if (!position) {
    position = await withTimeout(positionFromApi(user), SOURCE_TIMEOUT_MS, "Aave V3 API");
    reports.push({
      protocol: "Aave V3",
      source: AAVE_V3_API,
      status: "ok",
      detail: "Position balances and APYs read from the public Aave V3 API for Ethereum Core.",
    });
  }

  try {
    const live = await withTimeout(getLiveUserAccountData("ethereum", user), 12_000, "Aave Pool.getUserAccountData");
    const data = live.data as { healthFactorHuman?: string };
    const hf = data.healthFactorHuman && data.healthFactorHuman !== "infinity" ? Number(data.healthFactorHuman) : null;
    if (hf != null && Number.isFinite(hf)) {
      position.healthFactor = hf;
      position.healthFactorSource = "Aave V3 Pool.getUserAccountData";
    }
  } catch (error) {
    notes.push(
      `Live health factor was not read (${error instanceof Error ? error.message : String(error)}).`
    );
  }

  if (position.collateral.length === 0 && position.debt.length === 0) {
    throw new Error(`No Aave V3 Ethereum Core position for ${user}.`);
  }

  try {
    const priced = await withTimeout(
      repricePositionFromOracle(position),
      12_000,
      "Aave V3 Oracle.getAssetPrice"
    );
    if (priced.repriced) {
      position = priced.position;
      notes.push("Collateral and debt USD values use the live Aave V3 oracle, not the subgraph price snapshot.");
    } else {
      notes.push("Live Aave V3 oracle prices were unavailable. USD values are from the position source.");
    }
  } catch (error) {
    notes.push(
      `Live Aave V3 oracle prices were not read (${error instanceof Error ? error.message : String(error)}). USD values are from the position source.`
    );
  }

  return position;
}

async function resolveReserveAddresses(symbols: string[]): Promise<Map<string, Address>> {
  const out = new Map<string, Address>();
  for (const symbol of symbols) {
    const known = tokenBySymbol(symbol);
    if (known) out.set(canonicalSymbol(symbol), known.address);
  }
  const missing = uniqueSymbols(symbols).filter((symbol) => !out.has(canonicalSymbol(symbol)));
  if (missing.length === 0) return out;
  try {
    const client = rpcClient("ethereum");
    const listed = await client.readContract({
      address: AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
      abi: DATA_PROVIDER_ABI,
      functionName: "getAllReservesTokens",
    });
    for (const row of listed) {
      const key = canonicalSymbol(row.symbol);
      if (!out.has(key)) out.set(key, row.tokenAddress);
    }
  } catch {
    // Known tokens still price. Unknown symbols keep the source USD value.
  }
  return out;
}

async function repricePositionFromOracle(
  position: PositionSnapshot
): Promise<{ position: PositionSnapshot; repriced: boolean }> {
  const symbols = positionSymbols(position);
  const addresses = await resolveReserveAddresses(symbols);
  const wanted = uniqueSymbols(symbols)
    .map((symbol) => ({ symbol, address: addresses.get(canonicalSymbol(symbol)) }))
    .filter((row): row is { symbol: string; address: Address } => row.address != null);
  if (wanted.length === 0) return { position, repriced: false };

  const client = rpcClient("ethereum");
  const rows = await client.multicall({
    allowFailure: true,
    contracts: wanted.map((row) => ({
      address: AaveV3Ethereum.ORACLE,
      abi: ORACLE_ABI,
      functionName: "getAssetPrice" as const,
      args: [row.address] as const,
    })),
  });
  const prices = new Map<string, number>();
  wanted.forEach((row, index) => {
    const result = rows[index]?.status === "success" ? rows[index].result : null;
    const usd = typeof result === "bigint" ? oracleToUsd(result) : null;
    if (usd != null) prices.set(canonicalSymbol(row.symbol), usd);
  });
  if (prices.size === 0) return { position, repriced: false };
  return { position: applyLiveOraclePrices(position, prices), repriced: true };
}

async function positionFromSubgraph(user: Address): Promise<PositionSnapshot> {
  const query = `{
    userReserves(where: { user: "${user.toLowerCase()}" }, first: 100) {
      reserve {
        symbol
        decimals
        underlyingAsset
        liquidityRate
        variableBorrowRate
        baseLTVasCollateral
        reserveLiquidationThreshold
        price { priceInEth }
      }
      currentATokenBalance
      currentTotalDebt
      usageAsCollateralEnabledOnUser
    }
  }`;
  const data = (await queryChain(CHAINS.ethereum.subgraphId, query)) as {
    userReserves?: Array<{
      reserve: {
        symbol: string;
        decimals: number;
        underlyingAsset?: string;
        liquidityRate: string;
        variableBorrowRate: string;
        baseLTVasCollateral: string;
        reserveLiquidationThreshold: string;
        price?: { priceInEth?: string };
      };
      currentATokenBalance: string;
      currentTotalDebt: string;
      usageAsCollateralEnabledOnUser: boolean;
    }>;
  };
  const collateral: PositionLeg[] = [];
  const debt: PositionLeg[] = [];
  for (const row of data.userReserves ?? []) {
    const decimals = row.reserve.decimals;
    const price = Number(row.reserve.price?.priceInEth ?? 0) / 1e8;
    const supplied = Number(row.currentATokenBalance) / 10 ** decimals;
    const borrowed = Number(row.currentTotalDebt) / 10 ** decimals;
    const priceUsd = Number.isFinite(price) && price > 0 ? price : null;
    if (supplied > 1e-12) {
      collateral.push(leg({
        symbol: row.reserve.symbol,
        amount: supplied,
        amountUsd: priceUsd == null ? null : supplied * priceUsd,
        apyPct: rayToApyNumber(row.reserve.liquidityRate),
        maxLtv: Number(row.reserve.baseLTVasCollateral) / 10000,
        liquidationThreshold: Number(row.reserve.reserveLiquidationThreshold) / 10000,
        collateralEnabled: row.usageAsCollateralEnabledOnUser,
      }));
    }
    if (borrowed > 1e-12) {
      debt.push(leg({
        symbol: row.reserve.symbol,
        amount: borrowed,
        amountUsd: priceUsd == null ? null : borrowed * priceUsd,
        apyPct: rayToApyNumber(row.reserve.variableBorrowRate),
        maxLtv: null,
        liquidationThreshold: null,
        collateralEnabled: false,
      }));
    }
  }
  return snapshot(user, collateral, debt, `The Graph deployment ${CHAINS.ethereum.subgraphId}`);
}

async function positionFromApi(user: Address): Promise<PositionSnapshot> {
  const pool = AaveV3Ethereum.POOL;
  const data = (await postJson(
    AAVE_V3_API,
    {
      query: `{
        userSupplies(request: { user: "${user}", markets: [{ chainId: 1, address: "${pool}" }] }) {
          currency { symbol address }
          balance { amount { value } usd }
          isCollateral
          apy { value }
        }
        userBorrows(request: { user: "${user}", markets: [{ chainId: 1, address: "${pool}" }] }) {
          currency { symbol address }
          debt { amount { value } usd }
          apy { value }
        }
      }`,
    },
    "Aave V3 API"
  )) as {
    userSupplies?: Array<{
      currency?: { symbol?: string };
      balance?: { amount?: { value?: string }; usd?: string };
      isCollateral?: boolean;
      apy?: { value?: string };
    }>;
    userBorrows?: Array<{
      currency?: { symbol?: string };
      debt?: { amount?: { value?: string }; usd?: string };
      apy?: { value?: string };
    }>;
  };

  const symbols = [
    ...(data.userSupplies ?? []).map((row) => row.currency?.symbol),
    ...(data.userBorrows ?? []).map((row) => row.currency?.symbol),
  ].filter((symbol): symbol is string => Boolean(symbol));
  const risk = await readAaveRisk(AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER, symbols);

  const collateral: PositionLeg[] = [];
  for (const row of data.userSupplies ?? []) {
    const symbol = row.currency?.symbol;
    const amount = finiteOrNull(row.balance?.amount?.value);
    if (!symbol || amount == null || amount <= 0) continue;
    const config = risk.get(canonicalSymbol(symbol));
    collateral.push(leg({
      symbol,
      amount,
      amountUsd: finiteOrNull(row.balance?.usd),
      apyPct: fractionToPct(finiteOrNull(row.apy?.value)),
      maxLtv: config?.maxLtv ?? null,
      liquidationThreshold: config?.liquidationThreshold ?? null,
      collateralEnabled: row.isCollateral !== false,
    }));
  }
  const debt: PositionLeg[] = [];
  for (const row of data.userBorrows ?? []) {
    const symbol = row.currency?.symbol;
    const amount = finiteOrNull(row.debt?.amount?.value);
    if (!symbol || amount == null || amount <= 0) continue;
    debt.push(leg({
      symbol,
      amount,
      amountUsd: finiteOrNull(row.debt?.usd),
      apyPct: fractionToPct(finiteOrNull(row.apy?.value)),
      maxLtv: null,
      liquidationThreshold: null,
      collateralEnabled: false,
    }));
  }
  return snapshot(user, collateral, debt, AAVE_V3_API);
}

async function loadManualPosition(
  collateralIn: ManualLeg[],
  debtIn: ManualLeg[],
  reports: SourceReport[]
): Promise<PositionSnapshot> {
  if (collateralIn.length === 0 || debtIn.length === 0) {
    throw new Error("Pass a userAddress, or both collateral and debt legs.");
  }
  const symbols = [...collateralIn, ...debtIn].map((row) => row.symbol);
  const prices = new Map<string, number>();
  try {
    const client = rpcClient("ethereum");
    const known = symbols
      .map((symbol) => ({ symbol, token: tokenBySymbol(symbol) }))
      .filter((row): row is { symbol: string; token: NonNullable<ReturnType<typeof tokenBySymbol>> } => row.token != null);
    if (known.length > 0) {
      const rows = await client.multicall({
        allowFailure: true,
        contracts: known.map((row) => ({
          address: AaveV3Ethereum.ORACLE,
          abi: ORACLE_ABI,
          functionName: "getAssetPrice" as const,
          args: [row.token.address] as const,
        })),
      });
      known.forEach((row, index) => {
        const result = rows[index]?.status === "success" ? rows[index].result : null;
        const usd = typeof result === "bigint" ? oracleToUsd(result) : null;
        if (usd != null) prices.set(canonicalSymbol(row.symbol), usd);
      });
    }
  } catch {
    // Manual USD overrides still work. Missing prices stay null.
  }

  const coreRates = await aaveCoreRates(symbols);
  const risk = await readAaveRisk(
    AaveV3Ethereum.AAVE_PROTOCOL_DATA_PROVIDER,
    symbols
  ).catch(() => new Map<string, RiskConfig>());

  const toLeg = (row: ManualLeg, side: "supply" | "borrow"): PositionLeg => {
    const symbol = canonicalSymbol(row.symbol);
    const price = prices.get(symbol) ?? null;
    const amountUsd = row.amountUsd ?? (price == null ? null : row.amount * price);
    const rates = coreRates.get(symbol);
    const config = risk.get(symbol);
    return leg({
      symbol: row.symbol,
      amount: row.amount,
      amountUsd,
      apyPct: side === "supply" ? rates?.supplyApyPct ?? null : rates?.borrowApyPct ?? null,
      maxLtv: side === "supply" ? config?.maxLtv ?? null : null,
      liquidationThreshold: side === "supply" ? config?.liquidationThreshold ?? null : null,
      collateralEnabled: side === "supply",
    });
  };

  reports.push({
    protocol: "Aave V3",
    source: AAVE_V3_API,
    status: "ok",
    detail: "No wallet was passed. The baseline is Aave V3 Ethereum Core rates for the assets you named.",
  });
  return snapshot(null, collateralIn.map((row) => toLeg(row, "supply")), debtIn.map((row) => toLeg(row, "borrow")), AAVE_V3_API);
}

function snapshot(
  user: Address | null,
  collateral: PositionLeg[],
  debt: PositionLeg[],
  source: string
): PositionSnapshot {
  const collateralUsd = sumUsd(collateral.filter((row) => row.collateralEnabled));
  const debtUsd = sumUsd(debt);
  return {
    chainId: 1,
    protocol: "Aave V3",
    market: "Ethereum Core",
    source,
    user,
    collateral,
    debt,
    healthFactor: null,
    healthFactorSource: null,
    collateralUsd,
    debtUsd,
  };
}

function sumUsd(legs: PositionLeg[]): number | null {
  if (legs.length === 0) return 0;
  let total = 0;
  for (const row of legs) {
    if (row.amountUsd == null) return null;
    total += row.amountUsd;
  }
  return total;
}

interface RiskConfig {
  maxLtv: number | null;
  liquidationThreshold: number | null;
  borrowingEnabled: boolean;
  collateralEnabled: boolean;
  active: boolean;
  frozen: boolean;
  decimals: number;
}

async function readAaveRisk(provider: Address, symbols: string[]): Promise<Map<string, RiskConfig>> {
  const wanted = uniqueSymbols(symbols)
    .map((symbol) => ({ symbol, token: tokenBySymbol(symbol) }))
    .filter((row): row is { symbol: string; token: NonNullable<ReturnType<typeof tokenBySymbol>> } => row.token != null);
  const out = new Map<string, RiskConfig>();
  if (wanted.length === 0) return out;
  const client = rpcClient("ethereum");
  const rows = await client.multicall({
    allowFailure: true,
    contracts: wanted.map((row) => ({
      address: provider,
      abi: DATA_PROVIDER_ABI,
      functionName: "getReserveConfigurationData" as const,
      args: [row.token.address] as const,
    })),
  });
  wanted.forEach((row, index) => {
    const result = rows[index]?.status === "success" ? rows[index].result : null;
    if (!Array.isArray(result)) return;
    const ltv = Number(result[1]);
    const threshold = Number(result[2]);
    const active = Boolean(result[8]);
    if (!active && ltv === 0 && threshold === 0) return;
    out.set(canonicalSymbol(row.symbol), {
      decimals: Number(result[0]),
      maxLtv: ltv > 0 ? ltv / 10000 : 0,
      liquidationThreshold: threshold > 0 ? threshold / 10000 : 0,
      borrowingEnabled: Boolean(result[6]),
      collateralEnabled: Boolean(result[5]) && ltv > 0,
      active,
      frozen: Boolean(result[9]),
    });
  });
  return out;
}

interface CoreRate {
  borrowApyPct: number | null;
  supplyApyPct: number | null;
  liquidityUsd: number | null;
  borrowable: boolean;
}

async function aaveCoreRates(symbols: string[]): Promise<Map<string, CoreRate>> {
  const markets = await aaveEthereumMarkets();
  const core = markets.find((market) => market.name === "AaveV3Ethereum");
  const out = new Map<string, CoreRate>();
  const wanted = new Set(symbols.map(canonicalSymbol));
  for (const reserve of core?.reserves ?? []) {
    const symbol = reserve.underlyingToken?.symbol;
    if (!symbol || !wanted.has(canonicalSymbol(symbol))) continue;
    out.set(canonicalSymbol(symbol), rateFromReserve(reserve));
  }
  return out;
}

function rateFromReserve(reserve: AaveApiReserve): CoreRate {
  return {
    borrowApyPct: fractionToPct(finiteOrNull(reserve.borrowInfo?.apy?.value)),
    supplyApyPct: fractionToPct(finiteOrNull(reserve.supplyInfo?.apy?.value)),
    liquidityUsd: finiteOrNull(reserve.borrowInfo?.availableLiquidity?.usd),
    borrowable: reserve.borrowInfo?.borrowingState === "ENABLED" && !reserve.isFrozen && !reserve.isPaused,
  };
}

interface AaveApiReserve {
  underlyingToken?: { symbol?: string | null; address?: string | null } | null;
  isFrozen?: boolean | null;
  isPaused?: boolean | null;
  supplyInfo?: { apy?: { value?: string | null } | null } | null;
  borrowInfo?: {
    apy?: { value?: string | null } | null;
    availableLiquidity?: { usd?: string | number | null } | null;
    borrowingState?: string | null;
  } | null;
}

interface AaveApiMarket {
  name?: string | null;
  reserves?: AaveApiReserve[] | null;
}

async function aaveEthereumMarkets(): Promise<AaveApiMarket[]> {
  const data = (await postJson(
    AAVE_V3_API,
    {
      query: `{
        markets(request: { chainIds: [1] }) {
          name
          reserves {
            underlyingToken { symbol address }
            isFrozen
            isPaused
            supplyInfo { apy { value } }
            borrowInfo {
              apy { value }
              availableLiquidity { usd }
              borrowingState
            }
          }
        }
      }`,
    },
    "Aave V3 API"
  )) as { markets?: AaveApiMarket[] };
  return data.markets ?? [];
}

async function loadAaveV3Quotes(position: PositionSnapshot): Promise<{ quotes: MarketQuote[]; report: SourceReport }> {
  const markets = await aaveEthereumMarkets();
  const symbols = positionSymbols(position);
  const quotes: MarketQuote[] = [];
  for (const ref of AAVE_MARKETS) {
    const market = markets.find((row) => row.name === ref.apiName);
    if (!market) continue;
    let risk = new Map<string, RiskConfig>();
    try {
      risk = await readAaveRisk(ref.provider, symbols);
    } catch {
      risk = new Map();
    }
    for (const debtSymbol of debtSymbols(position)) {
      const reserve = (market.reserves ?? []).find((row) => symbolsMatch(row.underlyingToken?.symbol ?? "", debtSymbol));
      if (!reserve) continue;
      const rates = rateFromReserve(reserve);
      const collateral = collateralParams(symbols, risk, (symbol) => {
        const supply = (market.reserves ?? []).find((row) => symbolsMatch(row.underlyingToken?.symbol ?? "", symbol));
        return fractionToPct(finiteOrNull(supply?.supplyInfo?.apy?.value));
      });
      quotes.push({
        id: `aave-v3:${ref.apiName}:${canonicalSymbol(debtSymbol)}`,
        protocol: "Aave V3",
        market: ref.label,
        source: `${AAVE_V3_API} plus ${ref.provider} for LTV`,
        chainId: 1,
        kind: "borrow-market",
        debtSymbol,
        collateral,
        borrowApyPct: rates.borrowable ? rates.borrowApyPct : null,
        supplySymbol: null,
        supplyApyPct: null,
        availableLiquidityUsd: rates.liquidityUsd,
        rateKind: "protocol-apy",
        openToUser: !ref.permissioned && rates.borrowable,
        isBaseline: ref.baseline,
        notes: [ref.note, rates.borrowable ? null : "Borrowing is not enabled on this reserve."].filter(
          (note): note is string => Boolean(note)
        ),
      });
    }
  }
  return {
    quotes,
    report: {
      protocol: "Aave V3 markets",
      source: AAVE_V3_API,
      status: quotes.length > 0 ? "ok" : "partial",
      detail: "Ethereum Core, Lido, EtherFi, and Horizon. LTV and liquidation threshold come from each market's ProtocolDataProvider.",
    },
  };
}

function collateralParams(
  symbols: string[],
  risk: Map<string, RiskConfig>,
  supplyApy: (symbol: string) => number | null
): CollateralParam[] {
  const out: CollateralParam[] = [];
  for (const symbol of symbols) {
    const config = risk.get(canonicalSymbol(symbol));
    if (!config?.collateralEnabled) continue;
    out.push({
      symbol,
      maxLtv: config.maxLtv,
      liquidationThreshold: config.liquidationThreshold,
      supplyApyPct: supplyApy(symbol),
    });
  }
  return out;
}

async function loadAaveV4(position: PositionSnapshot): Promise<MarketQuote[]> {
  const data = (await postJson(
    AAVE_V4_API,
    {
      query: `{
        reserves(request: { query: { chainIds: [1] }, filter: ALL }) {
          spoke { name }
          asset { underlying { info { symbol } } }
          summary {
            borrowApy { value }
            supplyApy { value }
            borrowed { exchange { value } }
            supplied { exchange { value } }
          }
          canBorrow
          canUseAsCollateral
        }
      }`,
    },
    "Aave V4 API"
  )) as {
    reserves?: Array<{
      spoke?: { name?: string | null } | null;
      asset?: { underlying?: { info?: { symbol?: string | null } | null } | null } | null;
      summary?: {
        borrowApy?: { value?: string | null } | null;
        supplyApy?: { value?: string | null } | null;
        borrowed?: { exchange?: { value?: string | null } | null } | null;
        supplied?: { exchange?: { value?: string | null } | null } | null;
      } | null;
      canBorrow?: boolean | null;
      canUseAsCollateral?: boolean | null;
    }>;
  };

  const bySpoke = new Map<string, typeof data.reserves>();
  for (const row of data.reserves ?? []) {
    const spoke = row.spoke?.name ?? "unknown";
    const list = bySpoke.get(spoke) ?? [];
    list.push(row);
    bySpoke.set(spoke, list);
  }

  const quotes: MarketQuote[] = [];
  const note =
    "The Aave V4 API payload used here has borrow and supply APY but no max LTV or liquidation threshold, so this rate is not a recommendation.";
  for (const [spoke, rows] of bySpoke) {
    const restricted = /lido|etherfi|horizon/i.test(spoke)
      ? `${spoke} restricts which collateral counts. It is not a substitute for Ethereum Core.`
      : null;
    for (const debtSymbol of debtSymbols(position)) {
      const debt = (rows ?? []).find(
        (row) => row.canBorrow && symbolsMatch(row.asset?.underlying?.info?.symbol ?? "", debtSymbol)
      );
      if (!debt) continue;
      const borrowApyPct = fractionToPct(finiteOrNull(debt.summary?.borrowApy?.value));
      const supplied = finiteOrNull(debt.summary?.supplied?.exchange?.value);
      const borrowed = finiteOrNull(debt.summary?.borrowed?.exchange?.value);
      const collateral: CollateralParam[] = [];
      for (const symbol of collateralSymbols(position)) {
        const row = (rows ?? []).find(
          (item) => item.canUseAsCollateral && symbolsMatch(item.asset?.underlying?.info?.symbol ?? "", symbol)
        );
        if (!row) continue;
        collateral.push({
          symbol,
          maxLtv: null,
          liquidationThreshold: null,
          supplyApyPct: fractionToPct(finiteOrNull(row.summary?.supplyApy?.value)),
        });
      }
      if (collateral.length === 0) continue;
      quotes.push({
        id: `aave-v4:${spoke}:${canonicalSymbol(debtSymbol)}`,
        protocol: "Aave V4",
        market: `${spoke} ${debtSymbol}`,
        source: AAVE_V4_API,
        chainId: 1,
        kind: "borrow-market",
        debtSymbol,
        collateral,
        borrowApyPct,
        supplySymbol: null,
        supplyApyPct: null,
        availableLiquidityUsd: supplied != null && supplied > 0 && borrowed != null ? Math.max(0, supplied - borrowed) : null,
        rateKind: "protocol-apy",
        openToUser: true,
        notes: [note, restricted].filter((item): item is string => Boolean(item)),
      });
    }
  }
  quotes.sort((a, b) => (a.borrowApyPct ?? 999) - (b.borrowApyPct ?? 999));
  return quotes.slice(0, 6);
}

async function loadSpark(position: PositionSnapshot): Promise<MarketQuote[]> {
  const client = rpcClient("ethereum");
  const listed = await client.readContract({
    address: SPARK_DATA_PROVIDER,
    abi: DATA_PROVIDER_ABI,
    functionName: "getAllReservesTokens",
  });
  const wanted = new Set(positionSymbols(position).map(canonicalSymbol));
  const tokens = listed.filter((row) => wanted.has(canonicalSymbol(row.symbol)));
  if (tokens.length === 0) return [];

  const calls = tokens.flatMap((token) => [
    { address: SPARK_DATA_PROVIDER, abi: DATA_PROVIDER_ABI, functionName: "getReserveData" as const, args: [token.tokenAddress] as const },
    { address: SPARK_DATA_PROVIDER, abi: DATA_PROVIDER_ABI, functionName: "getReserveConfigurationData" as const, args: [token.tokenAddress] as const },
    { address: SPARK_ORACLE, abi: ORACLE_ABI, functionName: "getAssetPrice" as const, args: [token.tokenAddress] as const },
  ]);
  const rows = (await client.multicall({ allowFailure: true, contracts: calls })) as Array<{
    status: string;
    result?: unknown;
  }>;

  interface SparkReserve {
    symbol: string;
    borrowApyPct: number | null;
    supplyApyPct: number | null;
    liquidityUsd: number | null;
    maxLtv: number | null;
    liquidationThreshold: number | null;
    borrowingEnabled: boolean;
    collateralEnabled: boolean;
    frozen: boolean;
    active: boolean;
  }
  const reserves: SparkReserve[] = [];
  tokens.forEach((token, index) => {
    const dataRow = rows[index * 3];
    const configRow = rows[index * 3 + 1];
    const priceRow = rows[index * 3 + 2];
    const data = dataRow?.status === "success" ? asTuple(dataRow.result) : null;
    const config = configRow?.status === "success" && Array.isArray(configRow.result)
      ? (configRow.result as unknown[])
      : null;
    const price = priceRow?.status === "success" && typeof priceRow.result === "bigint"
      ? oracleToUsd(priceRow.result)
      : null;
    if (!data || !config) return;
    const decimals = Number(config[0]);
    const available = data[2] - data[3] - data[4];
    const tokensHuman = unitsToNumber(available < 0n ? 0n : available, decimals);
    const ltv = Number(config[1]);
    const threshold = Number(config[2]);
    reserves.push({
      symbol: token.symbol,
      borrowApyPct: rayApy(data[6] ?? null),
      supplyApyPct: rayApy(data[5] ?? null),
      liquidityUsd: price == null || !Number.isFinite(tokensHuman) ? null : tokensHuman * price,
      maxLtv: ltv > 0 ? ltv / 10000 : 0,
      liquidationThreshold: threshold > 0 ? threshold / 10000 : 0,
      borrowingEnabled: Boolean(config[6]),
      collateralEnabled: Boolean(config[5]) && ltv > 0,
      frozen: Boolean(config[9]),
      active: Boolean(config[8]),
    });
  });

  const quotes: MarketQuote[] = [];
  for (const debtSymbol of debtSymbols(position)) {
    const debt = reserves.find((row) => symbolsMatch(row.symbol, debtSymbol));
    if (!debt?.active || debt.frozen || !debt.borrowingEnabled || debt.borrowApyPct == null) continue;
    const collateral: CollateralParam[] = reserves
      .filter((row) => row.collateralEnabled && collateralSymbols(position).some((symbol) => symbolsMatch(symbol, row.symbol)))
      .map((row) => ({
        symbol: row.symbol,
        maxLtv: row.maxLtv,
        liquidationThreshold: row.liquidationThreshold,
        supplyApyPct: row.supplyApyPct,
      }));
    quotes.push({
      id: `spark:${canonicalSymbol(debtSymbol)}`,
      protocol: "Spark",
      market: "SparkLend Ethereum",
      source: `Spark ProtocolDataProvider ${SPARK_DATA_PROVIDER}`,
      chainId: 1,
      kind: "borrow-market",
      debtSymbol,
      collateral,
      borrowApyPct: debt.borrowApyPct,
      supplySymbol: null,
      supplyApyPct: null,
      availableLiquidityUsd: debt.liquidityUsd,
      rateKind: "protocol-apy",
      openToUser: true,
      notes: ["Variable borrow and supply APYs are compounded from the current Spark reserve rays."],
    });
  }
  return quotes;
}

async function loadCompound(position: PositionSnapshot): Promise<MarketQuote[]> {
  const client = rpcClient("ethereum");
  const heads = await client.multicall({
    allowFailure: true,
    contracts: COMETS.flatMap((address) => [
      { address, abi: COMET_ABI, functionName: "baseToken" as const },
      { address, abi: COMET_ABI, functionName: "numAssets" as const },
      { address, abi: COMET_ABI, functionName: "getUtilization" as const },
      { address, abi: COMET_ABI, functionName: "totalSupply" as const },
      { address, abi: COMET_ABI, functionName: "totalBorrow" as const },
      { address, abi: COMET_ABI, functionName: "decimals" as const },
      { address, abi: COMET_ABI, functionName: "baseTokenPriceFeed" as const },
    ]),
  });

  const quotes: MarketQuote[] = [];
  for (let i = 0; i < COMETS.length; i++) {
    const base = heads[i * 7];
    const num = heads[i * 7 + 1];
    const util = heads[i * 7 + 2];
    const supply = heads[i * 7 + 3];
    const borrow = heads[i * 7 + 4];
    const decimals = heads[i * 7 + 5];
    const feed = heads[i * 7 + 6];
    if (
      base?.status !== "success" ||
      num?.status !== "success" ||
      util?.status !== "success" ||
      typeof base.result !== "string" ||
      typeof util.result !== "bigint"
    ) {
      continue;
    }
    const comet = COMETS[i];
    const n = Number(num.result);
    const infoRows = (await client.multicall({
      allowFailure: true,
      contracts: [
        { address: base.result, abi: erc20Abi, functionName: "symbol" as const },
        { address: comet, abi: COMET_ABI, functionName: "getBorrowRate" as const, args: [util.result] as const },
        { address: comet, abi: COMET_ABI, functionName: "getSupplyRate" as const, args: [util.result] as const },
        ...(feed?.status === "success" && typeof feed.result === "string"
          ? [{ address: comet, abi: COMET_ABI, functionName: "getPrice" as const, args: [feed.result] as const }]
          : []),
        ...Array.from({ length: n }, (_, assetIndex) => ({
          address: comet,
          abi: COMET_ABI,
          functionName: "getAssetInfo" as const,
          args: [assetIndex] as const,
        })),
      ] as never,
    })) as Array<{ status: string; result?: unknown }>;
    const baseSymbolRaw = infoRows[0]?.status === "success" ? String(infoRows[0].result) : null;
    const known = tokenByAddress(base.result);
    const baseSymbol = known?.symbol ?? baseSymbolRaw;
    if (!baseSymbol) continue;
    const borrowRaw = infoRows[1]?.status === "success" && typeof infoRows[1].result === "bigint" ? infoRows[1].result : null;
    const supplyRaw = infoRows[2]?.status === "success" && typeof infoRows[2].result === "bigint" ? infoRows[2].result : null;
    const priceRow = feed?.status === "success" ? infoRows[3] : null;
    const borrowApyPct = borrowRaw == null ? null : perSecondToApyPct(Number(borrowRaw) / 1e18);
    const supplyApyPct = supplyRaw == null ? null : perSecondToApyPct(Number(supplyRaw) / 1e18);
    const price = priceRow?.status === "success" && typeof priceRow.result === "bigint" ? oracleToUsd(priceRow.result) : null;
    const dec = decimals?.status === "success" ? Number(decimals.result) : known?.decimals ?? null;
    const supplyBn = supply?.status === "success" && typeof supply.result === "bigint" ? supply.result : null;
    const borrowBn = borrow?.status === "success" && typeof borrow.result === "bigint" ? borrow.result : null;
    let liquidityUsd: number | null = null;
    if (supplyBn != null && borrowBn != null && dec != null && price != null) {
      const available = unitsToNumber(supplyBn > borrowBn ? supplyBn - borrowBn : 0n, dec);
      liquidityUsd = Number.isFinite(available) ? available * price : null;
    }

    const assetStart = feed?.status === "success" ? 4 : 3;
    const parsed: Array<{ asset: Address; maxLtv: number; liquidationThreshold: number }> = [];
    for (let assetIndex = 0; assetIndex < n; assetIndex++) {
      const info = infoRows[assetStart + assetIndex];
      if (info?.status !== "success" || !Array.isArray(info.result)) continue;
      const borrowFactor = info.result[4] as bigint;
      if (borrowFactor <= 0n) continue;
      parsed.push({
        asset: info.result[1] as Address,
        maxLtv: Number(borrowFactor) / 1e18,
        liquidationThreshold: Number(info.result[5]) / 1e18,
      });
    }
    const unknown = parsed.filter((row) => !tokenByAddress(row.asset));
    const symbolRows = unknown.length === 0
      ? []
      : (await client.multicall({
          allowFailure: true,
          contracts: unknown.map((row) => ({
            address: row.asset,
            abi: erc20Abi,
            functionName: "symbol" as const,
          })),
        })) as Array<{ status: string; result?: unknown }>;
    const symbolOf = new Map<string, string>();
    unknown.forEach((row, index) => {
      const result = symbolRows[index];
      if (result?.status === "success" && typeof result.result === "string" && result.result) {
        symbolOf.set(row.asset.toLowerCase(), result.result);
      }
    });
    const collateral: CollateralParam[] = [];
    for (const row of parsed) {
      const symbol = tokenByAddress(row.asset)?.symbol ?? symbolOf.get(row.asset.toLowerCase());
      if (!symbol || !collateralSymbols(position).some((item) => symbolsMatch(item, symbol))) continue;
      collateral.push({
        symbol,
        maxLtv: row.maxLtv,
        liquidationThreshold: row.liquidationThreshold,
        supplyApyPct: 0,
      });
    }

    const matchesDebt = debtSymbols(position).some((symbol) => symbolsMatch(symbol, baseSymbol));
    if (matchesDebt && borrowApyPct != null) {
      quotes.push({
        id: `compound:${comet}`,
        protocol: "Compound v3",
        market: `Compound v3 ${baseSymbol}`,
        source: `Comet ${comet}`,
        chainId: 1,
        kind: "borrow-market",
        debtSymbol: baseSymbol,
        collateral,
        borrowApyPct,
        supplySymbol: null,
        supplyApyPct: null,
        availableLiquidityUsd: liquidityUsd,
        rateKind: "protocol-apy",
        openToUser: true,
        notes: [
          "Collateral posted to Compound v3 does not earn the base-asset supply rate. Collateral supply APY is 0.",
          "Borrow and supply APYs compound the per-second Comet rate. Collateral supply caps are not compared.",
        ],
      });
    }
    if (supplyApyPct != null && positionSymbolSet(position).has(canonicalSymbol(baseSymbol))) {
      quotes.push({
        id: `compound-supply:${comet}`,
        protocol: "Compound v3",
        market: `Compound v3 ${baseSymbol} supply`,
        source: `Comet ${comet}`,
        chainId: 1,
        kind: "supply-only",
        debtSymbol: null,
        collateral: [],
        borrowApyPct: null,
        supplySymbol: baseSymbol,
        supplyApyPct,
        availableLiquidityUsd: liquidityUsd,
        rateKind: "protocol-apy",
        openToUser: true,
        notes: ["Base-asset supply rate. This is not collateral yield."],
      });
    }
  }
  return quotes;
}

async function loadMorpho(position: PositionSnapshot): Promise<MarketQuote[]> {
  const loanAddresses = debtSymbols(position)
    .map((symbol) => tokenBySymbol(symbol)?.address)
    .filter((address): address is Address => Boolean(address));
  const collateralAddresses = collateralSymbols(position)
    .map((symbol) => tokenBySymbol(symbol)?.address)
    .filter((address): address is Address => Boolean(address));
  const quotes: MarketQuote[] = [];
  if (loanAddresses.length === 0 || collateralAddresses.length === 0) {
    const missing = [...debtSymbols(position), ...collateralSymbols(position)].filter((symbol) => !tokenBySymbol(symbol));
    if (missing.length > 0) {
      throw new Error(`No Ethereum token address configured for ${missing.join(", ")}. Morpho was not queried for those symbols.`);
    }
  } else {
    const data = (await postJson(
      MORPHO_API,
      {
        query: `{
          markets(first: 50, where: {
            chainId_in: [1],
            listed: true,
            loanAssetAddress_in: [${loanAddresses.map((address) => `"${address}"`).join(", ")}],
            collateralAssetAddress_in: [${collateralAddresses.map((address) => `"${address}"`).join(", ")}]
          }) {
            items {
              marketId
              lltv
              loanAsset { symbol }
              collateralAsset { symbol }
              state { borrowApy supplyApy liquidityAssetsUsd }
            }
          }
        }`,
      },
      "Morpho API"
    )) as {
      markets?: {
        items?: Array<{
          marketId?: string;
          lltv?: string;
          loanAsset?: { symbol?: string | null } | null;
          collateralAsset?: { symbol?: string | null } | null;
          state?: { borrowApy?: number | null; supplyApy?: number | null; liquidityAssetsUsd?: number | null } | null;
        }>;
      };
    };
    for (const item of data.markets?.items ?? []) {
      const debtSymbol = item.loanAsset?.symbol;
      const collateralSymbol = item.collateralAsset?.symbol;
      const borrowApyPct = fractionToPct(finiteOrNull(item.state?.borrowApy));
      const lltv = finiteOrNull(item.lltv);
      if (!debtSymbol || !collateralSymbol || borrowApyPct == null || borrowApyPct <= 0 || lltv == null) continue;
      const liquidity = finiteOrNull(item.state?.liquidityAssetsUsd);
      if (liquidity != null && liquidity < 1000) continue;
      const lltvFraction = lltv > 10 ? lltv / 1e18 : lltv;
      quotes.push({
        id: `morpho:${item.marketId ?? `${collateralSymbol}-${debtSymbol}`}`,
        protocol: "Morpho Blue",
        market: `${collateralSymbol}/${debtSymbol}`,
        source: MORPHO_API,
        chainId: 1,
        kind: "borrow-market",
        debtSymbol,
        collateral: [{
          symbol: collateralSymbol,
          maxLtv: lltvFraction,
          liquidationThreshold: lltvFraction,
          supplyApyPct: 0,
        }],
        borrowApyPct,
        supplySymbol: null,
        supplyApyPct: null,
        availableLiquidityUsd: liquidity,
        rateKind: "protocol-apy",
        openToUser: true,
        notes: [
          "Listed Morpho Blue market. LLTV is both the max LTV and the liquidation threshold. Collateral does not earn the market supply APY.",
          "The GraphQL API is scheduled to shut down on 2027-01-31.",
        ],
      });
    }
  }

  const supplySymbols = [...positionSymbolSet(position)];
  const supplyAddresses = supplySymbols
    .map((symbol) => tokenBySymbol(symbol)?.address)
    .filter((address): address is Address => Boolean(address));
  if (supplyAddresses.length > 0) {
    const vaults = (await postJson(
      MORPHO_API,
      {
        query: `{
          vaults(first: 20, orderBy: TotalAssetsUsd, orderDirection: Desc, where: {
            chainId_in: [1],
            listed: true,
            assetAddress_in: [${supplyAddresses.map((address) => `"${address}"`).join(", ")}]
          }) {
            items { name symbol asset { symbol } state { netApy totalAssetsUsd } }
          }
        }`,
      },
      "Morpho vaults"
    )) as {
      vaults?: {
        items?: Array<{
          name?: string | null;
          symbol?: string | null;
          asset?: { symbol?: string | null } | null;
          state?: { netApy?: number | null; totalAssetsUsd?: number | null } | null;
        }>;
      };
    };
    const perAsset = new Map<string, number>();
    for (const item of vaults.vaults?.items ?? []) {
      const symbol = item.asset?.symbol;
      const apy = fractionToPct(finiteOrNull(item.state?.netApy));
      const tvl = finiteOrNull(item.state?.totalAssetsUsd);
      if (!symbol || apy == null || apy <= 0 || apy > 40 || tvl == null || tvl < 1_000_000) continue;
      const count = perAsset.get(canonicalSymbol(symbol)) ?? 0;
      if (count >= 2) continue;
      perAsset.set(canonicalSymbol(symbol), count + 1);
      quotes.push({
        id: `morpho-vault:${item.symbol ?? item.name}`,
        protocol: "Morpho Vault",
        market: item.name ?? item.symbol ?? symbol,
        source: MORPHO_API,
        chainId: 1,
        kind: "supply-only",
        debtSymbol: null,
        collateral: [],
        borrowApyPct: null,
        supplySymbol: symbol,
        supplyApyPct: apy,
        availableLiquidityUsd: tvl,
        rateKind: "protocol-apy",
        openToUser: true,
        notes: ["Listed Morpho vault net APY. This is a supply product, not collateral for the current borrow."],
      });
    }
  }
  return quotes;
}

interface FluidToken {
  address?: string;
  symbol?: string;
  decimals?: number;
  price?: string;
}

interface FluidVault {
  id?: string;
  supplyToken?: { token0?: FluidToken; token1?: { address?: string } };
  borrowToken?: { token0?: FluidToken; token1?: { address?: string } };
  collateralFactor?: number;
  liquidationThreshold?: number;
  borrowRate?: { vault?: { rate?: string } };
  supplyRate?: { vault?: { rate?: string } };
  borrowable?: string;
}

function zeroAddress(address: string | undefined): boolean {
  return !address || /^0x0+$/i.test(address);
}

function fluidPct(raw: unknown): number | null {
  const n = finiteOrNull(raw);
  if (n == null || n < 0) return null;
  const pct = n / 100;
  return pct <= 100 ? pct : null;
}

async function loadFluid(position: PositionSnapshot): Promise<MarketQuote[]> {
  const vaults = (await getJson(FLUID_VAULTS, "Fluid vaults")) as FluidVault[];
  const quotes: MarketQuote[] = [];
  if (Array.isArray(vaults)) {
    for (const vault of vaults) {
      if (!zeroAddress(vault.supplyToken?.token1?.address) || !zeroAddress(vault.borrowToken?.token1?.address)) continue;
      const collateral = vault.supplyToken?.token0;
      const debt = vault.borrowToken?.token0;
      if (!collateral?.symbol || !debt?.symbol) continue;
      if (!debtSymbols(position).some((symbol) => symbolsMatch(symbol, debt.symbol!))) continue;
      if (!collateralSymbols(position).some((symbol) => symbolsMatch(symbol, collateral.symbol!))) continue;
      const borrowApyPct = fluidPct(vault.borrowRate?.vault?.rate);
      if (borrowApyPct == null || borrowApyPct <= 0) continue;
      const decimals = debt.decimals ?? tokenBySymbol(debt.symbol)?.decimals ?? null;
      const price = finiteOrNull(debt.price);
      const borrowable = finiteOrNull(vault.borrowable);
      let liquidityUsd: number | null = null;
      if (decimals != null && price != null && borrowable != null) {
        liquidityUsd = (borrowable / 10 ** decimals) * price;
      }
      const maxLtv = finiteOrNull(vault.collateralFactor);
      const threshold = finiteOrNull(vault.liquidationThreshold);
      quotes.push({
        id: `fluid:${vault.id}:${collateral.symbol}:${debt.symbol}`,
        protocol: "Fluid",
        market: `${collateral.symbol}/${debt.symbol} vault ${vault.id ?? "?"}`,
        source: FLUID_VAULTS,
        chainId: 1,
        kind: "borrow-market",
        debtSymbol: debt.symbol,
        collateral: [{
          symbol: canonicalSymbol(collateral.symbol),
          listedAs: collateral.symbol,
          maxLtv: maxLtv == null ? null : maxLtv / 10000,
          liquidationThreshold: threshold == null ? null : threshold / 10000,
          supplyApyPct: fluidPct(vault.supplyRate?.vault?.rate),
        }],
        borrowApyPct,
        supplySymbol: null,
        supplyApyPct: null,
        availableLiquidityUsd: liquidityUsd,
        rateKind: "protocol-apy",
        openToUser: true,
        notes: [
          "Fluid vault rates use percent with 1e2 precision (100 = 1%). Smart vaults with two-token collateral are not compared.",
        ],
      });
    }
  }

  const lend = (await getJson(FLUID_LEND, "Fluid lending")) as {
    data?: Array<{ asset?: { symbol?: string }; totalRate?: string; supplyRate?: string }>;
  };
  for (const row of lend.data ?? []) {
    const symbol = row.asset?.symbol;
    const apy = fluidPct(row.totalRate ?? row.supplyRate);
    if (!symbol || apy == null || apy <= 0) continue;
    if (!positionSymbolSet(position).has(canonicalSymbol(symbol))) continue;
    quotes.push({
      id: `fluid-lend:${symbol}`,
      protocol: "Fluid",
      market: `Fluid ${symbol} lending`,
      source: FLUID_LEND,
      chainId: 1,
      kind: "supply-only",
      debtSymbol: null,
      collateral: [],
      borrowApyPct: null,
      supplySymbol: symbol,
      supplyApyPct: apy,
      availableLiquidityUsd: null,
      rateKind: "protocol-apy",
      openToUser: true,
      notes: ["Fluid fToken supply rate, including the native rewards rate when totalRate is present."],
    });
  }
  return quotes;
}

async function loadLiquity(position: PositionSnapshot): Promise<MarketQuote[]> {
  const stats = (await getJson(LIQUITY_STATS, "Liquity stats")) as {
    branch?: Record<string, { interest_rate_avg?: string | number }>;
  };
  const quotes: MarketQuote[] = [];
  for (const [symbol, branch] of Object.entries(stats.branch ?? {})) {
    if (!collateralSymbols(position).some((item) => symbolsMatch(item, symbol))) continue;
    const avg = finiteOrNull(branch.interest_rate_avg);
    if (avg == null) continue;
    quotes.push({
      id: `liquity:${symbol}`,
      protocol: "Liquity V2",
      market: `${symbol} branch`,
      source: LIQUITY_STATS,
      chainId: 1,
      kind: "borrow-market",
      debtSymbol: "BOLD",
      collateral: [{
        symbol,
        maxLtv: null,
        liquidationThreshold: null,
        supplyApyPct: 0,
      }],
      borrowApyPct: avg <= 3 ? avg * 100 : avg,
      supplySymbol: null,
      supplyApyPct: null,
      availableLiquidityUsd: null,
      rateKind: "user-set-average",
      openToUser: true,
      notes: [
        "Liquity V2 has no protocol borrow APY. This is the average interest rate on open troves, and a new trove sets its own rate. Debt is BOLD, not the Aave debt asset. The stats payload has no minimum collateral ratio, so max LTV is not reported.",
      ],
    });
  }
  return quotes;
}

async function loadMaker(position: PositionSnapshot): Promise<MarketQuote[]> {
  const wanted = MAKER_ILKS.filter((ilk) =>
    collateralSymbols(position).some((symbol) => symbolsMatch(symbol, ilk.collateral))
  );
  if (wanted.length === 0) return [];
  const client = rpcClient("ethereum");
  const rows = await client.multicall({
    allowFailure: true,
    contracts: wanted.flatMap((ilk) => {
      const id = ilkId(ilk.name);
      return [
        { address: MAKER_VAT, abi: ILK_ABI, functionName: "ilks" as const, args: [id] as const },
        { address: MAKER_JUG, abi: JUG_ABI, functionName: "ilks" as const, args: [id] as const },
        { address: MAKER_SPOT, abi: SPOT_ABI, functionName: "ilks" as const, args: [id] as const },
      ];
    }),
  });
  const quotes: MarketQuote[] = [];
  let closedCeiling = 0;
  wanted.forEach((ilk, index) => {
    const vat = rows[index * 3]?.status === "success" && Array.isArray(rows[index * 3].result) ? rows[index * 3].result : null;
    const jug = rows[index * 3 + 1]?.status === "success" && Array.isArray(rows[index * 3 + 1].result) ? rows[index * 3 + 1].result : null;
    const spot = rows[index * 3 + 2]?.status === "success" && Array.isArray(rows[index * 3 + 2].result) ? rows[index * 3 + 2].result : null;
    if (!vat || !jug || !spot) return;
    const art = vat[0] as bigint;
    const rate = vat[1] as bigint;
    const line = vat[3] as bigint;
    const duty = jug[0] as bigint;
    const mat = spot[1] as bigint;
    if (line <= 0n) {
      closedCeiling += 1;
      return;
    }
    if (mat <= 0n || duty <= 0n) return;
    const ceiling = radToNumber(line);
    const debt = radToNumber(art * rate);
    const ratio = Number(mat) / 1e27;
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    const dutyPerSecond = Number(duty) / 1e27;
    const apy = perSecondToApyPct(dutyPerSecond - 1);
    if (apy == null || ceiling == null) return;
    const maxLtv = 1 / ratio;
    quotes.push({
      id: `maker:${ilk.name}`,
      protocol: "Maker",
      market: ilk.name,
      source: `Maker vat ${MAKER_VAT}, jug ${MAKER_JUG}, spot ${MAKER_SPOT}`,
      chainId: 1,
      kind: "borrow-market",
      debtSymbol: "DAI",
      collateral: [{
        symbol: ilk.collateral,
        maxLtv,
        liquidationThreshold: maxLtv,
        supplyApyPct: 0,
      }],
      borrowApyPct: apy,
      supplySymbol: null,
      supplyApyPct: null,
      availableLiquidityUsd: debt == null ? null : Math.max(0, ceiling - debt),
      rateKind: "protocol-apy",
      openToUser: true,
      notes: [
        `${ilk.name} stability fee. Debt is DAI. Liquidation ratio is ${round2(ratio * 100).toFixed(2)}%, so max LTV and the liquidation threshold are the same.`,
      ],
    });
  });
  if (quotes.length === 0 && closedCeiling === wanted.length) {
    throw new Error(
      `${wanted.map((ilk) => ilk.name).join(", ")} have a zero debt ceiling, so no DAI borrow is open.`
    );
  }
  return quotes;
}

async function loadSky(): Promise<MarketQuote[]> {
  const client = rpcClient("ethereum");
  const ssr = await client.readContract({ address: SUSDS, abi: SSR_ABI, functionName: "ssr" });
  const apy = perSecondToApyPct(Number(ssr) / 1e27 - 1);
  if (apy == null) return [];
  return [{
    id: "sky:ssr",
    protocol: "Sky",
    market: "Sky Savings Rate",
    source: `sUSDS ${SUSDS} ssr()`,
    chainId: 1,
    kind: "supply-only",
    debtSymbol: null,
    collateral: [],
    borrowApyPct: null,
    supplySymbol: "USDS",
    supplyApyPct: apy,
    availableLiquidityUsd: null,
    rateKind: "savings-apy",
    openToUser: true,
    notes: ["Sky Savings Rate from sUSDS.ssr(), compounded per second. Supply-only for USDS. There is no Sky borrow market in this read."],
  }];
}

function uniqueSymbols(symbols: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const symbol of symbols) {
    const key = canonicalSymbol(symbol);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(symbol);
  }
  return out;
}

function positionSymbols(position: PositionSnapshot): string[] {
  return uniqueSymbols([...position.collateral, ...position.debt].map((leg) => leg.symbol));
}

function collateralSymbols(position: PositionSnapshot): string[] {
  return uniqueSymbols(position.collateral.filter((leg) => leg.collateralEnabled).map((leg) => leg.symbol));
}

function debtSymbols(position: PositionSnapshot): string[] {
  return uniqueSymbols(position.debt.map((leg) => leg.symbol));
}

function positionSymbolSet(position: PositionSnapshot): Set<string> {
  return new Set(positionSymbols(position).map(canonicalSymbol));
}
