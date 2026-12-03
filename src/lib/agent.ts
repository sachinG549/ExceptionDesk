import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { POLICY } from "./rules";
import { draftMessage } from "./messages";
import { expectedFreight, round2 } from "./util";
import { ACTIONS, MONEY_ACTIONS } from "./types";
import type { Action, ExceptionCase, Proposal, Shipment, ToolCall } from "./types";

/* ------------------------------------------------------------------ */
/* Guardrails: code-enforced, applied to EVERY proposal (rules or LLM)  */
/* ------------------------------------------------------------------ */

export const ProposalSchema = z.object({
  action: z.enum(ACTIONS),
  confidence: z.number().min(0).max(1),
  rationale: z.string().min(5).max(800),
  customerMessage: z.string().max(1500).optional(),
  amountUSD: z.number().min(0).optional(),
});
export type RawProposal = z.infer<typeof ProposalSchema>;

export interface CaseContext {
  priorExceptionsForCustomer: number;
}

export function applyGuardrails(
  raw: RawProposal,
  ex: ExceptionCase,
  s: Shipment,
  engine: Proposal["engine"],
): Proposal {
  const g: string[] = [];
  let { action, amountUSD } = raw;
  let requiresApproval = false;

  // 1. money / inventory actions always need a human
  if (MONEY_ACTIONS.has(action)) {
    requiresApproval = true;
    g.push("MONEY_ACTION_REQUIRES_APPROVAL");
  }
  // 2. cap amounts at what is actually at stake
  if (amountUSD != null) {
    const cap = ex.type === "BILLING_DISCREPANCY" ? (ex.metrics.overchargeUSD ?? 0) : s.declaredValueUSD;
    if (amountUSD > cap) {
      g.push(`AMOUNT_CAPPED_${round2(amountUSD)}_TO_${round2(cap)}`);
      amountUSD = round2(cap);
    }
  }
  // 3. an action that needs an amount but has none gets a default
  if ((action === "REFUND" || action === "FILE_CARRIER_CLAIM" || action === "RESHIP") && amountUSD == null) amountUSD = s.declaredValueUSD;
  if (action === "DISPUTE_INVOICE" && amountUSD == null) amountUSD = ex.metrics.overchargeUSD ?? 0;
  // 4. VIP customers always get human review
  if (s.customer.tier === "vip" && action !== "NO_ACTION") {
    if (!requiresApproval) g.push("VIP_REQUIRES_REVIEW");
    requiresApproval = true;
  }
  // 5. low confidence -> human
  if (raw.confidence < 0.75) {
    if (!requiresApproval) g.push("LOW_CONFIDENCE_REQUIRES_REVIEW");
    requiresApproval = true;
  }
  // 6. critical severity or high-value shipments never auto-run
  if (ex.severity === "CRITICAL" || (action !== "NOTIFY_CUSTOMER" && s.declaredValueUSD > POLICY.autoApproveMaxValueUSD * 4)) {
    if (!requiresApproval) g.push("CRITICAL_REQUIRES_REVIEW");
    requiresApproval = true;
  }
  // 7. escalation to a human is by definition not auto-executed
  if (action === "ESCALATE_TO_HUMAN") requiresApproval = true;

  const needsMsg: Action[] = ["NOTIFY_CUSTOMER", "REATTEMPT_DELIVERY", "REQUEST_ADDRESS_CONFIRMATION", "ESCALATE_TO_CARRIER", "RESHIP", "REFUND"];
  const customerMessage = needsMsg.includes(action) ? (raw.customerMessage?.trim() || draftMessage(ex, s, action, amountUSD)) : undefined;

  return {
    action,
    confidence: raw.confidence,
    rationale: raw.rationale,
    customerMessage,
    amountUSD,
    requiresApproval,
    autoExecute: !requiresApproval && action !== "NO_ACTION",
    engine,
    guardrails: g,
  };
}

/* ------------------------------------------------------------------ */
/* Deterministic "rules" agent: same output contract as the LLM agent   */
/* ------------------------------------------------------------------ */

