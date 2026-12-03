import type { BluePostWebhook, CarrierAScan, CarrierId, InvoiceLine, RawBundle, Service } from "./types";
import { RATE_CARD, billableWeight, expectedFreight, mulberry32, round2, sha } from "./util";

/**
 * Synthetic "AcmeRetail" data: a messy ERP CSV export, a polled REST feed from carrier A (SwiftLine),
 * webhooks from carrier B (BluePost), and carrier invoices. Deterministic for a given (now, seed).
 */

const CUSTOMERS: [string, string, "standard" | "premium" | "vip"][] = [
  ["Aarav Mehta", "aarav.mehta@example.com", "standard"],
  ["Priya Nair", "priya.nair@example.com", "premium"],
  ["Rohan Verma", "rohan.verma@example.com", "standard"],
  ["Sofia Alvarez", "sofia.alvarez@example.com", "vip"],
  ["Liam O'Connor", "liam.oconnor@example.com", "standard"],
  ["Ananya Iyer", "ananya.iyer@example.com", "premium"],
  ["Noah Becker", "noah.becker@example.com", "standard"],
  ["Mei Lin", "mei.lin@example.com", "standard"],
  ["Hassan Ali", "hassan.ali@example.com", "premium"],
  ["Emma Dubois", "emma.dubois@example.com", "standard"],
  ["Kabir Singh", "kabir.singh@example.com", "standard"],
  ["Olivia Brown", "olivia.brown@example.com", "vip"],
  ["Arjun Rao", "arjun.rao@example.com", "standard"],
  ["Fatima Khan", "fatima.khan@example.com", "standard"],
  ["Lucas Silva", "lucas.silva@example.com", "premium"],
  ["Isha Kapoor", "isha.kapoor@example.com", "standard"],
  ["Daniel Kim", "daniel.kim@example.com", "standard"],
  ["Zara Ahmed", "zara.ahmed@example.com", "standard"],
  ["Vikram Joshi", "vikram.joshi@example.com", "premium"],
  ["Chloe Martin", "chloe.martin@example.com", "standard"],
  ["Acme, Inc. (Procurement)", "procurement@acme-corp.example.com", "vip"],
  ["Tara Desai", "tara.desai@example.com", "standard"],
  ["Omar Farouk", "omar.farouk@example.com", "standard"],
  ["Nina Petrova", "nina.petrova@example.com", "premium"],
];
const CITIES = ["Gurugram", "Mumbai", "Bengaluru", "Delhi", "Pune", "Hyderabad", "Dubai", "Singapore", "Amsterdam", "Sydney"];
const HUBS = ["DEL-HUB", "BOM-HUB", "BLR-HUB", "HYD-HUB", "DXB-HUB", "SIN-HUB", "AMS-HUB"];

type Code = "PU" | "IT" | "OFD" | "UD" | "DL" | "RTO" | "EXC";
interface Ev {
  code: Code;
  at: number; // hours since order creation
  remark?: string;
}
type Scenario =
  | "HAPPY"
  | "ON_TIME"
  | "SLA_BREACH"
  | "STUCK"
  | "LOST"
  | "FAILED1"
  | "FAILED3"
  | "ADDRESS"
  | "DAMAGED";

const SCENARIO_WEIGHTS: [Scenario, number][] = [
  ["HAPPY", 50],
  ["ON_TIME", 16],
  ["SLA_BREACH", 8],
  ["STUCK", 7],
  ["LOST", 3],
  ["FAILED1", 6],
  ["FAILED3", 3],
  ["ADDRESS", 4],
  ["DAMAGED", 3],
];

const B_TYPE: Record<Code, string> = {
  PU: "parcel.picked_up",
  IT: "parcel.in_transit",
  OFD: "parcel.out_for_delivery",
  UD: "parcel.delivery_attempt_failed",
  DL: "parcel.delivered",
  RTO: "parcel.returned",
  EXC: "parcel.damaged",
};

const pad = (n: number) => String(n).padStart(2, "0");
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function messyDate(d: Date, style: number): string {
  switch (style % 3) {
    case 0:
      return d.toISOString();
    case 1:
      return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
    default:
      return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  }
}

