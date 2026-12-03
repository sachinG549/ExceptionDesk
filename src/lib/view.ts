import { generateDataset } from "./generator";
import type { Scenario } from "./generator";
import { ingest } from "./ingest";
import { detectExceptions } from "./rules";
import { rulesProposal } from "./agent";
import { sha, floorToHours, round2 } from "./util";
import type {
  BillingFinding,
  BluePostWebhook,
  CarrierAScan,
  CaseView,
  Decision,
  DeadLetter,
  IngestStats,
  Proposal,
  RawBundle,
  Shipment,
  ToolCall,
} from "./types";

/**
 * The server is stateless (Vercel functions). All mutable state lives in an `Overlay`
 * the browser keeps and sends with each request. The base dataset is a pure function of `anchor`.
 */
export interface Overlay {
  anchor?: string; // ISO; base dataset anchor (floored to 24h)
  extraA: CarrierAScan[];
  extraB: BluePostWebhook[];
  decisions: Record<string, Decision>;
  ai: Record<string, { proposal: Proposal; trace: ToolCall[] }>;
}

export const emptyOverlay = (): Overlay => ({ extraA: [], extraB: [], decisions: {}, ai: {} });

export function currentAnchor(now = new Date()): string {
  return floorToHours(now, 24).toISOString();
}

export function buildRaw(overlay: Overlay): { raw: RawBundle; truth: Record<string, Scenario>; anchor: string } {
  const anchor = overlay.anchor ?? currentAnchor();
  const { bundle, truth } = generateDataset({ now: new Date(anchor) });
  return {
    anchor,
    truth,
    raw: { ...bundle, carrierA: [...bundle.carrierA, ...overlay.extraA], carrierB: [...bundle.carrierB, ...overlay.extraB] },
  };
}

export interface Metrics {
  shipments: number;
  cases: number;
  autoResolved: number;
  pendingApproval: number;
  approved: number;
  rejected: number;
  deadLetters: number;
  duplicatesDropped: number;
  moneyAtRiskUSD: number;
  minutesSaved: number;
  byType: Record<string, number>;
  bySeverity: Record<string, number>;
}

export interface View {
  asOf: string;
  anchor: string;
  stats: IngestStats;
  dlq: DeadLetter[];
  billing: BillingFinding[];
  cases: CaseView[];
  shipments: Shipment[]; // those referenced by cases
  allShipments: { id: string; awb: string; carrier: string; status: string; customer: string; tier: string }[];
  metrics: Metrics;
  truth: Record<string, Scenario>;
}

export function evalNow(shipments: Shipment[], anchor: string): string {
  let max = new Date(anchor).getTime();
  for (const s of shipments) for (const e of s.events) max = Math.max(max, new Date(e.ts).getTime());
  return new Date(max).toISOString();
}

export function buildView(overlay: Overlay): View {
  const { raw, truth, anchor } = buildRaw(overlay);
  const res = ingest(raw);
  const now = evalNow(res.shipments, anchor);
  const exs = detectExceptions(res.shipments, res.billing, now);
  const byId = new Map(res.shipments.map((s) => [s.id, s]));
  const cases: CaseView[] = exs.map((ex) => {
    const s = byId.get(ex.shipmentId)!;
    const ai = overlay.ai[ex.id];
    const proposal = ai?.proposal ?? rulesProposal(ex, s);
    const decision = overlay.decisions[ex.id];
    const status: CaseView["status"] = decision ? (decision.decision === "approve" ? "APPROVED" : "REJECTED") : proposal.autoExecute ? "AUTO_RESOLVED" : "PENDING_APPROVAL";
    return { ...ex, proposal, trace: ai?.trace ?? [], decision, status };
  });
  const count = (st: CaseView["status"]) => cases.filter((c) => c.status === st).length;
  const byType: Record<string, number> = {};
  const bySeverity: Record<string, number> = {};
  for (const c of cases) {
    byType[c.type] = (byType[c.type] ?? 0) + 1;
    bySeverity[c.severity] = (bySeverity[c.severity] ?? 0) + 1;
  }
  const pending = cases.filter((c) => c.status === "PENDING_APPROVAL");
  const metrics: Metrics = {
    shipments: res.shipments.length,
    cases: cases.length,
    autoResolved: count("AUTO_RESOLVED"),
    pendingApproval: pending.length,
    approved: count("APPROVED"),
    rejected: count("REJECTED"),
    deadLetters: res.dlq.length,
    duplicatesDropped: res.stats.erpDuplicatesDropped + res.stats.eventDuplicatesDropped,
    moneyAtRiskUSD: round2(pending.reduce((a, c) => a + (c.proposal.amountUSD ?? 0), 0)),
    minutesSaved: count("AUTO_RESOLVED") * 6 + (count("APPROVED") + count("REJECTED")) * 3,
    byType,
    bySeverity,
  };
  const caseIds = new Set(cases.map((c) => c.shipmentId));
  return {
    asOf: now,
    anchor,
    stats: res.stats,
    dlq: res.dlq,
    billing: res.billing,
    cases,
    shipments: res.shipments.filter((s) => caseIds.has(s.id)),
    allShipments: res.shipments.map((s) => ({ id: s.id, awb: s.awb, carrier: s.carrier, status: s.status, customer: s.customer.name, tier: s.customer.tier })),
    metrics,
    truth,
  };
}

/** Hash of the derived shipment state, used to prove idempotent replay. */
export function stateHash(shipments: Shipment[]): string {
  return sha(JSON.stringify(shipments.map((s) => [s.id, s.status, s.attempts, s.events.map((e) => e.id)])), 16);
}

export type SimKind = "delivered" | "delivery_failed" | "address_issue" | "damaged" | "in_transit";
const A_CODE: Record<SimKind, string> = { delivered: "DL", delivery_failed: "UD", address_issue: "UD", damaged: "EXC", in_transit: "IT" };
const B_TYPE: Record<SimKind, string> = {
  delivered: "parcel.delivered",
  delivery_failed: "parcel.delivery_attempt_failed",
  address_issue: "parcel.delivery_attempt_failed",
  damaged: "parcel.damaged",
  in_transit: "parcel.in_transit",
};
const REASON: Partial<Record<SimKind, string>> = {
  delivery_failed: "Customer not available",
  address_issue: "Incorrect address - house not found",
  damaged: "Parcel damaged in transit (crushed)",
};

/** Build the raw carrier payload for a simulated event (carrier B -> webhook, carrier A -> next poll). */
export function buildSimulatedEvent(view: View, awb: string, kind: SimKind): { carrier: "A" | "B"; payload: CarrierAScan | BluePostWebhook } | null {
  const s = view.allShipments.find((x) => x.awb === awb);
  if (!s) return null;
  const ts = new Date(new Date(view.asOf).getTime() + 60_000);
  if (awb.startsWith("SWL"))
    return { carrier: "A", payload: { awb, code: A_CODE[kind], scan_time: Math.floor(ts.getTime() / 1000), hub: "DEL-HUB", remark: REASON[kind] } };
  return {
    carrier: "B",
    payload: {
      event_id: `evt_sim_${sha(`${awb}|${kind}|${ts.getTime()}`)}`,
      tracking_number: awb,
      event: { type: B_TYPE[kind], occurred_at: ts.toISOString(), details: { location: "DEL-HUB", reason: REASON[kind] } },
    },
  };
}
