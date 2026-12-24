// Aave V4 subgraph extras — high-value data AaveKit's API doesn't expose.
// Default network remains Ethereum. Pass network: "avalanche" for the Avalanche deployment.

import { queryV4Network, v4Target, V4_OMNIGRAPH_DEPLOYMENT_ID } from "./v4Config.js";
import { requireAddress, requireTxHash } from "./inputCheck.js";
import { resolveHub, type V4SubgraphNetwork } from "./v4Registry.js";
import { resolveSpokeOrAddress as resolveSpokeLoose } from "./v4Resolve.js";
export { V4_OMNIGRAPH_DEPLOYMENT_ID };

interface MetaBlock {
  _meta?: { block?: { number: number } };
}

function networkOf(network?: V4SubgraphNetwork): V4SubgraphNetwork {
  return network ?? "ethereum";
}

function source(network: V4SubgraphNetwork) {
  const t = v4Target(network);
  return {
    network,
    chainId: t.chainId,
    [t.kind === "subgraph" ? "subgraphId" : "deployment"]: t.id,
  };
}

function bps(raw: string | null | undefined) {
  if (raw == null) return { riskPremiumBps: null, riskPremiumPct: null };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { riskPremiumBps: null, riskPremiumPct: null };
  return { riskPremiumBps: n, riskPremiumPct: n / 100 };
}

// ---------------------------------------------------------------------------
// 1. User risk-premium trajectory
// ---------------------------------------------------------------------------

export interface UserRiskTrajectoryArgs {
  userAddress: string;
  limit?: number;
  network?: V4SubgraphNetwork;
}

export interface UserRiskSnapshot {
  riskPremium: string;
  riskPremiumBps: number | null;
  riskPremiumPct: number | null;
  spoke: string;
  block: number;
  timestamp: number;
  txHash: string;
}

export interface UserRiskTrajectoryResult {
  user: string;
  latestRiskPremium: string | null;
  latestRiskPremiumBps: number | null;
  latestRiskPremiumPct: number | null;
  latestRiskPremiumSpoke: string | null;
  history: UserRiskSnapshot[];
  syncedBlock: number | null;
  network: V4SubgraphNetwork;
  chainId: number;
}

export async function getV4UserRiskTrajectory(
  args: UserRiskTrajectoryArgs
): Promise<UserRiskTrajectoryResult> {
  const network = networkOf(args.network);
  const limit = Math.min(args.limit ?? 50, 500);
  const user = requireAddress(args.userAddress, "userAddress");
  const query = `query Q($user: Bytes!, $limit: Int!) {
    _meta { block { number } }
    user(id: $user) {
      latestRiskPremium
      latestRiskPremiumSpoke { id }
      riskPremiumHistory(first: $limit, orderBy: block, orderDirection: desc) {
        riskPremium spoke { id } block timestamp txHash
      }
    }
  }`;
  const data = (await queryV4Network(network, query, { user, limit })) as MetaBlock & {
    user?: {
      latestRiskPremium: string;
      latestRiskPremiumSpoke: { id: string } | null;
      riskPremiumHistory: Array<{
        riskPremium: string;
        spoke: { id: string };
        block: string;
        timestamp: string;
        txHash: string;
      }>;
    } | null;
  };
  const u = data.user;
  const latest = bps(u?.latestRiskPremium ?? null);
  const t = v4Target(network);
  return {
    user,
    latestRiskPremium: u?.latestRiskPremium ?? null,
    latestRiskPremiumBps: latest.riskPremiumBps,
    latestRiskPremiumPct: latest.riskPremiumPct,
    latestRiskPremiumSpoke: u?.latestRiskPremiumSpoke?.id ?? null,
    history: (u?.riskPremiumHistory ?? []).map((s) => ({
      riskPremium: s.riskPremium,
      ...bps(s.riskPremium),
      spoke: s.spoke.id,
      block: parseInt(s.block, 10),
      timestamp: parseInt(s.timestamp, 10),
      txHash: s.txHash,
    })),
    syncedBlock: data._meta?.block?.number ?? null,
    network,
    chainId: t.chainId,
  };
}

// ---------------------------------------------------------------------------
// 2. Liquidation post-mortem (by tx hash OR by user)
// ---------------------------------------------------------------------------