function csvCell(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

function timeline(s: Scenario, age: number, promised: number, rng: () => number): Ev[] {
  const pu = 4 + rng() * 6;
  const it = pu + 6 + rng() * 8;
  const base: Ev[] = [
    { code: "PU", at: pu },
    { code: "IT", at: it },
  ];
  switch (s) {
    case "HAPPY":
    {
      // delivered comfortably inside the promise window
      const dl = Math.min(age - 2 - rng() * 2, promised * (0.55 + rng() * 0.3));
      return [...base, { code: "OFD", at: dl - 3 - rng() * 2 }, { code: "DL", at: dl }];
    }
    case "ON_TIME":
      return base;
    case "SLA_BREACH":
      return [...base, { code: "IT", at: age - 12 - rng() * 14 }];
    case "STUCK":
      return base;
    case "LOST":
      return [{ code: "PU", at: pu }];
    case "FAILED1":
      return [...base, { code: "OFD", at: age - 20 }, { code: "UD", at: age - 16, remark: "Customer not available" }];
    case "FAILED3":
      return [
        ...base,
        { code: "OFD", at: age - 74 }, { code: "UD", at: age - 70, remark: "Customer not available" },
        { code: "OFD", at: age - 50 }, { code: "UD", at: age - 46, remark: "Premises closed" },
        { code: "OFD", at: age - 26 }, { code: "UD", at: age - 22, remark: "Customer not available" },
      ];
    case "ADDRESS":
      return [...base, { code: "OFD", at: age - 20 }, { code: "UD", at: age - 16, remark: "Incorrect address - house not found" }];
    case "DAMAGED":
      return [...base, { code: "EXC", at: age - 10 - rng() * 6, remark: "Parcel damaged in transit (crushed)" }];
  }
}

function ageFor(s: Scenario, rng: () => number, promisedH: number): number {
  const r = (lo: number, hi: number) => lo + rng() * (hi - lo);
  switch (s) {
    case "HAPPY":
      return r(72, 216);
    case "ON_TIME":
      return r(10, Math.min(40, promisedH - 6));
    case "SLA_BREACH":
      return promisedH + r(8, 70);
    case "STUCK":
      return r(80, Math.min(110, promisedH - 4));
    case "LOST":
      return Math.max(promisedH + 20, r(150, 200));
    case "FAILED1":
    case "ADDRESS":
      return r(48, Math.min(100, promisedH - 2));
    case "FAILED3":
      return r(95, 115);
    case "DAMAGED":
      return r(40, Math.min(90, promisedH - 2));
  }
}

function pick<T>(arr: T[], rng: () => number): T {
  return arr[Math.floor(rng() * arr.length)];
}

export type { Scenario };

/** Ground truth for tests/evals: which exception (if any) each order's scenario should produce. */
export const EXPECTED_EXCEPTION: Record<Scenario, string | null> = {
  HAPPY: null,
  ON_TIME: null,
  SLA_BREACH: "SLA_BREACH",
  STUCK: "STUCK_IN_TRANSIT",
  LOST: "LOST_SUSPECTED",
  FAILED1: "DELIVERY_FAILED",
  FAILED3: "DELIVERY_FAILED",
  ADDRESS: "ADDRESS_ISSUE",
  DAMAGED: "DAMAGED",
};

export interface Dataset {
  bundle: RawBundle;
  truth: Record<string, Scenario>; // orderId -> scenario
}

export function generateDataset(opts: { now: Date; seed?: number; count?: number }): Dataset {
  const rng = mulberry32(opts.seed ?? 549);
  const count = opts.count ?? 150;
  const now = opts.now.getTime();
  const header =
    "order_id,customer_name,customer_email,customer_tier,ship_to_city,carrier,service_level,order_date,promised_date,weight_kg,declared_value,awb";
  const rows: string[] = [];
  const carrierA: CarrierAScan[] = [];
  const carrierB: BluePostWebhook[] = [];
  const invoices: InvoiceLine[] = [];
  const truth: Record<string, Scenario> = {};

  for (let i = 0; i < count; i++) {
    const orderId = `ORD-${10000 + i}`;
    const [name, email, tier] = pick(CUSTOMERS, rng);
    const carrier: CarrierId = rng() < 0.5 ? "SWIFTLINE" : "BLUEPOST";
    const service: Service = rng() < 0.3 ? "EXPRESS" : "STANDARD";
    const promisedH = RATE_CARD[service].promisedDays * 24;
    // pick scenario
    let roll = rng() * SCENARIO_WEIGHTS.reduce((a, [, w]) => a + w, 0);
    let scenario: Scenario = "HAPPY";
    for (const [s, w] of SCENARIO_WEIGHTS) {
      if ((roll -= w) < 0) {
        scenario = s;
        break;
      }
    }
    // STUCK/ON_TIME need standard service so they don't also breach SLA
    const svc: Service = ["STUCK", "ON_TIME", "FAILED1", "FAILED3", "ADDRESS", "DAMAGED"].includes(scenario) ? "STANDARD" : service;
    const promised = RATE_CARD[svc].promisedDays * 24;
    void promisedH;
    const age = ageFor(scenario, rng, promised);
    const created = new Date(now - age * 3_600_000);
    const promisedAt = new Date(created.getTime() + promised * 3_600_000);
    const weight = round2(0.3 + rng() * 7);
    const value = round2(25 + rng() * (rng() < 0.15 ? 700 : 220));
    truth[orderId] = scenario;
    const awb = (carrier === "SWIFTLINE" ? "SWL" : "BLP") + String(Math.floor(1e9 + rng() * 9e9));
    const city = pick(CITIES, rng);

    // --- ERP row (deliberately messy) ---
    const weightStr = [`${weight}`, `${weight} kg`, `${String(weight).replace(".", ",")}`, `${Math.round(weight * 1000)} g`][Math.floor(rng() * 4)];
    const valueStr = [`$${value.toFixed(2)}`, `${value}`, `USD ${value.toFixed(2)}`][Math.floor(rng() * 3)];
    const carrierStr = carrier === "SWIFTLINE" ? pick(["SwiftLine", "swiftline ", "SWIFTLINE"], rng) : pick(["BluePost", " bluepost", "BLUEPOST Express"], rng);
    const svcStr = svc === "EXPRESS" ? pick(["EXP", "Express", "express"], rng) : pick(["STD", "Standard", "standard"], rng);
    const badEmail = rng() < 0.02;
    const noAwb = rng() < 0.03;
    const row = [
      orderId,
      csvCell(name),
      badEmail ? email.replace("@", " at ") : email,
      pick([tier, tier.toUpperCase(), ` ${tier}`], rng),
      city,
      carrierStr,
      svcStr,
      csvCell(messyDate(created, i)),
      csvCell(messyDate(promisedAt, i % 2)),
      csvCell(weightStr),
      valueStr,
      noAwb ? "" : awb,
    ].join(",");
    rows.push(row);
    if (rng() < 0.03) rows.push(row); // duplicate export row

    // --- carrier events ---
    const events = timeline(scenario, age, promised, rng).filter((e) => e.at <= age && e.at >= 0);
    for (const e of events) {
      const ts = new Date(created.getTime() + e.at * 3_600_000);
      const hub = pick(HUBS, rng);
      if (carrier === "SWIFTLINE") {
        const scan: CarrierAScan = { awb, code: e.code, scan_time: Math.floor(ts.getTime() / 1000), hub, remark: e.remark };
        carrierA.push(scan);
        if (rng() < 0.05) carrierA.push({ ...scan }); // overlapping poll windows
      } else {
        const hook: BluePostWebhook = {
          event_id: `evt_${sha(`${awb}|${e.code}|${ts.getTime()}`)}`,
          tracking_number: awb,
          event: { type: B_TYPE[e.code], occurred_at: ts.toISOString(), details: { location: hub, reason: e.remark } },
        };
        carrierB.push(hook);
        if (rng() < 0.1) carrierB.push(JSON.parse(JSON.stringify(hook))); // webhook retry
      }
    }

    // --- invoice line (once the carrier picked it up) ---
    if (events.some((e) => e.code === "PU")) {
      const week = Math.floor((now - age * 3_600_000) / (7 * 86_400_000)) % 53;
      const invoiceNo = `INV-${carrier === "SWIFTLINE" ? "SWL" : "BLP"}-${week}`;
      let billedW = billableWeight(weight);
      const surcharges: { code: string; amountUSD: number }[] = [];
      let freight = expectedFreight(svc, weight);
      const r = rng();
      if (r < 0.1) billedW = billableWeight(weight * (1.25 + rng() * 0.5)) + 0.5;
      if (billedW !== billableWeight(weight)) freight = round2(RATE_CARD[svc].base + RATE_CARD[svc].perKg * billedW);
      if (rng() < 0.4) surcharges.push({ code: "FUEL", amountUSD: round2(freight * 0.06) });
      if (rng() < 0.04) surcharges.push({ code: pick(["REMOTE_AREA", "PEAK_SEASON"], rng), amountUSD: round2(2 + rng() * 6) });
      const total = round2(freight + surcharges.reduce((a, s) => a + s.amountUSD, 0));
      const line: InvoiceLine = { invoiceNo, carrier, awb, billedWeightKg: billedW, freightUSD: freight, surcharges, totalUSD: total };
      invoices.push(line);
      if (rng() < 0.03) invoices.push({ ...line }); // double-billed
    }
  }

  // --- noise: orphan events, malformed + unknown webhook types ---
  for (let k = 0; k < 3; k++) {
    carrierA.push({ awb: `SWL${Math.floor(1e9 + rng() * 9e9)}`, code: "IT", scan_time: Math.floor(now / 1000) - 3600 * (k + 1), hub: "DEL-HUB" });
  }
  carrierA.push({ awb: "SWL0000000000", code: "ZZ", scan_time: Math.floor(now / 1000) - 600, hub: "DEL-HUB" });
  carrierB.push({ event_id: "evt_bad_1", tracking_number: "", event: { type: "parcel.in_transit", occurred_at: new Date(now).toISOString() } });
  carrierB.push({
    event_id: "evt_weather_1",
    tracking_number: "BLP0000000001",
    event: { type: "parcel.weather_hold", occurred_at: new Date(now - 7200_000).toISOString() },
  });
  // webhooks arrive out of order
  for (let i = carrierB.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [carrierB[i], carrierB[j]] = [carrierB[j], carrierB[i]];
  }

  return {
    bundle: {
      generatedAt: new Date(now).toISOString(),
      erpCsv: [header, ...rows].join("\n"),
      carrierA,
      carrierB,
      invoices,
    },
    truth,
  };
}
