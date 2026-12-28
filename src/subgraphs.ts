import { queryChain, querySubgraphId } from "./graphClient.js";

export interface ChainConfig {
  name: string;
  chain: string;
  version: string;
  subgraphId: string;
  /**
   * How `subgraphId` is queried. "subgraph" uses gateway /subgraphs/id/ (follows
   * republishes). Default "deployment" uses /deployments/id/ (pinned IPFS hash).
   */
  idKind?: "subgraph" | "deployment";
  queries30d: number;
  description: string;
  keyEntities: string[];
  isGovernance?: boolean;
  hasIsPaused?: boolean; // false = V2-style schema, no isPaused field
  /**
   * Avalanche V2: totalLiquidity and totalDeposits are negative on some reserves
   * (USDC.e, WAVAX, USDT.e, DAI.e). Reported TVL is availableLiquidity + total debt.
   */
  tvlFromAvailablePlusDebt?: boolean;
}

// All subgraph IDs sourced directly from The Graph — sorted by 30-day query volume.
//
// Lending protocol schema (V3): reserves, userReserves, borrows, supplies, repays,
//   liquidationCalls, flashLoans, pool, protocol
// Lending protocol schema (V2): same but uses "deposit" instead of "supply"
// Rate fields (liquidityRate, variableBorrowRate): RAY units (1e27) APR.
//   Compounded APY % = ((1 + (rate / 1e27) / 31536000) ^ 31536000 - 1) * 100
//   The linear rate / 1e27 * 100 figure is APR and runs ~0.1 pp below the Aave UI.
// Amount fields: native token units → divide by 10^decimals for human-readable
//
// Governance schema (governance-v3): proposals, proposalVotes, payloads,
//   votingPortals, votingConfigs, proposalMetadata_collection
export const CHAINS: Record<string, ChainConfig> = {
  ethereum: {
    name: "AAVE Protocol V3 Ethereum",
    chain: "Ethereum",
    version: "v3",
    subgraphId: "QmX2VfvEspbShTdcjefWeG3CKBVXKWm9naxH6TVhqPb9qY",
    queries30d: 21_600_000,
    description:
      "AAVE V3 on Ethereum mainnet — highest query volume (21.6M/30d). " +
      "The primary and most liquid AAVE deployment. Ideal for querying reserves, " +
      "user health factors, ETH/WBTC/stablecoin lending rates, and liquidation data.",
    keyEntities: [
      "reserve (symbol, totalLiquidity, availableLiquidity, liquidityRate, variableBorrowRate, baseLTVasCollateral, reserveLiquidationThreshold, price { priceInEth })",
      "userReserve (currentATokenBalance, currentVariableDebt, currentStableDebt, currentTotalDebt, usageAsCollateralEnabledOnUser)",
      "borrow (user, reserve, amount, borrowRate, borrowRateMode, txHash, timestamp)",
      "supply (user, reserve, amount, txHash, timestamp)",
      "repay (user, reserve, amount, txHash, timestamp)",
      "liquidationCall (collateralReserve, principalReserve, liquidator, user, collateralAmount, principalAmount, liquidatedCollateralAmount)",
      "flashLoan (reserve, initiator, amount, totalFee, timestamp)",
    ],
  },
  base: {
    name: "Aave V3 Base",
    chain: "Base",
    version: "v3",
    subgraphId: "QmXZ53Kzz3L2LvvbGve2ebtLKWMhjjB1a3U2jnUj2YwGCW",
    queries30d: 5_618_153,
    description:
      "AAVE V3 on Base — 5.6M queries/30d. Fast-growing deployment on Coinbase's L2. " +
      "Good for cbETH, USDbC, and other Base-native asset lending rates.",
    keyEntities: [
      "reserve / userReserve / borrow / supply / repay / liquidationCall / flashLoan",
    ],
  },
  arbitrum: {
    name: "AAVE Protocol V3 Arbitrum",
    chain: "Arbitrum",
    version: "v3",
    subgraphId: "Qmdn5hAZZj3wmWVuksXHtua3E6aWftCDeTFcW8YQ8Lu6pB",
    queries30d: 5_600_000,
    description:
      "AAVE V3 on Arbitrum — 5.6M queries/30d. Major L2 deployment with deep ARB ecosystem liquidity.",
    keyEntities: [
      "reserve / userReserve / borrow / supply / repay / liquidationCall / flashLoan",
    ],
  },
  polygon: {
    name: "AAVE Protocol V3 Polygon",
    chain: "Polygon",
    version: "v3",
    subgraphId: "QmceoHP3ekxJ6JYqAXhqrVgv8rb9WXumrGe1ZhVZah8Ar5",
    queries30d: 2_000_000,
    description:
      "AAVE V3 on Polygon — 2M queries/30d. Established deployment with deep stablecoin liquidity.",
    keyEntities: [
      "reserve / userReserve / borrow / supply / repay / liquidationCall / flashLoan",
    ],
  },
  optimism: {
    name: "AAVE Protocol V3 Optimism",
    chain: "Optimism",
    version: "v3",
    subgraphId: "QmScPH3aFxzFgrie8MMDU4QtFu3CE7nTfsRfSQXiccxBPh",
    queries30d: 1_800_000,
    description:
      "AAVE V3 on Optimism — 1.8M queries/30d. OP ecosystem lending and borrowing.",
    keyEntities: [
      "reserve / userReserve / borrow / supply / repay / liquidationCall / flashLoan",
    ],
  },
  "ethereum-v2": {
    name: "AAVE Protocol V2 Ethereum",
    chain: "Ethereum",
    version: "v2",
    subgraphId: "QmdEuhCPTFx5q1Vf7jPQDVGQDpC34KYry82yb3NPc9sK6a",
    queries30d: 701_200,
    description:
      "AAVE V2 on Ethereum mainnet — legacy V2 deployment. " +
      "NOTE: uses 'deposit' entity instead of 'supply' for deposit events.",
    keyEntities: [
      "reserve / userReserve / borrow / deposit (NOT supply) / repay / liquidationCall / flashLoan",
    ],
    hasIsPaused: false,
  },
  avalanche: {
    name: "AAVE Protocol V3 Avalanche",
    chain: "Avalanche",
    version: "v3",
    // Subgraph ID, not a pinned deployment. Gateway resolves /subgraphs/id/.
    // Verified deployment at registration: QmdDSA73QkFAvRZqtRoHgLvxonuSZTuJhoWkmBtEdVuTmz.
    subgraphId: "2h9woxy8RTjHu1HJsCEnmzpPHFArU33avmUh4f71JpVn",
    idKind: "subgraph",
    queries30d: 1_200_000,
    description:
      "AAVE V3 on Avalanche (AVAX C-Chain) — 1.2M queries/30d. " +
      "Official aave/protocol-subgraphs schema, queried by subgraph ID.",
    keyEntities: [
      "reserve / userReserve / borrow / supply / repay / liquidationCall / flashLoan",
    ],
  },
  "polygon-v2": {
    name: "Aave V2 Matic (Polygon)",
    chain: "Polygon",
    version: "v2",
    subgraphId: "QmNfojj4Wu1DErB9iC6epPZc4K2zQCrm4KJUra3DMQqSNm",
    queries30d: 215_830,
    description:
      "AAVE V2 on Polygon — 215K queries/30d. Legacy V2 deployment. " +
      "NOTE: uses 'deposit' entity instead of 'supply' for deposit events.",
    keyEntities: [
      "reserve / userReserve / borrow / deposit (NOT supply) / repay / liquidationCall / flashLoan",
    ],
    hasIsPaused: false,
  },
  "avalanche-v2": {
    name: "AAVE Protocol V2 Avalanche",
    chain: "Avalanche",
    version: "v2",
    // Subgraph ID, not a pinned deployment. Gateway resolves /subgraphs/id/.
    // Verified deployment at registration: QmXhWmYZyEr8PGEic8F739wVqvMYxHLD7jke69RXmwQU95.
    subgraphId: "EZvK18pMhwiCjxwesRLTg81fP33WnR6BnZe5Cvma3H1C",
    idKind: "subgraph",
    queries30d: 133_000,
    description:
      "AAVE V2 on Avalanche (AVAX C-Chain) — 133K queries/30d. Legacy V2 deployment. " +
      "NOTE: uses 'deposit' entity instead of 'supply'. " +
      "totalLiquidity and totalDeposits are negative on some reserves (USDC.e, WAVAX, USDT.e, DAI.e); " +
      "reported TVL is availableLiquidity + total debt.",
    keyEntities: [
      "reserve / userReserve / borrow / deposit (NOT supply) / repay / liquidationCall / flashLoan",
    ],
    hasIsPaused: false,
    tvlFromAvailablePlusDebt: true,
  },
  governance: {
    name: "AAVE Governance V3 (Ethereum)",
    chain: "Ethereum",
    version: "governance-v3",
    subgraphId: "QmRyQo7xz4P3WvthdVzfkhwSzfwa8Uku1qrcyJCAN6RAWS",
    queries30d: 486_000,
    description:
      "AAVE Governance V3 on Ethereum — 486K queries/30d. Tracks all AAVE governance proposals, " +
      "voting activity, payloads, and voting portal configuration. " +
      "DIFFERENT SCHEMA from lending subgraphs — use get_governance_proposals and get_proposal_votes tools.",
    keyEntities: [
      "proposal (proposalId, creator, accessLevel, ipfsHash, state, votingDuration, votes { forVotes, againstVotes }, proposalMetadata { title })",
      "proposalVotes_collection (voter, votingPower, support, timestamp)",
      "payload (id, accessLevel, state, executionTime, transactions)",
      "votingPortal (chainId, votingStrategy, votingMachineAddress)",
      "votingConfig (accessLevel, cooldownBeforeVotingStart, votingDuration, quorum)",
      "proposalMetadata_collection (proposalId, title, rawContent)",
    ],
    isGovernance: true,
  },
};

