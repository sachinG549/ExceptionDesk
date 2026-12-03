import { z } from "zod";
import type {
  BillingFinding,
  BillingIssue,
  BluePostWebhook,
  CanonicalStatus,
  CarrierAScan,
  CarrierId,
  DeadLetter,
  IngestResult,
  RawBundle,
  Service,
  Shipment,
  Tier,
  TrackingEvent,
} from "./types";
import { RATE_CARD, billableWeight, expectedFreight, round2, sha } from "./util";

/* ------------------------------------------------------------------ */
/* ERP adapter: messy CSV -> validated Shipment skeletons              */
/* ------------------------------------------------------------------ */

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Accepts ISO, "DD/MM/YYYY HH:mm" (day first, documented ERP convention) and "Mon D, YYYY". */
export function parseMessyDate(raw: string, dateOnlyEndOfDay = false): string | null {
  const s = raw.trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})T/);
  if (m) {
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (m) {
    const [, dd, mm, yyyy, hh = "0", mi = "0"] = m;
    const d = new Date(Date.UTC(+yyyy, +mm - 1, +dd, +hh, +mi));
    return d.getUTCMonth() === +mm - 1 ? d.toISOString() : null;
  }
  m = s.match(/^([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})$/);
  if (m) {
    const mon = MONTHS.indexOf(m[1].toLowerCase());
    if (mon < 0) return null;
    return new Date(Date.UTC(+m[3], mon, +m[2], dateOnlyEndOfDay ? 23 : 0, dateOnlyEndOfDay ? 59 : 0)).toISOString();
  }
  return null;
}

export function parseWeightKg(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(",", ".");
  const m = s.match(/^([\d.]+)\s*(kg|g)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!isFinite(n) || n <= 0) return null;
  return round2(m[2] === "g" ? n / 1000 : n);
}

export function parseMoney(raw: string): number | null {
  const n = parseFloat(raw.replace(/[^\d.]/g, ""));
  return isFinite(n) && n >= 0 ? round2(n) : null;
}

const ErpRowSchema = z.object({
  order_id: z.string().regex(/^ORD-\d+$/),
  customer_name: z.string().min(1),
  customer_email: z.string().email(),
  ship_to_city: z.string().min(1),
  awb: z.string().regex(/^(SWL|BLP)\d{10}$/, "missing or malformed AWB"),
});

function normCarrier(s: string): CarrierId | null {
  const t = s.trim().toLowerCase();
  if (t.startsWith("swift")) return "SWIFTLINE";
  if (t.startsWith("blue")) return "BLUEPOST";
  return null;
}
const normService = (s: string): Service | null => {
  const t = s.trim().toLowerCase();
  if (t.startsWith("exp")) return "EXPRESS";
  if (t.startsWith("std") || t.startsWith("standard")) return "STANDARD";
  return null;
};
const normTier = (s: string): Tier => {
  const t = s.trim().toLowerCase();
  return t === "vip" ? "vip" : t === "premium" ? "premium" : "standard";
};

/* ------------------------------------------------------------------ */
/* Carrier adapters: raw vocab -> canonical TrackingEvent              */
/* ------------------------------------------------------------------ */

const A_CODES: Record<string, CanonicalStatus> = {
  PU: "PICKED_UP",
  IT: "IN_TRANSIT",
  OFD: "OUT_FOR_DELIVERY",
  UD: "DELIVERY_FAILED",
  DL: "DELIVERED",
  RTO: "RETURNED",
  EXC: "DAMAGED",
};
const B_TYPES: Record<string, CanonicalStatus> = {
  "parcel.picked_up": "PICKED_UP",
  "parcel.in_transit": "IN_TRANSIT",
  "parcel.out_for_delivery": "OUT_FOR_DELIVERY",
  "parcel.delivery_attempt_failed": "DELIVERY_FAILED",
  "parcel.delivered": "DELIVERED",
  "parcel.returned": "RETURNED",
  "parcel.damaged": "DAMAGED",
};

export const BluePostSchema = z.object({
  event_id: z.string().min(3),
  tracking_number: z.string().regex(/^BLP\d{10}$/),
  event: z.object({
    type: z.string(),
    occurred_at: z.string().refine((s) => !isNaN(Date.parse(s)), "bad timestamp"),
    details: z.object({ location: z.string().optional(), reason: z.string().optional() }).optional(),
  }),
});