export interface LiquidationPostmortemArgs {
  txHash?: string;
  userAddress?: string;
  limit?: number;
  network?: V4SubgraphNetwork;
}

export interface LiquidationRecord {
  txHash: string;
  block: number;
  timestamp: number;
  spoke: string;
  collateralReserve: string;
  debtReserve: string;
  user: string;
  liquidator: string;
  receiveShares: boolean;
  debtAmountRestored: string;
  drawnSharesLiquidated: string;
  collateralAmountRemoved: string;
  collateralSharesLiquidated: string;
  collateralSharesToLiquidator: string;
  premiumSharesDelta: string;
  premiumOffsetRayDelta: string;
  restoredPremiumRay: string;
}

export interface LiquidationPostmortemResult {
  liquidations: LiquidationRecord[];
  syncedBlock: number | null;
  filterApplied: LiquidationPostmortemArgs;
  network: V4SubgraphNetwork;
  chainId: number;
}

export async function getV4LiquidationPostmortem(
  args: LiquidationPostmortemArgs
): Promise<LiquidationPostmortemResult> {
  if (!args.txHash && !args.userAddress) {
    throw new Error("Provide either txHash or userAddress.");
  }
  const network = networkOf(args.network);
  const limit = Math.min(args.limit ?? 25, 200);
  const txHash = args.txHash ? requireTxHash(args.txHash) : undefined;
  const userAddress = args.userAddress ? requireAddress(args.userAddress, "userAddress") : undefined;
  const whereParts: string[] = [];
  if (txHash) whereParts.push(`txHash: "${txHash}"`);
  if (userAddress) whereParts.push(`user: "${userAddress}"`);
  const where = whereParts.length ? `, where: { ${whereParts.join(", ")} }` : "";

  const query = `{
    _meta { block { number } }
    liquidationCalls(first: ${limit}, orderBy: block, orderDirection: desc${where}) {
      txHash block timestamp
      spoke { id } collateralReserve { id } debtReserve { id }
      user { id } liquidator receiveShares
      debtAmountRestored drawnSharesLiquidated
      collateralAmountRemoved collateralSharesLiquidated collateralSharesToLiquidator
      premiumSharesDelta premiumOffsetRayDelta restoredPremiumRay
    }
  }`;
  const data = (await queryV4Network(network, query)) as MetaBlock & {
    liquidationCalls: Array<{
      txHash: string; block: string; timestamp: string;
      spoke: { id: string }; collateralReserve: { id: string }; debtReserve: { id: string };
      user: { id: string }; liquidator: string; receiveShares: boolean;
      debtAmountRestored: string; drawnSharesLiquidated: string;
      collateralAmountRemoved: string; collateralSharesLiquidated: string;
      collateralSharesToLiquidator: string;
      premiumSharesDelta: string; premiumOffsetRayDelta: string; restoredPremiumRay: string;
    }>;
  };
  const liquidations = (data.liquidationCalls ?? []).map((l) => ({
    txHash: l.txHash, block: parseInt(l.block, 10), timestamp: parseInt(l.timestamp, 10),
    spoke: l.spoke.id, collateralReserve: l.collateralReserve.id, debtReserve: l.debtReserve.id,
    user: l.user.id, liquidator: l.liquidator, receiveShares: l.receiveShares,
    debtAmountRestored: l.debtAmountRestored,
    drawnSharesLiquidated: l.drawnSharesLiquidated,
    collateralAmountRemoved: l.collateralAmountRemoved,
    collateralSharesLiquidated: l.collateralSharesLiquidated,
    collateralSharesToLiquidator: l.collateralSharesToLiquidator,
    premiumSharesDelta: l.premiumSharesDelta,
    premiumOffsetRayDelta: l.premiumOffsetRayDelta,
    restoredPremiumRay: l.restoredPremiumRay,
  }));
  if (txHash && liquidations.length === 0) {
    throw new Error(`No V4 liquidation found for txHash ${txHash} on ${network}.`);
  }
  return {
    liquidations,
    syncedBlock: data._meta?.block?.number ?? null,
    filterApplied: { ...args, txHash, userAddress, network },
    ...source(network),
  };
}

// ---------------------------------------------------------------------------
// 3. Treasury flows (FeeMint, Sweep, Reclaim, DeficitEliminated)
// ---------------------------------------------------------------------------

