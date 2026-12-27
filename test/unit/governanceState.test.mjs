import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GOVERNANCE_V3_STATES,
  annotateGovernanceProposals,
  governanceStateName,
  resolveGovernanceStateFilter,
} from "../../build/governance.js";

test("Governance V3 state integers match IGovernanceCore, including Null=0", () => {
  assert.deepEqual([...GOVERNANCE_V3_STATES], [
    "Null",
    "Created",
    "Active",
    "Queued",
    "Executed",
    "Failed",
    "Cancelled",
    "Expired",
  ]);
  assert.equal(governanceStateName(4), "Executed");
  assert.equal(governanceStateName("4"), "Executed");
  assert.equal(governanceStateName(5), "Failed");
  assert.equal(governanceStateName(2), "Active");
  assert.equal(governanceStateName(99), "Unknown");
});

test("Executed filter resolves to subgraph state 4, not the off-by-one 3", () => {
  assert.equal(resolveGovernanceStateFilter(4), 4);
  assert.equal(resolveGovernanceStateFilter("Executed"), 4);
  assert.equal(resolveGovernanceStateFilter("executed"), 4);
  assert.equal(resolveGovernanceStateFilter("4"), 4);
  assert.equal(resolveGovernanceStateFilter("Failed"), 5);
  assert.equal(resolveGovernanceStateFilter("Cancelled"), 6);
  assert.equal(resolveGovernanceStateFilter("Canceled"), 6);
  assert.equal(resolveGovernanceStateFilter(undefined), undefined);
  assert.throws(() => resolveGovernanceStateFilter("Succeeded"), /Unknown governance state/);
  assert.throws(() => resolveGovernanceStateFilter(8), /Unknown governance state/);
});

test("annotateGovernanceProposals labels executed proposals Executed", () => {
  const annotated = annotateGovernanceProposals({
    proposals: [
      { proposalId: "565", state: 4, votes: { forVotes: "380000", againstVotes: "100" } },
      { proposalId: "500", state: 5, votes: { forVotes: "10", againstVotes: "20" } },
    ],
  });
  assert.equal(annotated.proposals[0].state, 4);
  assert.equal(annotated.proposals[0].stateName, "Executed");
  assert.equal(annotated.proposals[1].stateName, "Failed");
  assert.equal(annotated.stateLegend[4], "Executed");
  assert.equal(annotated.stateLegend[5], "Failed");
});