const CarrierASchema = z.object({
  awb: z.string().regex(/^SWL\d{10}$/),
  code: z.string(),
  scan_time: z.number().int().positive(),
  hub: z.string(),
  remark: z.string().optional(),
});

export function normalizeCarrierA(scan: CarrierAScan): { ok: true; event: TrackingEvent } | { ok: false; reason: string } {
  const p = CarrierASchema.safeParse(scan);
  if (!p.success) return { ok: false, reason: `SCHEMA: ${p.error.issues[0]?.message ?? "invalid"}` };
  const status = A_CODES[p.data.code];
  if (!status) return { ok: false, reason: `UNKNOWN_STATUS_CODE: ${p.data.code}` };
  const ts = new Date(p.data.scan_time * 1000).toISOString();
  return {
    ok: true,
    event: {
      id: `A-${sha(`${p.data.awb}|${p.data.code}|${p.data.scan_time}`)}`,
      awb: p.data.awb,
      carrier: "SWIFTLINE",
      status,
      rawStatus: p.data.code,
      ts,
      location: p.data.hub,
      note: p.data.remark,
    },
  };
}

export function normalizeCarrierB(hook: BluePostWebhook): { ok: true; event: TrackingEvent } | { ok: false; reason: string } {
  const p = BluePostSchema.safeParse(hook);
  if (!p.success) return { ok: false, reason: `SCHEMA: ${p.error.issues[0]?.path.join(".") || "payload"} ${p.error.issues[0]?.message ?? ""}`.trim() };
  const status = B_TYPES[p.data.event.type];
  if (!status) return { ok: false, reason: `UNKNOWN_EVENT_TYPE: ${p.data.event.type}` };
  return {
    ok: true,
    event: {
      id: `B-${p.data.event_id}`,
      awb: p.data.tracking_number,
      carrier: "BLUEPOST",
      status,
      rawStatus: p.data.event.type,
      ts: new Date(p.data.event.occurred_at).toISOString(),
      location: p.data.event.details?.location,
      note: p.data.event.details?.reason,
    },
  };
}

/* ------------------------------------------------------------------ */
/* The pipeline                                                         */
/* ------------------------------------------------------------------ */

