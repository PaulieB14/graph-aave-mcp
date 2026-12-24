// Aave V4 subgraph tools — network-aware (Base default, Ethereum and Avalanche optional).
//
// Base:       subgraph 9x1tg7KX3RXspnK7R1mahAZsM5gTmFhLrmJSbkoBsDdq
// Ethereum:   subgraph 2Gu5HCAnWrNk2pXidscdhNEQhrwLgMKmssuCe9JhZhAe — see v4Config.ts
// Avalanche:  subgraph HeQQebaaFeS8vTU8aKiTYwYgzDnK2TZh9XBPXcyVkVwh
//
// Everything here is data the official Aave V4 API doesn't expose: liquidation
// detail, hub asset fee accounting, config-change history, hub<->spoke daily
// flows, risk-premium history and treasury events.

import { queryV4Network, v4Target } from "./v4Config.js";
import { requireAddress, optionalAddress, resolveHubOrAddress, resolveSpokeOrAddress } from "./v4Resolve.js";
import type { V4SubgraphNetwork } from "./v4Registry.js";

export type V4Network = V4SubgraphNetwork;

export const V4_NETWORKS: Record<V4Network, { kind: "subgraph" | "deployment"; id: string; chainId: number }> = {
  base: v4Target("base"),
  ethereum: v4Target("ethereum"),
  avalanche: v4Target("avalanche"),
};

async function q<T>(network: V4Network, query: string, vars?: Record<string, unknown>): Promise<T> {
  return (await queryV4Network(network, query, vars)) as T;
}

function source(network: V4Network) {
  const n = V4_NETWORKS[network];
  return { network, chainId: n.chainId, [n.kind === "subgraph" ? "subgraphId" : "deployment"]: n.id };
}

const lc = (s?: string) => (s ? s.toLowerCase() : undefined);
const RAY = 10n ** 27n;
/** ray-per-second or ray-annual? V4 drawnRate is an annualised ray. */
function rayToPct(v: string | null | undefined): number | null {
  if (v == null) return null;
  try {
    return Number((BigInt(v) * 1000000n) / RAY) / 10000;
  } catch {
    return null;
  }
}
function fmt(v: string | null | undefined, decimals: number | null | undefined): string | null {
  if (v == null || decimals == null) return null;
  const neg = v.startsWith("-");
  const s = (neg ? v.slice(1) : v).padStart(decimals + 1, "0");
  const i = s.slice(0, s.length - decimals);
  const f = s.slice(s.length - decimals).replace(/0+$/, "");
  return (neg ? "-" : "") + i + (f ? "." + f : "");
}
function since(sinceHours?: number): string {
  return sinceHours ? String(Math.floor(Date.now() / 1000 - sinceHours * 3600)) : "0";
}
type Meta = { _meta?: { block?: { number: number } } };
const META = "_meta { block { number } }";

function riskPremiumNote(raw: string | null | undefined) {
  if (raw == null) return { riskPremiumBps: null, riskPremiumPct: null };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { riskPremiumBps: null, riskPremiumPct: null };
  return { riskPremiumBps: n, riskPremiumPct: n / 100 };
}

// --- 1. Recent liquidations ------------------------------------------------
export async function getRecentLiquidations(a: {
  network: V4Network; liquidator?: string; user?: string; sinceHours?: number; limit?: number;
}) {
  const liquidator = optionalAddress(a.liquidator, "liquidator");
  const user = optionalAddress(a.user, "user");
  const where: string[] = ["timestamp_gte: $since"];
  if (liquidator) where.push("liquidator: $liquidator");
  if (user) where.push("user: $user");
  const query = `query Q($limit: Int!, $since: BigInt!${liquidator ? ", $liquidator: Bytes!" : ""}${user ? ", $user: String!" : ""}) {
    ${META}
    liquidationCalls(first: $limit, orderBy: timestamp, orderDirection: desc, where: { ${where.join(", ")} }) {
      txHash timestamp block liquidator receiveShares
      user { id }
      spoke { id }
      collateralReserve { id reserveId assetId }
      debtReserve { id reserveId assetId }
      debtAmountRestored drawnSharesLiquidated collateralAmountRemoved
      collateralSharesLiquidated collateralSharesToLiquidator
      premiumSharesDelta premiumOffsetRayDelta restoredPremiumRay
    }
  }`;
  const d = await q<Meta & { liquidationCalls: any[] }>(a.network, query, {
    limit: Math.min(a.limit ?? 25, 200), since: since(a.sinceHours),
    ...(liquidator ? { liquidator } : {}),
    ...(user ? { user } : {}),
  });
  const byLiquidator: Record<string, number> = {};
  for (const l of d.liquidationCalls) byLiquidator[l.liquidator] = (byLiquidator[l.liquidator] ?? 0) + 1;
  return {
    ...source(a.network), syncedBlock: d._meta?.block?.number ?? null,
    count: d.liquidationCalls.length, byLiquidator,
    liquidations: d.liquidationCalls.map((l) => ({ ...l, user: l.user?.id, spoke: l.spoke?.id,
      date: new Date(Number(l.timestamp) * 1000).toISOString() })),
  };
}