export function rulesDecision(ex: ExceptionCase, s: Shipment): RawProposal {
  const v = s.declaredValueUSD;
  switch (ex.type) {
    case "SLA_BREACH": {
      const d = ex.metrics.delayHours ?? 0;
      if (d < 48) return { action: "NOTIFY_CUSTOMER", confidence: 0.9, rationale: `Delay of ${Math.round(d)}h is under 48h and the parcel is still moving. A proactive notification is enough.` };
      return { action: "REFUND", confidence: 0.8, amountUSD: expectedFreight(s.service, s.weightKg), rationale: `Delay of ${Math.round(d)}h exceeds 48h. Policy: refund the shipping fee as goodwill.` };
    }
    case "STUCK_IN_TRANSIT":
      if (v > 500) return { action: "ESCALATE_TO_HUMAN", confidence: 0.7, rationale: `High-value parcel ($${v}) silent for ${Math.round(ex.metrics.silentHours ?? 0)}h. A person should own the carrier conversation.` };
      return { action: "ESCALATE_TO_CARRIER", confidence: 0.85, rationale: `No scan for ${Math.round(ex.metrics.silentHours ?? 0)}h. Open a carrier trace and tell the customer; not yet at the lost threshold.` };
    case "DELIVERY_FAILED":
      if ((ex.metrics.attempts ?? 0) <= POLICY.maxReattempts) return { action: "REATTEMPT_DELIVERY", confidence: 0.9, rationale: `${ex.metrics.attempts} failed attempt(s), within the ${POLICY.maxReattempts}-attempt policy. Request another delivery attempt.` };
      return { action: "ESCALATE_TO_HUMAN", confidence: 0.6, rationale: `${ex.metrics.attempts} failed attempts exceeds policy. Parcel is likely returned to origin; a person should decide on reship vs refund.` };
    case "ADDRESS_ISSUE":
      return { action: "REQUEST_ADDRESS_CONFIRMATION", confidence: 0.92, rationale: "Carrier could not locate the address. Ask the customer to confirm it before another attempt." };
    case "DAMAGED":
      if (v <= 300) return { action: "RESHIP", confidence: 0.88, amountUSD: v, rationale: `Damaged parcel worth $${v} (≤ $300). Cheaper to reship than to dispute; file a claim afterwards.` };
      return { action: "FILE_CARRIER_CLAIM", confidence: 0.8, amountUSD: v, rationale: `Damaged parcel worth $${v} (> $300). File a carrier claim before replacing.` };
    case "LOST_SUSPECTED":
      if (s.customer.tier !== "standard" || v >= 150) return { action: "RESHIP", confidence: 0.85, amountUSD: v, rationale: `Parcel presumed lost. ${s.customer.tier !== "standard" ? "Premium customer" : "High value"}: reship to protect the relationship.` };
      return { action: "REFUND", confidence: 0.85, amountUSD: v, rationale: "Parcel presumed lost and low value. Refund the declared value." };
    case "BILLING_DISCREPANCY":
      return { action: "DISPUTE_INVOICE", confidence: 0.9, amountUSD: ex.metrics.overchargeUSD, rationale: `Carrier invoice exceeds the contracted rate card by $${(ex.metrics.overchargeUSD ?? 0).toFixed(2)}. Dispute the difference.` };
  }
}

export function rulesProposal(ex: ExceptionCase, s: Shipment): Proposal {
  return applyGuardrails(rulesDecision(ex, s), ex, s, "rules");
}

/* ------------------------------------------------------------------ */
/* Claude agent: tool-use loop; falls back to rules on any failure      */
/* ------------------------------------------------------------------ */

export const AI_MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
export const aiEnabled = () => Boolean(process.env.ANTHROPIC_API_KEY);

const TOOLS: Anthropic.Tool[] = [
  {
    name: "get_shipment",
    description: "Fetch the full shipment record, including the tracking event timeline.",
    input_schema: { type: "object", properties: { shipment_id: { type: "string" } }, required: ["shipment_id"] },
  },
  {
    name: "get_customer_history",
    description: "Get the customer's tier and how many other open exceptions they currently have.",
    input_schema: { type: "object", properties: { email: { type: "string" } }, required: ["email"] },
  },
  {
    name: "get_policy",
    description: "Get the company's resolution policy for an exception type.",
    input_schema: { type: "object", properties: { exception_type: { type: "string" } }, required: ["exception_type"] },
  },
  {
    name: "propose_resolution",
    description: "Submit the final resolution proposal. Call this exactly once when done. A human or the guardrail layer decides whether it is executed.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...ACTIONS] },
        confidence: { type: "number", description: "0 to 1" },
        rationale: { type: "string", description: "2-4 sentences citing evidence from the shipment" },
        customer_message: { type: "string", description: "Short, polite message to the customer, if the action involves them" },
        amount_usd: { type: "number", description: "Money amount for REFUND / RESHIP / FILE_CARRIER_CLAIM / DISPUTE_INVOICE" },
      },
      required: ["action", "confidence", "rationale"],
    },
  },
];