export const CHAIN_NAMES = Object.keys(CHAINS) as [string, ...string[]];
export const LENDING_CHAIN_NAMES = Object.keys(CHAINS).filter(
  (k) => !CHAINS[k].isGovernance
) as [string, ...string[]];

/**
 * Extra Graph subgraphs that are not V2/V3 lending or Governance V3.
 * Queried by permanent subgraph ID (`/subgraphs/id/`) so republishes stay current.
 *
 * Combined Graph registry (20):
 *   10 V2/V3 + Governance V3 (`CHAINS`)
 *   + 5 Risk Intelligence (`LIQUIDATION_RISK_CHAINS`)
 *   + 3 Aave V4 (Ethereum, Base, Avalanche)
 *   + 2 below
 */
export interface ExtraSubgraphConfig {
  name: string;
  chain: string;
  version: string;
  subgraphId: string;
  idKind: "subgraph";
  queries30d: number;
  description: string;
  keyEntities: string[];
}

export const EXTRA_SUBGRAPHS: Record<string, ExtraSubgraphConfig> = {
  "deficit-recovery-ethereum": {
    name: "Aave V3 Ethereum Deficit & Recovery",
    chain: "Ethereum",
    version: "deficit-recovery-v0.2.0",
    subgraphId: "7P8rxnUoaFbEXa2vYtopJHhRE8ontaoUndH4M8Q4BpKx",
    idKind: "subgraph",
    queries30d: 0,
    description:
      "Aave V3 Ethereum Deficit & Recovery v0.2.0 — protocol bad debt created, " +
      "covered, still outstanding, and peak deficit per reserve, plus deficit " +
      "episodes and movements. Queried by subgraph ID.",
    keyEntities: [
      "reserve (token { symbol decimals }, createdNormalized, coveredNormalized, outstandingNormalized, peakNormalized, episodesCount, current)",
      "episode (openedAt, closedAt, durationSeconds, active, created, covered, outstanding, peak, coveragePpm)",
      "movement (kind, borrower, caller, amount, before, after, opened, closed, tx, logIndex, sequence)",
      "reserveDay (day, opening, created, covered, netChange, closing, peak, movements)",
      "token (symbol, name, decimals)",
    ],
  },
  "governance-risk-ethereum": {
    name: "Aave V3 Ethereum Governance Risk",
    chain: "Ethereum",
    version: "governance-risk-v0.2.0",
    subgraphId: "9tCMX6S4hPFZeg6WXQf5WJFR8ZWuKZfETB2PsuZCpV57",
    idKind: "subgraph",
    queries30d: 0,
    description:
      "Aave V3 Ethereum Governance Risk v0.2.0 — current risk parameters and " +
      "historical parameter changes (LTV, liquidation threshold, caps, and related keys). " +
      "Queried by subgraph ID. ParameterChange uses `transaction`, not `transactionHash`.",
    keyEntities: [
      "parameter (subject, token { symbol decimals }, key, unit, lastReported, lastBlock, count)",
      "parameterChange (parameter { id key unit }, subject, token { symbol decimals }, key, unit, eventName, previous, previousSource, value, delta, blockNumber, timestamp, transaction, logIndex, configurator)",
      "token (symbol, name, decimals)",
    ],
  },
};

export const EXTRA_SUBGRAPH_NAMES = Object.keys(EXTRA_SUBGRAPHS) as [string, ...string[]];

/** V2/V3 + governance + 5 risk + 3 V4 + 2 extra risk subgraphs. */
export const GRAPH_SUBGRAPH_COUNT =
  Object.keys(CHAINS).length + 5 + 3 + Object.keys(EXTRA_SUBGRAPHS).length;

/** Query a configured chain. Subgraph IDs follow republishes; deployment IDs stay pinned. */
export async function queryConfiguredChain(
  cfg: ChainConfig,
  query: string,
  variables?: Record<string, unknown>
): Promise<unknown> {
  try {
    if (cfg.idKind === "subgraph") {
      return await querySubgraphId(cfg.subgraphId, query, variables);
    }
    return await queryChain(cfg.subgraphId, query, variables);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/no allocations|subgraph not found/i.test(msg)) {
      throw new Error(
        `${cfg.name} is currently unavailable: ${msg}. ` +
          "The subgraph deployment has no active allocations."
      );
    }
    throw err;
  }
}