// --- 2. Hub assets: rates + fees -------------------------------------------
export async function getHubAssets(a: { network: V4Network; hub?: string }) {
  const hub = a.hub ? resolveHubOrAddress(a.network, a.hub) : undefined;
  const query = `query Q${hub ? "($hub: String!)" : ""} {
    ${META}
    hubAssets(first: 200, orderBy: assetId, where: { ${hub ? "hub: $hub" : ""} }) {
      id assetId underlying decimals liquidityFee drawnRate drawnIndex accruedFees
      feeReceiver irStrategy reinvestmentController lastUpdatedBlock
      hub { id name }
    }
  }`;
  const d = await q<Meta & { hubAssets: any[] }>(a.network, query, hub ? { hub: hub.address } : undefined);
  if (hub && d.hubAssets.length === 0) {
    throw new Error(`No hub assets found for ${hub.name} (${hub.address}) on ${a.network}.`);
  }
  return {
    ...source(a.network), syncedBlock: d._meta?.block?.number ?? null,
    hubFilter: hub ? { name: hub.name, address: hub.address } : null,
    assets: d.hubAssets.map((h) => ({
      hub: h.hub?.name ?? h.hub?.id, hubAddress: h.hub?.id, assetId: h.assetId, underlying: h.underlying,
      decimals: h.decimals, borrowRatePct: rayToPct(h.drawnRate), liquidityFeePct: h.liquidityFee / 100,
      accruedFees: fmt(h.accruedFees, h.decimals), accruedFeesRaw: h.accruedFees, drawnRateRay: h.drawnRate,
      drawnIndex: h.drawnIndex, feeReceiver: h.feeReceiver, irStrategy: h.irStrategy,
      reinvestmentController: h.reinvestmentController, lastUpdatedBlock: h.lastUpdatedBlock,
    })),
  };
}

// --- 3. Config change history ----------------------------------------------
export async function getConfigChanges(a: { network: V4Network; spoke?: string; limit?: number }) {
  const limit = Math.min(a.limit ?? 25, 200);
  const spoke = a.spoke ? resolveSpokeOrAddress(a.network, a.spoke) : undefined;
  const sp = spoke?.address;
  const query = `query Q($limit: Int!${sp ? ", $spoke: String!" : ""}) {
    ${META}
    hubSpokeConfigSnapshots(first: $limit, orderBy: block, orderDirection: desc${sp ? ", where: { config_: { spoke: $spoke } }" : ""}) {
      addCap drawCap riskPremiumThreshold active halted block timestamp txHash
      config { id spoke { id } hubAsset { assetId underlying } }
    }
    reserveConfigSnapshots(first: $limit, orderBy: block, orderDirection: desc${sp ? ", where: { reserve_: { spoke: $spoke } }" : ""}) {
      collateralRisk paused frozen borrowable receiveSharesEnabled block timestamp txHash
      reserve { id reserveId assetId spoke { id } }
    }
    spokeLiquidationConfigSnapshots(first: $limit, orderBy: block, orderDirection: desc${sp ? ", where: { config_: { spoke: $spoke } }" : ""}) {
      targetHealthFactor healthFactorForMaxBonus liquidationBonusFactor block timestamp txHash
      config { spoke { id } }
    }
    spokePositionManagerWhitelists(first: $limit, orderBy: updatedAtBlock, orderDirection: desc${sp ? ", where: { spoke: $spoke }" : ""}) {
      positionManager active updatedAtBlock updatedAtTx spoke { id }
    }
  }`;
  const d = await q<Meta & Record<string, any[]>>(a.network, query, { limit, ...(sp ? { spoke: sp } : {}) });
  return {
    ...source(a.network), syncedBlock: d._meta?.block?.number ?? null,
    spokeFilter: spoke ? { name: spoke.displayName, address: spoke.address } : null,
    hubSpokeConfigChanges: d.hubSpokeConfigSnapshots,
    reserveConfigChanges: d.reserveConfigSnapshots,
    liquidationConfigChanges: d.spokeLiquidationConfigSnapshots,
    positionManagerWhitelist: d.spokePositionManagerWhitelists,
  };
}

