export interface PositionLeg {
  symbol: string;
  amount: number;
  amountUsd: number | null;
  /** Supply APY for collateral, borrow APY for debt. Null when the source did not return one. */
  apyPct: number | null;
  maxLtv: number | null;
  liquidationThreshold: number | null;
  collateralEnabled: boolean;
}

export interface PositionSnapshot {
  chainId: number;
  protocol: string;
  market: string;
  source: string;
  user: string | null;
  collateral: PositionLeg[];
  debt: PositionLeg[];
  healthFactor: number | null;
  healthFactorSource: string | null;
  collateralUsd: number | null;
  debtUsd: number | null;
}

export interface CollateralParam {
  symbol: string;
  /** On-chain listing when it differs from the canonical symbol, e.g. ETH for WETH. */
  listedAs?: string;
  /** Fraction. 0.8 means 80% max LTV. Null means the source did not provide it. */
  maxLtv: number | null;
  liquidationThreshold: number | null;
  /**
   * Supply APY earned while this asset sits as collateral.
   * 0 when the protocol pays suppliers of the loan asset only.
   * Null when the source did not say.
   */
  supplyApyPct: number | null;
}

export type RateKind = "protocol-apy" | "user-set-average" | "savings-apy";

export interface MarketQuote {
  id: string;
  protocol: string;
  market: string;
  source: string;
  chainId: number;
  kind: "borrow-market" | "supply-only";
  debtSymbol: string | null;
  collateral: CollateralParam[];
  borrowApyPct: number | null;
  supplySymbol: string | null;
  supplyApyPct: number | null;
  availableLiquidityUsd: number | null;
  rateKind: RateKind;
  /** Horizon and other allowlisted markets are closed to a normal wallet. */
  openToUser: boolean;
  /** Same venue as the position. Shown for context, never as a move. */
  isBaseline?: boolean;
  notes: string[];
}

export interface SourceReport {
  protocol: string;
  source: string;
  status: "ok" | "unavailable" | "partial";
  detail: string;
}

export interface ManualLeg {
  symbol: string;
  amount: number;
  amountUsd?: number;
}

export interface WhereCheaperInput {
  chain?: string;
  userAddress?: string;
  collateral?: ManualLeg[];
  debt?: ManualLeg[];
  /** Borrow or supply APY gap, in percentage points, before a move is called cheaper. */
  minAprDeltaPct?: number;
  /** Destination health factor below this is reported but not recommended. */
  minHealthFactor?: number;
}

export interface MoveAssessment {
  protocol: string;
  market: string;
  source: string;
  debtSymbol: string;
  debtUsd: number | null;
  borrowApyPct: number | null;
  baselineBorrowApyPct: number | null;
  borrowDeltaPct: number | null;
  borrowSavingsUsdPerYear: number | null;
  netSavingsUsdPerYear: number | null;
  collateralUsed: string[];
  collateralLeftBehind: string[];
  maxLtv: number | null;
  liquidationThreshold: number | null;
  healthFactor: number | null;
  ltv: number | null;
  availableLiquidityUsd: number | null;
  recommendMove: boolean;
  text: string;
  warnings: string[];
  notes: string[];
}

export interface BlockedMarket {
  protocol: string;
  market: string;
  debtSymbol: string | null;
  borrowApyPct: number | null;
  reason: string;
}

export interface ReferenceRate {
  protocol: string;
  market: string;
  source: string;
  symbol: string;
  side: "supply" | "borrow";
  apyPct: number;
  appliesToPosition: boolean;
  note: string;
}

export interface WhereCheaperResult {
  chain: string;
  chainId: number;
  fetchedAt: string;
  position: PositionSnapshot | null;
  suggestion: MoveAssessment | null;
  suggestions: MoveAssessment[];
  supplySuggestions: MoveAssessment[];
  blocked: BlockedMarket[];
  otherDebtAsset: ReferenceRate[];
  referenceRates: ReferenceRate[];
  sources: SourceReport[];
  gaps: string[];
  notes: string[];
  defisaverRecipe: {
    status: "separate-tool";
    note: string;
  };
}
