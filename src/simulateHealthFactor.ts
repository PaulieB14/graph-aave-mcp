import { CHAINS, queryConfiguredChain } from "./subgraphs.js";
import { requireAddress, requireSymbol } from "./inputCheck.js";
import {
  debtRaw,
  formatHf,
  oraclePrice,
  riskLabel,
  simulatePriceChange,
  type HfLeg,
} from "./healthFactor.js";
import { getV3PositionRisk, V3_MARKETS } from "./v3PositionRisk.js";
import { rpcClientFor } from "./rpcClient.js";
import { parseAbi } from "viem";
import { readLiveAccount, readV2Legs, V2_POOLS } from "./liveHealth.js";
import { symbolsEqual } from "./inputCheck.js";
import { closeSymbolMatches, reserveSymbolMatches } from "./reserveLookup.js";

const TOKEN_ABI = parseAbi([
  "function getAllReservesTokens() view returns ((string symbol, address tokenAddress)[])",
]);

async function marketSymbols(chain: string): Promise<string[]> {
  const market = V3_MARKETS[chain];
  if (!market) return [];
  const client = rpcClientFor(chain);
  const rows = await client.readContract({
    address: market.poolDataProvider,
    abi: TOKEN_ABI,
    functionName: "getAllReservesTokens",
  });
  return rows.map((row) => String(row.symbol));
}

export interface SimulateHealthFactorInput {
  chain: string;
  userAddress: string;
  assetSymbol: string;
  priceChangePct: number;
}

function symbolMatch(chain: string, symbol: string, target: string): boolean {
  return reserveSymbolMatches(chain, symbol, target) || symbolsEqual(symbol, target);
}

async function simulateFromLiveV3(input: SimulateHealthFactorInput) {
  const report = await getV3PositionRisk({
    chain: input.chain,
    userAddress: input.userAddress,
  });
  const target = input.assetSymbol.trim();
  const symbols = await marketSymbols(input.chain);
  if (symbols.length > 0 && !symbols.some((symbol) => symbolMatch(input.chain, symbol, target))) {
    const close = closeSymbolMatches(symbols.map((symbol) => ({ symbol })), target);
    throw new Error(
      `Unknown asset symbol "${input.assetSymbol}" on ${input.chain}.` +
        (close.length ? ` Close matches: ${close.join(", ")}.` : "")
    );
  }
  const collateral = (report.collateral ?? []) as Array<{
    symbol: string;
    usd: number;
    liquidationThreshold: number;
    usageAsCollateralEnabled: boolean;
    countsTowardHealthFactor?: boolean;
  }>;
  const debt = (report.debt ?? []) as Array<{ symbol: string; usd: number }>;
  const held = [...collateral, ...debt].some((row) => symbolMatch(input.chain, row.symbol, target));
  const known = [...collateral, ...debt].map((row) => row.symbol);

  const multiplier = 1 + input.priceChangePct / 100;
  let collateralAfter = 0;
  let debtAfter = 0;
  let collateralNow = 0;
  let debtNow = 0;
  for (const leg of collateral) {
    if (!leg.usageAsCollateralEnabled || !(leg.liquidationThreshold > 0)) continue;
    const usd = Number(leg.usd) || 0;
    const weighted = usd * Number(leg.liquidationThreshold);
    collateralNow += weighted;
    collateralAfter += symbolMatch(input.chain, leg.symbol, target) ? weighted * multiplier : weighted;
  }
  for (const leg of debt) {
    const usd = Number(leg.usd) || 0;
    debtNow += usd;
    debtAfter += symbolMatch(input.chain, leg.symbol, target) ? usd * multiplier : usd;
  }

  const protocolHf = report.account?.healthFactor;
  const currentHealthFactor =
    protocolHf === "infinity" || protocolHf == null
      ? formatHf(debtNow > 0 ? collateralNow / debtNow : null)
      : typeof protocolHf === "number"
        ? protocolHf.toFixed(4)
        : String(protocolHf);
  const simulatedHF = debtAfter > 0 ? collateralAfter / debtAfter : null;
  const currentNum =
    protocolHf === "infinity" ? null : typeof protocolHf === "number" ? protocolHf : Number(currentHealthFactor);

  return {
    chain: input.chain,
    userAddress: requireAddress(input.userAddress, "userAddress"),
    assetSimulated: target,
    priceChangePct: input.priceChangePct,
    currentHealthFactor,
    simulatedHealthFactor: formatHf(simulatedHF),
    liquidationRisk: held ? riskLabel(simulatedHF) : "UNCHANGED",
    warning: held
      ? null
      : `Asset ${target} is not in this wallet's supplied or borrowed positions` +
        (known.length ? ` (held: ${[...new Set(known)].join(", ")})` : "") +
        ". Health factor was left unchanged.",
    source: "aave-v3-oracle",
    asOf: report.asOf,
    note:
      currentNum != null && debtNow > 0
        ? `Current collateral buffer: ${((currentNum - 1) * 100).toFixed(2)}% above liquidation threshold`
        : null,
    rateConversionNote:
      "Current health factor is Pool.getUserAccountData. Simulation reprices one asset with AaveOracle prices and e-mode liquidation thresholds.",
  };
}