// --- 4. Hub<->spoke flows (daily + raw) ------------------------------------
export async function getHubDailyFlows(a: { network: V4Network; underlying?: string; days?: number; includeRaw?: boolean; limit?: number }) {
  const days = Math.min(a.days ?? 30, 365);
  const fromDay = Math.floor(Date.now() / 86400000) - days;
  const u = a.underlying ? requireAddress(a.underlying, "underlying") : undefined;
  const limit = Math.min(a.limit ?? 20, 200);
  const query = `query Q($fromDay: Int!, $limit: Int!${u ? ", $u: Bytes!" : ""}) {
    ${META}
    hubAssetDailies(first: 1000, orderBy: day, orderDirection: desc, where: { day_gte: $fromDay${u ? ", hubAsset_: { underlying: $u }" : ""} }) {
      day flowCount totalAddedAmount totalRemovedAmount totalDrawnAmount totalRestoredAmount totalDeficitRay
      hubAsset { assetId underlying decimals hub { id name } }
    }
    ${a.includeRaw ? `hubSpokeFlows(first: $limit, orderBy: timestamp, orderDirection: desc${u ? ", where: { hubAsset_: { underlying: $u } }" : ""}) {
      type amount shares drawnAmount premiumAmount timestamp txHash spoke { id } spokeAddress hub { id name } hubAsset { assetId underlying decimals }
    }` : ""}
  }`;
  const d = await q<Meta & { hubAssetDailies: any[]; hubSpokeFlows?: any[] }>(a.network, query, { fromDay, limit, ...(u ? { u } : {}) });
  const truncated = d.hubAssetDailies.length >= 1000;
  return {
    ...source(a.network), syncedBlock: d._meta?.block?.number ?? null,
    truncated,
    ...(truncated ? { truncationNote: "hubAssetDailies returned the 1000-row cap; narrow days or underlying." } : {}),
    daily: d.hubAssetDailies.map((r) => {
      const dec = r.hubAsset?.decimals;
      return {
        date: new Date(r.day * 86400000).toISOString().slice(0, 10), assetId: r.hubAsset?.assetId,
        hub: r.hubAsset?.hub?.name ?? null, hubAddress: r.hubAsset?.hub?.id ?? null,
        underlying: r.hubAsset?.underlying, flowCount: r.flowCount,
        supplied: fmt(r.totalAddedAmount, dec), withdrawn: fmt(r.totalRemovedAmount, dec),
        borrowed: fmt(r.totalDrawnAmount, dec), repaid: fmt(r.totalRestoredAmount, dec),
        deficitRay: r.totalDeficitRay,
      };
    }),
    ...(d.hubSpokeFlows ? { recentFlows: d.hubSpokeFlows } : {}),
  };
}

