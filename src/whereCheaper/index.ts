import { WHERE_CHEAPER_CHAINS } from "./chains.js";
import {
  comparePosition,
  DEFAULT_MIN_APR_DELTA_PCT,
  DEFAULT_MIN_HEALTH_FACTOR,
  RECIPE_GAP,
} from "./compare.js";
import { loadWhereCheaper } from "./sources.js";
import type { WhereCheaperInput, WhereCheaperResult } from "./types.js";

const STANDING_GAPS = [
  "Ethereum mainnet only. Base, Arbitrum, Optimism, and Polygon are registry entries and are not queried.",
  "Spark Lend Ethereum (subgraph GbKdmBe4ycCYCQLQSjqGg6UHYoYfbyJyq5WrG35pv1si) and Compound V3 Ethereum (subgraph AwoxEZbiWLvv6e3QdvdMZw4WDURdGbvPfHmZRc8Dpfz9) were last published years ago and had no gateway queries in the last 30 days, so they are not used for rates.",
  "Morpho Blue rates come from https://api.morpho.org/graphql, not a Graph subgraph. That GraphQL API is scheduled to shut down on 2027-01-31.",
  "No Fluid lending subgraph was found. Vaults and fTokens come from api.fluid.instadapp.io. Two-token smart vaults are omitted.",
  "Liquity V2 uses the public stats API. The average trove rate is not an offered borrow APY, debt is BOLD, and the payload has no minimum collateral ratio.",
  "Maker vaults are read from vat, jug, and spot. Debt is DAI. The MakerDAO Ethereum subgraph had no recent gateway queries and is not used.",
  "Sky is the sUSDS savings rate only. There is no Sky borrow market in this read.",
  "Aave V4 rates come from the Aave API. That payload has no max LTV or liquidation threshold, so a V4 move is not recommended.",
  RECIPE_GAP,
];

export async function whereIsCheaper(input: WhereCheaperInput = {}): Promise<WhereCheaperResult> {
  const chainKey = input.chain ?? "ethereum";
  const chain = WHERE_CHEAPER_CHAINS[chainKey];
  if (!chain) {
    throw new Error(`Unknown chain "${chainKey}". Known chains: ${Object.keys(WHERE_CHEAPER_CHAINS).join(", ")}.`);
  }
  const minAprDeltaPct = input.minAprDeltaPct ?? DEFAULT_MIN_APR_DELTA_PCT;
  const minHealthFactor = input.minHealthFactor ?? DEFAULT_MIN_HEALTH_FACTOR;
  if (!Number.isFinite(minAprDeltaPct) || minAprDeltaPct < 0) {
    throw new Error("minAprDeltaPct must be zero or a positive number of percentage points.");
  }
  if (!Number.isFinite(minHealthFactor) || minHealthFactor < 1) {
    throw new Error("minHealthFactor must be at least 1.");
  }

  if (chain.status !== "supported") {
    return {
      chain: chainKey,
      chainId: chain.chainId,
      fetchedAt: new Date().toISOString(),
      position: null,
      suggestion: null,
      suggestions: [],
      supplySuggestions: [],
      blocked: [],
      otherDebtAsset: [],
      referenceRates: [],
      sources: [],
      gaps: [
        `${chain.label} is not queried yet. where_is_cheaper reads Ethereum mainnet only. Add a fetcher and mark the chain supported in src/whereCheaper/chains.ts before returning rates.`,
        ...STANDING_GAPS,
      ],
      notes: ["No rates were read for this chain."],
      defisaverRecipe: { status: "separate-tool", note: RECIPE_GAP },
    };
  }

  if (input.userAddress && ((input.collateral?.length ?? 0) > 0 || (input.debt?.length ?? 0) > 0)) {
    throw new Error("Pass either userAddress or collateral and debt, not both.");
  }

  const loaded = await loadWhereCheaper(input);
  const compared = comparePosition(loaded.position, loaded.quotes, { minAprDeltaPct, minHealthFactor });
  return {
    chain: chainKey,
    chainId: chain.chainId,
    fetchedAt: new Date().toISOString(),
    position: loaded.position,
    ...compared,
    notes: [...loaded.notes, ...compared.notes],
    sources: loaded.reports,
    gaps: STANDING_GAPS,
    defisaverRecipe: { status: "separate-tool", note: RECIPE_GAP },
  };
}

export { WHERE_CHEAPER_CHAINS, WHERE_CHEAPER_CHAIN_NAMES } from "./chains.js";
export { comparePosition, fitMarket, RECIPE_GAP } from "./compare.js";
export { oracleToUsd, applyLiveOraclePrices } from "./sources.js";
export type { WhereCheaperInput, WhereCheaperResult } from "./types.js";
