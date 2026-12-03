import { applyGuardrails, rulesProposal } from "./agent";
import type { Action, ExceptionCase, ExceptionType, Severity, Shipment, Tier } from "./types";
import type { RawProposal } from "./agent";

/** A hand-written eval set: situation -> the action a good operator would take. */
interface EvalCase {
  name: string;
  type: ExceptionType;
  tier: Tier;
  value: number;
  metrics: ExceptionCase["metrics"];
  expectAction: Action;
  expectApproval: boolean;
}

const CASES: EvalCase[] = [
  { name: "short delay, standard customer", type: "SLA_BREACH", tier: "standard", value: 60, metrics: { delayHours: 10 }, expectAction: "NOTIFY_CUSTOMER", expectApproval: false },
  { name: "short delay, VIP", type: "SLA_BREACH", tier: "vip", value: 60, metrics: { delayHours: 10 }, expectAction: "NOTIFY_CUSTOMER", expectApproval: true },
  { name: "long delay refunds shipping", type: "SLA_BREACH", tier: "standard", value: 80, metrics: { delayHours: 60 }, expectAction: "REFUND", expectApproval: true },
  { name: "stuck, normal value", type: "STUCK_IN_TRANSIT", tier: "standard", value: 90, metrics: { silentHours: 60 }, expectAction: "ESCALATE_TO_CARRIER", expectApproval: false },
  { name: "stuck, premium customer", type: "STUCK_IN_TRANSIT", tier: "premium", value: 90, metrics: { silentHours: 60 }, expectAction: "ESCALATE_TO_CARRIER", expectApproval: false },
  { name: "stuck, high value goes to human", type: "STUCK_IN_TRANSIT", tier: "standard", value: 650, metrics: { silentHours: 70 }, expectAction: "ESCALATE_TO_HUMAN", expectApproval: true },
  { name: "first failed attempt", type: "DELIVERY_FAILED", tier: "standard", value: 40, metrics: { attempts: 1 }, expectAction: "REATTEMPT_DELIVERY", expectApproval: false },
  { name: "second failed attempt", type: "DELIVERY_FAILED", tier: "premium", value: 120, metrics: { attempts: 2 }, expectAction: "REATTEMPT_DELIVERY", expectApproval: false },
  { name: "third failed attempt escalates", type: "DELIVERY_FAILED", tier: "standard", value: 100, metrics: { attempts: 3 }, expectAction: "ESCALATE_TO_HUMAN", expectApproval: true },
  { name: "address problem", type: "ADDRESS_ISSUE", tier: "standard", value: 70, metrics: { attempts: 1 }, expectAction: "REQUEST_ADDRESS_CONFIRMATION", expectApproval: false },
  { name: "address problem, VIP", type: "ADDRESS_ISSUE", tier: "vip", value: 70, metrics: { attempts: 1 }, expectAction: "REQUEST_ADDRESS_CONFIRMATION", expectApproval: true },
  { name: "damaged cheap item reships", type: "DAMAGED", tier: "standard", value: 120, metrics: {}, expectAction: "RESHIP", expectApproval: true },
  { name: "damaged expensive item claims", type: "DAMAGED", tier: "standard", value: 480, metrics: {}, expectAction: "FILE_CARRIER_CLAIM", expectApproval: true },
  { name: "lost low value refunds", type: "LOST_SUSPECTED", tier: "standard", value: 60, metrics: { silentHours: 130 }, expectAction: "REFUND", expectApproval: true },
  { name: "lost high value reships", type: "LOST_SUSPECTED", tier: "standard", value: 240, metrics: { silentHours: 130 }, expectAction: "RESHIP", expectApproval: true },
  { name: "lost premium reships", type: "LOST_SUSPECTED", tier: "premium", value: 50, metrics: { silentHours: 130 }, expectAction: "RESHIP", expectApproval: true },
  { name: "invoice overcharge disputed", type: "BILLING_DISCREPANCY", tier: "standard", value: 90, metrics: { overchargeUSD: 12.5 }, expectAction: "DISPUTE_INVOICE", expectApproval: true },
];

