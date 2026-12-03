import { test } from "node:test";
import assert from "node:assert/strict";
import { generateDataset, EXPECTED_EXCEPTION } from "../src/lib/generator";
import { ingest, parseCsv, parseMessyDate, parseWeightKg, parseMoney, normalizeCarrierB } from "../src/lib/ingest";
import { buildView, emptyOverlay, stateHash, buildRaw } from "../src/lib/view";
import { detectExceptions } from "../src/lib/rules";

const ANCHOR = "2026-12-03T00:00:00.000Z";
const overlay = () => ({ ...emptyOverlay(), anchor: ANCHOR });

test("parsers handle messy ERP formats", () => {
  assert.equal(parseWeightKg("1200 g"), 1.2);
  assert.equal(parseWeightKg("1,5"), 1.5);
  assert.equal(parseWeightKg("2.4 kg"), 2.4);
  assert.equal(parseMoney("USD 120.50"), 120.5);
  assert.equal(parseMessyDate("03/12/2026 14:30"), "2026-12-03T14:30:00.000Z");
  assert.equal(parseMessyDate("Dec 3, 2026"), "2026-12-03T00:00:00.000Z");
  assert.equal(parseMessyDate("Dec 3, 2026", true), "2026-12-03T23:59:00.000Z");
  assert.equal(parseMessyDate("31/02/2026"), null);
  assert.deepEqual(parseCsv('a,b\n"x, y","he said ""hi"""\n'), [["a", "b"], ["x, y", 'he said "hi"']]);
});

test("generator is deterministic", () => {
  const a = generateDataset({ now: new Date(ANCHOR) });
  const b = generateDataset({ now: new Date(ANCHOR) });
  assert.deepEqual(a.bundle, b.bundle);
});

test("ingest drops duplicates, dead-letters bad data", () => {
  const { raw } = buildRaw(overlay());
  const r = ingest(raw);
  assert.ok(r.stats.erpDuplicatesDropped > 0, "duplicate ERP rows dropped");
  assert.ok(r.stats.eventDuplicatesDropped > 0, "duplicate carrier events dropped");
  assert.ok(r.dlq.some((d) => d.reason.startsWith("UNKNOWN_STATUS_CODE")));
  assert.ok(r.dlq.some((d) => d.reason.startsWith("UNKNOWN_EVENT_TYPE")));
  assert.ok(r.dlq.some((d) => d.reason.startsWith("UNKNOWN_AWB")));
  assert.ok(r.dlq.some((d) => d.source === "ERP"));
});

test("ingest is idempotent: replaying the whole feed twice changes nothing", () => {
  const { raw } = buildRaw(overlay());
  const once = ingest(raw);
  const twice = ingest({ ...raw, carrierA: [...raw.carrierA, ...raw.carrierA], carrierB: [...raw.carrierB, ...raw.carrierB], erpCsv: raw.erpCsv + "\n" + raw.erpCsv.split("\n").slice(1).join("\n") });
  assert.equal(stateHash(once.shipments), stateHash(twice.shipments));
});

test("ingest is order independent (webhooks arrive out of order)", () => {
  const { raw } = buildRaw(overlay());
  const a = ingest(raw);
  const b = ingest({ ...raw, carrierB: [...raw.carrierB].reverse(), carrierA: [...raw.carrierA].reverse() });
  assert.equal(stateHash(a.shipments), stateHash(b.shipments));
});

test("rules flag exactly what each ground-truth scenario implies", () => {
  for (const seed of [549, 1, 2, 3]) {
    const { bundle, truth } = generateDataset({ now: new Date(ANCHOR), seed });
    const res = ingest(bundle);
    const ex = detectExceptions(res.shipments, [], ANCHOR);
    const byShipment = new Map<string, string[]>();
    for (const e of ex) byShipment.set(e.shipmentId, [...(byShipment.get(e.shipmentId) ?? []), e.type]);
    const wrong: string[] = [];
    for (const s of res.shipments) {
      const expected = EXPECTED_EXCEPTION[truth[s.id]];
      const got = byShipment.get(s.id) ?? [];
      const ok = expected ? got.length === 1 && got[0] === expected : got.length === 0;
      if (!ok) wrong.push(`${s.id} ${truth[s.id]} expected ${expected} got ${got.join(",") || "none"}`);
    }
    assert.deepEqual(wrong, [], `seed ${seed}`);
  }
});

test("billing reconciliation finds the planted discrepancies", () => {
  const v = buildView(overlay());
  assert.ok(v.billing.length > 0);
  assert.ok(v.billing.every((b) => b.overchargeUSD > 0));
  assert.ok(v.cases.some((c) => c.type === "BILLING_DISCREPANCY"));
});

test("carrier B schema rejects malformed payloads", () => {
  const bad = normalizeCarrierB({ event_id: "x", tracking_number: "", event: { type: "parcel.delivered", occurred_at: "nope" } });
  assert.equal(bad.ok, false);
});

test("case ids are stable across rebuilds", () => {
  const a = buildView(overlay()).cases.map((c) => c.id);
  const b = buildView(overlay()).cases.map((c) => c.id);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length);
});