async function simulateFromSubgraph(input: SimulateHealthFactorInput) {
  const cfg = CHAINS[input.chain];
  if (!cfg) throw new Error(`Unknown chain: ${input.chain}`);
  if (cfg.isMessari) {
    throw new Error("Fantom uses a Messari subgraph schema that does not index userReserves. Health factor simulation is not available for Fantom.");
  }
  const addr = requireAddress(input.userAddress, "userAddress");
  const symbol = requireSymbol(input.assetSymbol, "assetSymbol");
  const query = `query Q($user: String!) {
    userReserves(where: { user: $user }, first: 100) {
      reserve {
        symbol
        decimals
        reserveLiquidationThreshold
        price { priceInEth }
      }
      currentATokenBalance
      usageAsCollateralEnabledOnUser
      currentVariableDebt
      currentStableDebt
      currentTotalDebt
    }
    reserves(first: 1000) { symbol }
  }`;
  const data = (await queryConfiguredChain(cfg, query, { user: addr })) as {
    userReserves: Array<{
      reserve: {
        symbol: string;
        decimals: number;
        reserveLiquidationThreshold: string;
        price: { priceInEth: string };
      };
      currentATokenBalance: string;
      usageAsCollateralEnabledOnUser: boolean;
      currentVariableDebt: string;
      currentStableDebt: string;
      currentTotalDebt?: string;
    }>;
    reserves?: Array<{ symbol: string }>;
  };

  if (!data.userReserves || data.userReserves.length === 0) {
    throw new Error("No AAVE positions found for this address on this chain.");
  }
  const exact = (data.reserves ?? []).filter((row) => symbolMatch(input.chain, row.symbol, symbol));
  if (exact.length === 0) {
    const close = closeSymbolMatches(data.reserves ?? [], symbol);
    throw new Error(
      `Unknown asset symbol "${symbol}" on ${input.chain}.` +
        (close.length ? ` Close matches: ${close.join(", ")}.` : "")
    );
  }
  const canonical = exact[0].symbol;

  const legs: HfLeg[] = data.userReserves.map((ur) => ({
    symbol: ur.reserve.symbol,
    decimals: ur.reserve.decimals,
    price: oraclePrice(ur.reserve.price?.priceInEth, cfg.version),
    liquidationThreshold: Number(ur.reserve.reserveLiquidationThreshold) / 10000,
    aTokenBalance: ur.currentATokenBalance,
    usageAsCollateral: ur.usageAsCollateralEnabledOnUser,
    totalDebt: debtRaw(ur),
  }));

  const { current, simulated, assetHeld } = simulatePriceChange(
    legs,
    canonical,
    input.priceChangePct,
    (legSymbol, target) => symbolMatch(input.chain, legSymbol, target)
  );
  return {
    chain: input.chain,
    userAddress: addr,
    assetSimulated: canonical,
    priceChangePct: input.priceChangePct,
    currentHealthFactor: formatHf(current.healthFactor),
    simulatedHealthFactor: formatHf(simulated.healthFactor),
    liquidationRisk: assetHeld ? riskLabel(simulated.healthFactor) : "UNCHANGED",
    warning: assetHeld
      ? null
      : `Asset ${canonical} is not in this wallet's supplied or borrowed positions. Health factor was left unchanged.`,
    source: "subgraph",
    estimate: true,
    estimateReason: "Subgraph prices and balances, not Pool.getUserAccountData.",
    note:
      current.healthFactor != null
        ? `Current collateral buffer: ${((current.healthFactor - 1) * 100).toFixed(2)}% above liquidation threshold`
        : null,
    rateConversionNote:
      cfg.version === "v2"
        ? "Health factor uses V2 subgraph ETH prices (1e18) and currentTotalDebt."
        : "Health factor uses V3 subgraph USD oracle prices (1e8) and currentTotalDebt. Live oracle reads are preferred on V3 when RPC is reachable, including e-mode thresholds.",
  };
}