// --- 5. User risk premium + activity ---------------------------------------
export async function getUserActivity(a: { network: V4Network; user: string; limit?: number }) {
  const user = requireAddress(a.user, "user");
  const limit = Math.min(a.limit ?? 25, 200);
  const query = `query Q($user: ID!, $u: String!, $limit: Int!) {
    ${META}
    user(id: $user) {
      latestRiskPremium latestRiskPremiumSpoke { id }
      riskPremiumHistory(first: $limit, orderBy: block, orderDirection: desc) { riskPremium spoke { id } block timestamp txHash }
      liquidationsAsUser(first: $limit, orderBy: timestamp, orderDirection: desc) { txHash timestamp liquidator debtAmountRestored collateralAmountRemoved }
    }
    userActivities(first: $limit, orderBy: timestamp, orderDirection: desc, where: { user: $u }) {
      type amount shares totalAmountRepaid usingAsCollateral caller timestamp txHash
      spoke { id } reserve { reserveId assetId }
    }
  }`;
  const d = await q<Meta & { user: any; userActivities: any[] }>(a.network, query, { user, u: user, limit });
  const latest = riskPremiumNote(d.user?.latestRiskPremium ?? null);
  return {
    ...source(a.network), syncedBlock: d._meta?.block?.number ?? null, user,
    found: Boolean(d.user) || d.userActivities.length > 0,
    latestRiskPremium: d.user?.latestRiskPremium ?? null,
    latestRiskPremiumBps: latest.riskPremiumBps,
    latestRiskPremiumPct: latest.riskPremiumPct,
    latestRiskPremiumSpoke: d.user?.latestRiskPremiumSpoke?.id ?? null,
    riskPremiumHistory: (d.user?.riskPremiumHistory ?? []).map((row: any) => ({
      ...row,
      ...riskPremiumNote(row.riskPremium),
    })),
    liquidations: d.user?.liquidationsAsUser ?? [],
    activities: d.userActivities,
    riskPremiumUnit: "BPS (10000 = 100%). Not ray.",
  };
}

// --- 6. Treasury events ----------------------------------------------------
export async function getTreasuryEvents(a: { network: V4Network; sinceHours?: number; limit?: number }) {
  const limit = Math.min(a.limit ?? 25, 200);
  const query = `query Q($limit: Int!, $since: BigInt!) {
    ${META}
    feeMints(first: $limit, orderBy: timestamp, orderDirection: desc, where: { timestamp_gte: $since }) { feeReceiver shares assets timestamp txHash hub { id name } hubAsset { assetId underlying decimals } }
    sweeps(first: $limit, orderBy: timestamp, orderDirection: desc, where: { timestamp_gte: $since }) { reinvestmentController amount timestamp txHash hub { id name } hubAsset { assetId underlying decimals } }
    reclaims(first: $limit, orderBy: timestamp, orderDirection: desc, where: { timestamp_gte: $since }) { reinvestmentController amount timestamp txHash hub { id name } hubAsset { assetId underlying decimals } }
    deficitEliminateds(first: $limit, orderBy: timestamp, orderDirection: desc, where: { timestamp_gte: $since }) { shares deficitAmountRay timestamp txHash hub { id name } callerSpoke { id } coveredSpoke { id } hubAsset { assetId underlying decimals } }
    spokeReportedDeficits(first: $limit, orderBy: timestamp, orderDirection: desc, where: { timestamp_gte: $since }) { drawnShares timestamp txHash spoke { id } user { id } reserve { reserveId assetId } }
  }`;
  const d = await q<Meta & Record<string, any[]>>(a.network, query, { limit, since: since(a.sinceHours) });
  const tag = (type: string, rows: any[]) => rows.map((r) => ({ type, ...r,
    amountFormatted: fmt(r.assets ?? r.amount, r.hubAsset?.decimals) }));
  const events = [
    ...tag("FeeMint", d.feeMints), ...tag("Sweep", d.sweeps), ...tag("Reclaim", d.reclaims),
    ...tag("DeficitEliminated", d.deficitEliminateds), ...tag("ReportDeficit", d.spokeReportedDeficits),
  ].sort((x, y) => Number(y.timestamp) - Number(x.timestamp)).slice(0, limit);
  return {
    ...source(a.network), syncedBlock: d._meta?.block?.number ?? null,
    counts: { feeMints: d.feeMints.length, sweeps: d.sweeps.length, reclaims: d.reclaims.length,
      deficitEliminateds: d.deficitEliminateds.length, reportedDeficits: d.spokeReportedDeficits.length },
    events,
  };
}
