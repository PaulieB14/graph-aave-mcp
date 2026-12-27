/**
 * Aave Governance V3 proposal states.
 *
 * The Governance V3 subgraph stores `Proposal.state` as the on-chain enum
 * integer from IGovernanceCore.State:
 *   Null=0, Created=1, Active=2, Queued=3, Executed=4, Failed=5,
 *   Cancelled=6, Expired=7.
 *
 * An older off-by-one table (Created=0 … Failed=4) labels every executed
 * proposal as Failed and makes an Executed filter miss those rows.
 */

export const GOVERNANCE_V3_STATES = [
  "Null",
  "Created",
  "Active",
  "Queued",
  "Executed",
  "Failed",
  "Cancelled",
  "Expired",
] as const;

export type GovernanceV3StateName = (typeof GOVERNANCE_V3_STATES)[number];

const STATE_BY_NAME = new Map<string, number>(
  GOVERNANCE_V3_STATES.map((name, index) => [name.toLowerCase(), index])
);

/** American spelling used by some callers and explorers. */
STATE_BY_NAME.set("canceled", 6);

export function governanceStateName(state: unknown): GovernanceV3StateName | "Unknown" {
  const n = typeof state === "number" ? state : typeof state === "string" && state.trim() !== "" ? Number(state) : NaN;
  if (!Number.isInteger(n) || n < 0 || n >= GOVERNANCE_V3_STATES.length) return "Unknown";
  return GOVERNANCE_V3_STATES[n];
}

/**
 * Accept the subgraph integer or a state name (`Executed`, `4`, `executed`).
 * Returns the integer the subgraph `where: { state }` filter expects.
 */
export function resolveGovernanceStateFilter(state: number | string | undefined): number | undefined {
  if (state === undefined || state === null || state === "") return undefined;
  if (typeof state === "number") {
    if (!Number.isInteger(state) || state < 0 || state >= GOVERNANCE_V3_STATES.length) {
      throw new Error(
        `Unknown governance state ${state}. Use 0–7 or a name: ${GOVERNANCE_V3_STATES.join(", ")}.`
      );
    }
    return state;
  }
  const trimmed = state.trim();
  if (/^\d+$/.test(trimmed)) return resolveGovernanceStateFilter(Number(trimmed));
  const named = STATE_BY_NAME.get(trimmed.toLowerCase());
  if (named == null) {
    throw new Error(
      `Unknown governance state "${state}". Use 0–7 or a name: ${GOVERNANCE_V3_STATES.join(", ")}.`
    );
  }
  return named;
}

interface ProposalRow {
  state?: unknown;
  [key: string]: unknown;
}

/** Attach `stateName` so callers do not have to decode the integer themselves. */
export function annotateGovernanceProposals(data: unknown): unknown {
  if (data == null || typeof data !== "object") return data;
  const root = data as { proposals?: unknown };
  if (!Array.isArray(root.proposals)) return data;
  return {
    ...root,
    proposals: root.proposals.map((row) => {
      if (row == null || typeof row !== "object") return row;
      const proposal = row as ProposalRow;
      return {
        ...proposal,
        stateName: governanceStateName(proposal.state),
      };
    }),
    stateLegend: Object.fromEntries(GOVERNANCE_V3_STATES.map((name, index) => [index, name])),
  };
}