export interface TreasuryFlowsArgs {
  hubName?: string;
  sinceMinutes?: number;
  limit?: number;
  network?: V4SubgraphNetwork;
}

export interface FeeMintRow {
  type: "FEE_MINT";
  txHash: string; block: number; timestamp: number;
  hubAsset: string; feeReceiver: string;
  shares: string; assets: string;
}
export interface SweepRow {
  type: "SWEEP";
  txHash: string; block: number; timestamp: number;
  hubAsset: string; reinvestmentController: string; amount: string;
}
export interface ReclaimRow {
  type: "RECLAIM";
  txHash: string; block: number; timestamp: number;
  hubAsset: string; reinvestmentController: string; amount: string;
}
export interface DeficitEliminatedRow {
  type: "DEFICIT_ELIMINATED";
  txHash: string; block: number; timestamp: number;
  hubAsset: string; callerSpoke: string; coveredSpoke: string;
  shares: string; deficitAmountRay: string;
}

export type TreasuryRow = FeeMintRow | SweepRow | ReclaimRow | DeficitEliminatedRow;

export interface TreasuryFlowsResult {
  rows: TreasuryRow[];
  syncedBlock: number | null;
  filterApplied: TreasuryFlowsArgs & { hubAddress?: string };
  network: V4SubgraphNetwork;
  chainId: number;
}

export async function getV4TreasuryFlows(
  args: TreasuryFlowsArgs
): Promise<TreasuryFlowsResult> {
  const network = networkOf(args.network);
  const limit = Math.min(args.limit ?? 25, 200);
  const filters: string[] = [];
  let hubAddress: string | undefined;
  if (args.hubName) {
    hubAddress = resolveHub(network, args.hubName).address;
    filters.push(`hub: "${hubAddress}"`);
  }
  if (args.sinceMinutes && args.sinceMinutes > 0) {
    const since = Math.floor(Date.now() / 1000) - args.sinceMinutes * 60;
    filters.push(`timestamp_gte: "${since}"`);
  }
  const where = filters.length ? `, where: { ${filters.join(", ")} }` : "";

  const query = `{
    _meta { block { number } }
    feeMints(first: ${limit}, orderBy: block, orderDirection: desc${where}) {
      txHash block timestamp feeReceiver shares assets
      hubAsset { id }
    }
    sweeps(first: ${limit}, orderBy: block, orderDirection: desc${where}) {
      txHash block timestamp reinvestmentController amount
      hubAsset { id }
    }
    reclaims(first: ${limit}, orderBy: block, orderDirection: desc${where}) {
      txHash block timestamp reinvestmentController amount
      hubAsset { id }
    }
    deficitEliminateds(first: ${limit}, orderBy: block, orderDirection: desc${where}) {
      txHash block timestamp shares deficitAmountRay
      hubAsset { id } callerSpoke { id } coveredSpoke { id }
    }
  }`;

  const data = (await queryV4Network(network, query)) as MetaBlock & {
    feeMints: Array<{ txHash: string; block: string; timestamp: string; feeReceiver: string; shares: string; assets: string; hubAsset: { id: string } }>;
    sweeps: Array<{ txHash: string; block: string; timestamp: string; reinvestmentController: string; amount: string; hubAsset: { id: string } }>;
    reclaims: Array<{ txHash: string; block: string; timestamp: string; reinvestmentController: string; amount: string; hubAsset: { id: string } }>;
    deficitEliminateds: Array<{ txHash: string; block: string; timestamp: string; shares: string; deficitAmountRay: string; hubAsset: { id: string }; callerSpoke: { id: string }; coveredSpoke: { id: string } }>;
  };

  const rows: TreasuryRow[] = [];
  for (const r of data.feeMints ?? []) {
    rows.push({
      type: "FEE_MINT", txHash: r.txHash, block: parseInt(r.block, 10),
      timestamp: parseInt(r.timestamp, 10), hubAsset: r.hubAsset.id,
      feeReceiver: r.feeReceiver, shares: r.shares, assets: r.assets,
    });
  }
  for (const r of data.sweeps ?? []) {
    rows.push({
      type: "SWEEP", txHash: r.txHash, block: parseInt(r.block, 10),
      timestamp: parseInt(r.timestamp, 10), hubAsset: r.hubAsset.id,
      reinvestmentController: r.reinvestmentController, amount: r.amount,
    });
  }
  for (const r of data.reclaims ?? []) {
    rows.push({
      type: "RECLAIM", txHash: r.txHash, block: parseInt(r.block, 10),
      timestamp: parseInt(r.timestamp, 10), hubAsset: r.hubAsset.id,
      reinvestmentController: r.reinvestmentController, amount: r.amount,
    });
  }
  for (const r of data.deficitEliminateds ?? []) {
    rows.push({
      type: "DEFICIT_ELIMINATED", txHash: r.txHash, block: parseInt(r.block, 10),
      timestamp: parseInt(r.timestamp, 10), hubAsset: r.hubAsset.id,
      callerSpoke: r.callerSpoke.id, coveredSpoke: r.coveredSpoke.id,
      shares: r.shares, deficitAmountRay: r.deficitAmountRay,
    });
  }
  rows.sort((a, b) => b.block - a.block);
  return {
    rows: rows.slice(0, limit),
    syncedBlock: data._meta?.block?.number ?? null,
    filterApplied: { ...args, network, hubAddress },
    ...source(network),
  };
}