export async function simulateHealthFactor(input: SimulateHealthFactorInput) {
  requireAddress(input.userAddress, "userAddress");
  requireSymbol(input.assetSymbol, "assetSymbol");
  if (V3_MARKETS[input.chain]) {
    try {
      return await simulateFromLiveV3(input);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Unknown asset symbol|Invalid address|Invalid symbol|No V3 market/i.test(message)) {
        throw err;
      }
      const fallback = await simulateFromSubgraph(input);
      return {
        ...fallback,
        estimate: true,
        estimateReason: `Live read failed: ${message}. Health factor is a subgraph estimate.`,
        liveReadError: message,
      };
    }
  }
  if (V2_POOLS[input.chain]) {
    try {
      return await simulateFromLiveV2(input);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/Unknown asset symbol|Invalid address|Invalid symbol/i.test(message)) throw err;
      const fallback = await simulateFromSubgraph(input);
      return {
        ...fallback,
        estimate: true,
        estimateReason: `Live V2 read failed: ${message}. Health factor is a subgraph estimate.`,
        liveReadError: message,
      };
    }
  }
  return simulateFromSubgraph(input);
}

async function simulateFromLiveV2(input: SimulateHealthFactorInput) {
  const live = await readLiveAccount(input.chain, input.userAddress);
  const legs = await readV2Legs(input.chain, input.userAddress);
  const target = input.assetSymbol.trim();
  const held = legs.some((leg) => symbolMatch(input.chain, leg.symbol, target));
  const simulated = simulatePriceChange(
    legs,
    target,
    input.priceChangePct,
    (legSymbol, want) => symbolMatch(input.chain, legSymbol, want)
  );
  return {
    chain: input.chain,
    userAddress: requireAddress(input.userAddress, "userAddress"),
    assetSimulated: target,
    priceChangePct: input.priceChangePct,
    currentHealthFactor: live.healthFactorNumber == null ? live.healthFactor : live.healthFactorNumber.toFixed(4),
    simulatedHealthFactor: formatHf(simulated.simulated.healthFactor),
    liquidationRisk: held ? riskLabel(simulated.simulated.healthFactor) : "UNCHANGED",
    warning: held ? null : `Asset ${target} is not in this wallet's supplied or borrowed positions. Health factor was left unchanged.`,
    source: "aave-v2-oracle",
    asOf: live.asOf,
    note: null,
    rateConversionNote: "Current health factor is V2 Pool.getUserAccountData. Simulation uses the V2 price oracle.",
  };
}