const POLICY_TEXT: Record<string, string> = {
  SLA_BREACH: "Delay < 48h: NOTIFY_CUSTOMER. Delay >= 48h: REFUND the shipping fee as goodwill. VIP customers always get human review.",
  STUCK_IN_TRANSIT: "Silent 48-120h: ESCALATE_TO_CARRIER (open a trace) and tell the customer. Parcels over $500: ESCALATE_TO_HUMAN.",
  DELIVERY_FAILED: `Up to ${POLICY.maxReattempts} failed attempts: REATTEMPT_DELIVERY. More than that: ESCALATE_TO_HUMAN.`,
  ADDRESS_ISSUE: "REQUEST_ADDRESS_CONFIRMATION from the customer before any new attempt.",
  DAMAGED: "Value <= $300: RESHIP. Value > $300: FILE_CARRIER_CLAIM first.",
  LOST_SUSPECTED: "Premium/VIP or value >= $150: RESHIP. Otherwise REFUND the declared value.",
  BILLING_DISCREPANCY: "DISPUTE_INVOICE for the exact overcharge amount.",
};

const SYSTEM = `You are the exception-resolution agent for AcmeRetail's logistics operations desk.
Resolve ONE shipment exception. Investigate with the tools (shipment, customer history, policy), then call propose_resolution exactly once.
Rules:
- Base the decision on evidence from the tools, and follow the policy unless the evidence clearly justifies a different allowed action.
- You only PROPOSE. Money-moving actions (RESHIP, REFUND, FILE_CARRIER_CLAIM, DISPUTE_INVOICE) are always reviewed by a human; VIP customers always get review.
- Never invent facts, amounts or tracking data. Amounts must not exceed the declared value (or the overcharge for invoice disputes).
- Keep customer messages short, honest and polite.`;

export interface AgentResult {
  proposal: Proposal;
  trace: ToolCall[];
}

export async function runClaudeAgent(
  ex: ExceptionCase,
  s: Shipment,
  ctx: CaseContext,
): Promise<AgentResult> {
  const trace: ToolCall[] = [];
  const log = (tool: string, input: unknown, output: unknown) => trace.push({ tool, input, output, at: new Date().toISOString() });
  const fallback = (why: string): AgentResult => {
    log("fallback_to_rules", { reason: why }, null);
    return { proposal: rulesProposal(ex, s), trace };
  };
  if (!aiEnabled()) return fallback("ANTHROPIC_API_KEY not set");

  try {
    const client = new Anthropic({ maxRetries: 2, timeout: 45_000 });
    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: `Resolve exception ${ex.id}.\nType: ${ex.type}\nSeverity: ${ex.severity}\nShipment: ${ex.shipmentId}\nSummary: ${ex.summary}\nEvidence:\n- ${ex.evidence.join("\n- ")}` },
    ];
    for (let turn = 0; turn < 6; turn++) {
      const res = await client.messages.create({ model: AI_MODEL, max_tokens: 4000, system: SYSTEM, tools: TOOLS, messages });
      if (res.stop_reason === "refusal") return fallback("model refused (safety classifier)");
      if (res.stop_reason === "max_tokens") return fallback("max_tokens reached");
      const uses = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (uses.length === 0) return fallback("model ended without proposing a resolution");
      messages.push({ role: "assistant", content: res.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const u of uses) {
        const input = (u.input ?? {}) as Record<string, unknown>;
        if (u.name === "propose_resolution") {
          const parsed = ProposalSchema.safeParse({
            action: input.action,
            confidence: input.confidence,
            rationale: input.rationale,
            customerMessage: typeof input.customer_message === "string" ? input.customer_message : undefined,
            amountUSD: typeof input.amount_usd === "number" ? input.amount_usd : undefined,
          });
          if (!parsed.success) {
            log("propose_resolution", input, { rejected: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
            return fallback("guardrail: proposal failed schema validation");
          }
          const proposal = applyGuardrails(parsed.data, ex, s, "claude");
          log("propose_resolution", input, { accepted: true, guardrails: proposal.guardrails, requiresApproval: proposal.requiresApproval });
          return { proposal, trace };
        }
        let out: unknown;
        if (u.name === "get_shipment") out = u.input && (input.shipment_id === s.id || input.shipment_id === ex.shipmentId) ? s : { error: "unknown shipment" };
        else if (u.name === "get_customer_history") out = { tier: s.customer.tier, otherOpenExceptions: ctx.priorExceptionsForCustomer, email: s.customer.email };
        else if (u.name === "get_policy") out = { policy: POLICY_TEXT[String(input.exception_type)] ?? "No specific policy; escalate to a human." };
        else out = { error: `unknown tool ${u.name}` };
        log(u.name, input, out);
        results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out) });
      }
      messages.push({ role: "user", content: results });
    }
    return fallback("no proposal after 6 turns");
  } catch (e) {
    return fallback(`API error: ${e instanceof Error ? e.message.slice(0, 160) : "unknown"}`);
  }
}