// ---------------------------------------------------------------------------
// 4. Spoke config history (liquidation parameters governance trail)
// ---------------------------------------------------------------------------

export interface SpokeConfigHistoryArgs {
  spokeAddress: string;
  limit?: number;
  network?: V4SubgraphNetwork;
}

export interface SpokeConfigSnapshot {
  targetHealthFactor: string;
  healthFactorForMaxBonus: string;
  liquidationBonusFactor: number;
  block: number;
  timestamp: number;
  txHash: string;
}

export interface SpokeConfigHistoryResult {
  spoke: string;
  spokeName: string | null;
  current: SpokeConfigSnapshot | null;
  history: SpokeConfigSnapshot[];
  syncedBlock: number | null;
  network: V4SubgraphNetwork;
  chainId: number;
}

export async function getV4SpokeConfigHistory(
  args: SpokeConfigHistoryArgs
): Promise<SpokeConfigHistoryResult> {
  const network = networkOf(args.network);
  const limit = Math.min(args.limit ?? 50, 500);
  const resolved = resolveSpokeLoose(network, args.spokeAddress);
  const spoke = resolved.address;
  const query = `query Q($spoke: Bytes!, $limit: Int!) {
    _meta { block { number } }
    spokeLiquidationConfig(id: $spoke) {
      targetHealthFactor healthFactorForMaxBonus liquidationBonusFactor
      updatedAtBlock updatedAtTx
      history(first: $limit, orderBy: block, orderDirection: desc) {
        targetHealthFactor healthFactorForMaxBonus liquidationBonusFactor
        block timestamp txHash
      }
    }
  }`;
  const data = (await queryV4Network(network, query, { spoke, limit })) as MetaBlock & {
    spokeLiquidationConfig?: {
      targetHealthFactor: string; healthFactorForMaxBonus: string;
      liquidationBonusFactor: number; updatedAtBlock: string; updatedAtTx: string;
      history: Array<{
        targetHealthFactor: string; healthFactorForMaxBonus: string;
        liquidationBonusFactor: number;
        block: string; timestamp: string; txHash: string;
      }>;
    } | null;
  };
  const cfg = data.spokeLiquidationConfig;
  if (!cfg) {
    throw new Error(
      `No liquidation config for spoke ${resolved.displayName} (${spoke}) on ${network}.`
    );
  }
  const current: SpokeConfigSnapshot = {
    targetHealthFactor: cfg.targetHealthFactor,
    healthFactorForMaxBonus: cfg.healthFactorForMaxBonus,
    liquidationBonusFactor: cfg.liquidationBonusFactor,
    block: parseInt(cfg.updatedAtBlock, 10),
    timestamp: 0,
    txHash: cfg.updatedAtTx,
  };
  return {
    spoke,
    spokeName: resolved.name === "unknown" ? null : resolved.displayName,
    current,
    history: (cfg.history ?? []).map((h) => ({
      targetHealthFactor: h.targetHealthFactor,
      healthFactorForMaxBonus: h.healthFactorForMaxBonus,
      liquidationBonusFactor: h.liquidationBonusFactor,
      block: parseInt(h.block, 10),
      timestamp: parseInt(h.timestamp, 10),
      txHash: h.txHash,
    })),
    syncedBlock: data._meta?.block?.number ?? null,
    ...source(network),
  };
}
