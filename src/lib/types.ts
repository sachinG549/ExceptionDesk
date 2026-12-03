export type CarrierId = "SWIFTLINE" | "BLUEPOST";
export type Service = "STANDARD" | "EXPRESS";
export type Tier = "standard" | "premium" | "vip";

export type CanonicalStatus =
  | "CREATED"
  | "PICKED_UP"
  | "IN_TRANSIT"
  | "OUT_FOR_DELIVERY"
  | "DELIVERY_FAILED"
  | "DELIVERED"
  | "RETURNED"
  | "DAMAGED";

/** Raw carrier A (SwiftLine) scan, pulled by polling a REST API. */
export interface CarrierAScan {
  awb: string;
  code: string; // PU | IT | OFD | UD | DL | RTO | EXC
  scan_time: number; // epoch seconds
  hub: string;
  remark?: string;
}

/** Raw carrier B (BluePost) webhook payload. */
export interface BluePostWebhook {
  event_id: string;
  tracking_number: string;
  event: {
    type: string;
    occurred_at: string;
    details?: { location?: string; reason?: string };
  };
}

export interface InvoiceLine {
  invoiceNo: string;
  carrier: CarrierId;
  awb: string;
  billedWeightKg: number;
  freightUSD: number;
  surcharges: { code: string; amountUSD: number }[];
  totalUSD: number;
}

export interface RawBundle {
  generatedAt: string;
  erpCsv: string;
  carrierA: CarrierAScan[];
  carrierB: BluePostWebhook[];
  invoices: InvoiceLine[];
}

export interface TrackingEvent {
  id: string;
  awb: string;
  carrier: CarrierId;
  status: CanonicalStatus;
  rawStatus: string;
  ts: string; // ISO
  location?: string;
  note?: string;
}

export interface Customer {
  name: string;
  email: string;
  tier: Tier;
  city: string;
}

export interface Shipment {
  id: string; // order id
  awb: string;
  carrier: CarrierId;
  service: Service;
  customer: Customer;
  weightKg: number;
  declaredValueUSD: number;
  createdAt: string;
  promisedAt: string;
  status: CanonicalStatus;
  attempts: number;
  lastEventAt: string;
  events: TrackingEvent[];
}

export interface DeadLetter {
  id: string;
  source: "ERP" | "CARRIER_A" | "CARRIER_B" | "INVOICE";
  reason: string;
  payload: unknown;
}

export interface IngestStats {
  erpRows: number;
  erpAccepted: number;
  erpDuplicatesDropped: number;
  eventsReceived: number;
  eventsAccepted: number;
  eventDuplicatesDropped: number;
  orphanEvents: number;
  invoiceLines: number;
  deadLetters: number;
}

export type BillingIssue = "WEIGHT_MISMATCH" | "DUPLICATE_BILLING" | "UNAUTHORIZED_SURCHARGE";

export interface BillingFinding {
  awb: string;
  shipmentId: string;
  invoiceNo: string;
  issues: BillingIssue[];
  billedUSD: number;
  expectedUSD: number;
  overchargeUSD: number;
}

export interface IngestResult {
  shipments: Shipment[];
  dlq: DeadLetter[];
  stats: IngestStats;
  billing: BillingFinding[];
}

export type ExceptionType =
  | "SLA_BREACH"
  | "STUCK_IN_TRANSIT"
  | "DELIVERY_FAILED"
  | "ADDRESS_ISSUE"
  | "DAMAGED"
  | "LOST_SUSPECTED"
  | "BILLING_DISCREPANCY";

export type Severity = "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface ExceptionCase {
  id: string;
  type: ExceptionType;
  severity: Severity;
  shipmentId: string;
  awb: string;
  detectedAt: string;
  summary: string;
  evidence: string[];
  metrics: { delayHours?: number; silentHours?: number; attempts?: number; overchargeUSD?: number };
}

export const ACTIONS = [
  "NOTIFY_CUSTOMER",
  "REATTEMPT_DELIVERY",
  "REQUEST_ADDRESS_CONFIRMATION",
  "ESCALATE_TO_CARRIER",
  "RESHIP",
  "REFUND",
  "FILE_CARRIER_CLAIM",
  "DISPUTE_INVOICE",
  "ESCALATE_TO_HUMAN",
  "NO_ACTION",
] as const;
export type Action = (typeof ACTIONS)[number];

/** Actions that move money or inventory: never auto-executed. */
export const MONEY_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  "RESHIP",
  "REFUND",
  "FILE_CARRIER_CLAIM",
  "DISPUTE_INVOICE",
]);

export interface Proposal {
  action: Action;
  confidence: number;
  rationale: string;
  customerMessage?: string;
  amountUSD?: number;
  requiresApproval: boolean;
  autoExecute: boolean;
  engine: "rules" | "claude";
  guardrails: string[];
}

export interface ToolCall {
  tool: string;
  input: unknown;
  output: unknown;
  at: string;
}

export type CaseStatus = "AUTO_RESOLVED" | "PENDING_APPROVAL" | "APPROVED" | "REJECTED";

export interface Decision {
  decision: "approve" | "reject";
  note?: string;
  at: string;
}

export interface CaseView extends ExceptionCase {
  status: CaseStatus;
  proposal: Proposal;
  trace: ToolCall[];
  decision?: Decision;
}
