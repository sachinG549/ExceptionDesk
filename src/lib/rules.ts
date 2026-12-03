import type { BillingFinding, ExceptionCase, ExceptionType, Severity, Shipment } from "./types";
import { hoursBetween, round2 } from "./util";

export const POLICY = {
  stuckAfterHours: 48,
  lostAfterHours: 120,
  maxReattempts: 2,
  autoApproveMaxValueUSD: 150,
} as const;

const TERMINAL = new Set(["DELIVERED", "RETURNED"]);
const ADDRESS_RE = /address|house not found|not found|incorrect|wrong/i;

function sev(type: ExceptionType, s: Shipment, m: ExceptionCase["metrics"]): Severity {
  const high = s.customer.tier !== "standard";
  switch (type) {
    case "LOST_SUSPECTED":
      return s.declaredValueUSD > 100 ? "CRITICAL" : "HIGH";
    case "DAMAGED":
      return "HIGH";
    case "STUCK_IN_TRANSIT":
      return high ? "HIGH" : "MEDIUM";
    case "SLA_BREACH":
      return (m.delayHours ?? 0) > 72 || s.customer.tier === "vip" ? "HIGH" : "MEDIUM";
    case "DELIVERY_FAILED":
      return (m.attempts ?? 0) >= 3 ? "HIGH" : "MEDIUM";
    case "ADDRESS_ISSUE":
      return "LOW";
    case "BILLING_DISCREPANCY": {
      const o = m.overchargeUSD ?? 0;
      return o >= 50 ? "HIGH" : o >= 15 ? "MEDIUM" : "LOW";
    }
  }
}

/** Deterministic exception detection. `now` is pinned by the caller (never Date.now()). */
export function detectExceptions(shipments: Shipment[], billing: BillingFinding[], now: string): ExceptionCase[] {
  const out: ExceptionCase[] = [];
  const mk = (type: ExceptionType, s: Shipment, summary: string, evidence: string[], metrics: ExceptionCase["metrics"]) =>
    out.push({
      id: `EX-${s.id}-${type}`,
      type,
      severity: sev(type, s, metrics),
      shipmentId: s.id,
      awb: s.awb,
      detectedAt: now,
      summary,
      evidence,
      metrics,
    });

  for (const s of shipments) {
    if (TERMINAL.has(s.status)) continue;
    const silent = round2(hoursBetween(s.lastEventAt, now));
    const late = round2(hoursBetween(s.promisedAt, now));
    const lateEv = late > 0 ? [`Promised ${s.promisedAt}, now ${late}h past the promise`] : [];
    const last = s.events[s.events.length - 1];

    if (s.status === "DAMAGED") {
      mk("DAMAGED", s, `Parcel reported damaged: ${last?.note ?? "no detail"}`, [`Carrier ${s.carrier} event ${last?.rawStatus} at ${last?.ts}`, ...(last?.note ? [`Note: ${last.note}`] : []), ...lateEv], { delayHours: Math.max(late, 0) });
    } else if (s.status === "DELIVERY_FAILED") {
      const address = ADDRESS_RE.test(last?.note ?? "");
      const ev = [`${s.attempts} failed delivery attempt(s)`, `Last reason: ${last?.note ?? "unknown"}`, ...lateEv];
      if (address) mk("ADDRESS_ISSUE", s, `Delivery failed: address problem ("${last?.note}")`, ev, { attempts: s.attempts });
      else mk("DELIVERY_FAILED", s, `${s.attempts} failed delivery attempt(s): ${last?.note ?? "unknown reason"}`, ev, { attempts: s.attempts, delayHours: Math.max(late, 0) });
    } else if (silent >= POLICY.lostAfterHours && ["PICKED_UP", "IN_TRANSIT", "CREATED"].includes(s.status)) {
      mk("LOST_SUSPECTED", s, `No carrier scan for ${Math.round(silent)}h; parcel likely lost`, [`Last scan: ${last?.rawStatus ?? "none"} at ${s.lastEventAt}`, `Silent for ${silent}h (threshold ${POLICY.lostAfterHours}h)`, ...lateEv], { silentHours: silent, delayHours: Math.max(late, 0) });
    } else if (silent >= POLICY.stuckAfterHours && ["PICKED_UP", "IN_TRANSIT"].includes(s.status)) {
      mk("STUCK_IN_TRANSIT", s, `No carrier scan for ${Math.round(silent)}h while in transit`, [`Last scan: ${last?.rawStatus} at ${s.lastEventAt} (${last?.location ?? "?"})`, `Silent for ${silent}h (threshold ${POLICY.stuckAfterHours}h)`, ...lateEv], { silentHours: silent, delayHours: Math.max(late, 0) });
    } else if (late > 0) {
      mk("SLA_BREACH", s, `Past promised delivery date by ${Math.round(late)}h`, [`Status ${s.status}, last scan ${s.lastEventAt}`, ...lateEv], { delayHours: late, silentHours: silent });
    }
  }

  const byId = new Map(shipments.map((s) => [s.id, s]));
  for (const f of billing) {
    const s = byId.get(f.shipmentId);
    if (!s) continue;
    mk(
      "BILLING_DISCREPANCY",
      s,
      `Carrier invoice ${f.invoiceNo} overcharges $${f.overchargeUSD.toFixed(2)} (${f.issues.join(", ")})`,
      [`Billed $${f.billedUSD.toFixed(2)} vs expected freight $${f.expectedUSD.toFixed(2)}`, `Issues: ${f.issues.join(", ")}`],
      { overchargeUSD: f.overchargeUSD },
    );
  }
  const rank: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
}