export function ingest(raw: RawBundle): IngestResult {
  const dlq: DeadLetter[] = [];
  const dl = (source: DeadLetter["source"], reason: string, payload: unknown) =>
    dlq.push({ id: `DL-${sha(JSON.stringify(payload) + reason, 8)}`, source, reason, payload });

  // 1. ERP -> shipments
  const table = parseCsv(raw.erpCsv);
  const [header = [], ...body] = table;
  const col = (r: string[], name: string) => (r[header.indexOf(name)] ?? "").trim();
  const byOrder = new Map<string, Shipment>();
  let erpDup = 0;
  for (const r of body) {
    const rec = Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()]));
    const parsed = ErpRowSchema.safeParse(rec);
    if (!parsed.success) {
      dl("ERP", `VALIDATION: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`, rec);
      continue;
    }
    if (byOrder.has(rec.order_id)) {
      erpDup++;
      continue;
    }
    const carrier = normCarrier(col(r, "carrier"));
    const service = normService(col(r, "service_level"));
    const createdAt = parseMessyDate(col(r, "order_date"));
    const promisedAt = parseMessyDate(col(r, "promised_date"), true);
    const weightKg = parseWeightKg(col(r, "weight_kg"));
    const value = parseMoney(col(r, "declared_value"));
    const bad = !carrier ? "carrier" : !service ? "service_level" : !createdAt ? "order_date" : !promisedAt ? "promised_date" : weightKg == null ? "weight_kg" : value == null ? "declared_value" : null;
    if (bad) {
      dl("ERP", `VALIDATION: unparseable ${bad}`, rec);
      continue;
    }
    // carrier prefix must match carrier column
    if ((carrier === "SWIFTLINE") !== rec.awb.startsWith("SWL")) {
      dl("ERP", "VALIDATION: AWB prefix does not match carrier", rec);
      continue;
    }
    byOrder.set(rec.order_id, {
      id: rec.order_id,
      awb: rec.awb,
      carrier: carrier!,
      service: service!,
      customer: { name: rec.customer_name, email: rec.customer_email.toLowerCase(), tier: normTier(col(r, "customer_tier")), city: rec.ship_to_city },
      weightKg: weightKg!,
      declaredValueUSD: value!,
      createdAt: createdAt!,
      promisedAt: promisedAt!,
      status: "CREATED",
      attempts: 0,
      lastEventAt: createdAt!,
      events: [],
    });
  }
  const byAwb = new Map<string, Shipment>();
  for (const s of byOrder.values()) byAwb.set(s.awb, s);

  // 2. carrier events -> canonical, idempotent by event id
  const seen = new Set<string>();
  let received = 0;
  let accepted = 0;
  let evDup = 0;
  let orphans = 0;
  const handle = (source: "CARRIER_A" | "CARRIER_B", payload: unknown, res: ReturnType<typeof normalizeCarrierA>) => {
    received++;
    if (!res.ok) return dl(source, res.reason, payload);
    if (seen.has(res.event.id)) {
      evDup++;
      return;
    }
    seen.add(res.event.id);
    const ship = byAwb.get(res.event.awb);
    if (!ship) {
      orphans++;
      return dl(source, `UNKNOWN_AWB: ${res.event.awb}`, payload);
    }
    ship.events.push(res.event);
    accepted++;
  };
  for (const s of raw.carrierA) handle("CARRIER_A", s, normalizeCarrierA(s));
  for (const h of raw.carrierB) handle("CARRIER_B", h, normalizeCarrierB(h));

  // 3. derive shipment state (order-independent: sort by event time)
  for (const s of byOrder.values()) {
    s.events.sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
    const last = s.events[s.events.length - 1];
    if (last) {
      s.status = last.status;
      s.lastEventAt = last.ts;
    }
    s.attempts = s.events.filter((e) => e.status === "DELIVERY_FAILED").length;
  }

  // 4. invoices -> billing findings
  const billing = reconcile(raw, byAwb, dl);

  const shipments = [...byOrder.values()].sort((a, b) => a.id.localeCompare(b.id));
  return {
    shipments,
    dlq,
    billing,
    stats: {
      erpRows: body.length,
      erpAccepted: shipments.length,
      erpDuplicatesDropped: erpDup,
      eventsReceived: received,
      eventsAccepted: accepted,
      eventDuplicatesDropped: evDup,
      orphanEvents: orphans,
      invoiceLines: raw.invoices.length,
      deadLetters: dlq.length,
    },
  };
}

function reconcile(
  raw: RawBundle,
  byAwb: Map<string, Shipment>,
  dl: (s: DeadLetter["source"], r: string, p: unknown) => number,
): BillingFinding[] {
  const lines = new Map<string, typeof raw.invoices>();
  for (const l of raw.invoices) lines.set(l.awb, [...(lines.get(l.awb) ?? []), l]);
  const out: BillingFinding[] = [];
  for (const [awb, ls] of lines) {
    const ship = byAwb.get(awb);
    if (!ship) {
      dl("INVOICE", `UNKNOWN_AWB: ${awb}`, ls[0]);
      continue;
    }
    const first = ls[0];
    const issues: BillingIssue[] = [];
    const expectedFreightUSD = expectedFreight(ship.service, ship.weightKg);
    let overcharge = 0;
    if (first.billedWeightKg > billableWeight(ship.weightKg)) {
      issues.push("WEIGHT_MISMATCH");
      overcharge += first.freightUSD - expectedFreightUSD;
    }
    const bad = first.surcharges.filter((s) => !(s.code in RATE_CARD.allowedSurcharges));
    if (bad.length) {
      issues.push("UNAUTHORIZED_SURCHARGE");
      overcharge += bad.reduce((a, s) => a + s.amountUSD, 0);
    }
    if (ls.length > 1) {
      issues.push("DUPLICATE_BILLING");
      overcharge += ls.slice(1).reduce((a, l) => a + l.totalUSD, 0);
    }
    if (issues.length) {
      out.push({
        awb,
        shipmentId: ship.id,
        invoiceNo: first.invoiceNo,
        issues,
        billedUSD: round2(ls.reduce((a, l) => a + l.totalUSD, 0)),
        expectedUSD: expectedFreightUSD,
        overchargeUSD: round2(overcharge),
      });
    }
  }
  return out.sort((a, b) => b.overchargeUSD - a.overchargeUSD);
}