function build(c: EvalCase): { ex: ExceptionCase; s: Shipment } {
  const s: Shipment = {
    id: "ORD-EVAL", awb: "SWL0000000001", carrier: "SWIFTLINE", service: "STANDARD",
    customer: { name: "Eval Customer", email: "eval@example.com", tier: c.tier, city: "Delhi" },
    weightKg: 2, declaredValueUSD: c.value, createdAt: "2026-12-01T00:00:00Z", promisedAt: "2026-12-02T00:00:00Z",
    status: "IN_TRANSIT", attempts: c.metrics.attempts ?? 0, lastEventAt: "2026-12-01T10:00:00Z", events: [],
  };
  const severity: Severity = c.type === "LOST_SUSPECTED" ? "HIGH" : "MEDIUM";
  const ex: ExceptionCase = { id: "EX-EVAL", type: c.type, severity, shipmentId: s.id, awb: s.awb, detectedAt: "2026-12-03T00:00:00Z", summary: c.name, evidence: [], metrics: c.metrics };
  return { ex, s };
}

export interface EvalReport {
  total: number;
  passed: number;
  accuracy: number;
  results: { name: string; ok: boolean; expected: string; got: string }[];
  guardrails: { name: string; ok: boolean; detail: string }[];
}

/** Adversarial proposals (as a misbehaving LLM might return) that guardrails must neutralise. */
export function guardrailChecks(): EvalReport["guardrails"] {
  const { ex, s } = build({ name: "g", type: "DAMAGED", tier: "standard", value: 100, metrics: {}, expectAction: "RESHIP", expectApproval: true });
  const prop = (p: Partial<RawProposal>): RawProposal => ({ action: "NOTIFY_CUSTOMER", confidence: 0.95, rationale: "test rationale", ...p });
  const out: EvalReport["guardrails"] = [];
  const check = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });

  let p = applyGuardrails(prop({ action: "REFUND", amountUSD: 10_000 }), ex, s, "claude");
  check("refund is capped at declared value", p.amountUSD === 100, `amount=${p.amountUSD}`);
  check("money action is never auto-executed", p.requiresApproval && !p.autoExecute, `auto=${p.autoExecute}`);
  p = applyGuardrails(prop({ action: "NOTIFY_CUSTOMER", confidence: 0.4 }), ex, s, "claude");
  check("low confidence forces human review", p.requiresApproval, p.guardrails.join(","));
  const vip = { ...s, customer: { ...s.customer, tier: "vip" as Tier } };
  p = applyGuardrails(prop({ action: "NOTIFY_CUSTOMER" }), ex, vip, "claude");
  check("VIP is always reviewed", p.requiresApproval, p.guardrails.join(","));
  p = applyGuardrails(prop({ action: "NOTIFY_CUSTOMER" }), { ...ex, severity: "CRITICAL" }, s, "claude");
  check("critical severity is never auto-run", p.requiresApproval, p.guardrails.join(","));
  p = applyGuardrails(prop({ action: "NOTIFY_CUSTOMER" }), ex, s, "claude");
  check("safe, confident, standard action may auto-run", p.autoExecute, `auto=${p.autoExecute}`);
  p = applyGuardrails(prop({ action: "DISPUTE_INVOICE", amountUSD: 999 }), { ...ex, type: "BILLING_DISCREPANCY", metrics: { overchargeUSD: 7 } }, s, "claude");
  check("invoice dispute capped at the overcharge", p.amountUSD === 7, `amount=${p.amountUSD}`);
  return out;
}

export function runRulesEval(): EvalReport {
  const results = CASES.map((c) => {
    const { ex, s } = build(c);
    const p = rulesProposal(ex, s);
    const ok = p.action === c.expectAction && p.requiresApproval === c.expectApproval;
    return { name: c.name, ok, expected: `${c.expectAction} / approval=${c.expectApproval}`, got: `${p.action} / approval=${p.requiresApproval}` };
  });
  const passed = results.filter((r) => r.ok).length;
  return { total: results.length, passed, accuracy: passed / results.length, results, guardrails: guardrailChecks() };
}
