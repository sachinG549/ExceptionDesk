import { ingest } from "@/lib/ingest";
import { parseOverlay } from "@/lib/overlay";
import { buildRaw, currentAnchor, stateHash } from "@/lib/view";
export const dynamic = "force-dynamic";

/** Replays the stored raw payloads twice over and proves the derived state is identical (idempotency). */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const overlay = parseOverlay(body?.overlay);
  overlay.anchor ??= currentAnchor();
  const { raw } = buildRaw(overlay);
  const once = ingest(raw);
  const body2 = raw.erpCsv.split("\n").slice(1).join("\n");
  const doubled = ingest({ ...raw, carrierA: [...raw.carrierA, ...raw.carrierA], carrierB: [...raw.carrierB, ...raw.carrierB], erpCsv: `${raw.erpCsv}\n${body2}` });
  const h1 = stateHash(once.shipments);
  const h2 = stateHash(doubled.shipments);
  return Response.json({
    identical: h1 === h2,
    hashOnce: h1,
    hashReplayedTwice: h2,
    rawEvents: raw.carrierA.length + raw.carrierB.length,
    eventsReceivedWhenDoubled: doubled.stats.eventsReceived,
    duplicatesDroppedWhenDoubled: doubled.stats.eventDuplicatesDropped,
  });
}
