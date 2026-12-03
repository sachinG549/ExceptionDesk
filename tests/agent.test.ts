import { test } from "node:test";
import assert from "node:assert/strict";
import { runRulesEval } from "../src/lib/evals";
import { ProposalSchema } from "../src/lib/agent";

test("rules agent passes the eval set", () => {
  const r = runRulesEval();
  assert.deepEqual(r.results.filter((x) => !x.ok), []);
});

test("guardrails neutralise adversarial proposals", () => {
  const r = runRulesEval();
  assert.deepEqual(r.guardrails.filter((x) => !x.ok), []);
});

test("proposal schema rejects invalid actions and out-of-range confidence", () => {
  assert.equal(ProposalSchema.safeParse({ action: "DELETE_DATABASE", confidence: 1, rationale: "because" }).success, false);
  assert.equal(ProposalSchema.safeParse({ action: "REFUND", confidence: 2, rationale: "because" }).success, false);
  assert.equal(ProposalSchema.safeParse({ action: "REFUND", confidence: 0.9, rationale: "because" }).success, true);
});
