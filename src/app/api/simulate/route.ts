import { parseOverlay } from "@/lib/overlay";
import { buildSimulatedEvent, buildView, currentAnchor, type SimKind } from "@/lib/view";
export const dynamic = "force-dynamic";
const KINDS = ["delivered", "delivery_failed", "address_issue", "damaged", "in_transit"];

/** Build a realistic carrier payload for a shipment (A: next poll scan, B: webhook body). */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const overlay = parseOverlay(body?.overlay);
  overlay.anchor ??= currentAnchor();
  const kind = String(body?.kind);
  if (!KINDS.includes(kind)) return Response.json({ error: "unknown kind" }, { status: 400 });
  const ev = buildSimulatedEvent(buildView(overlay), String(body?.awb), kind as SimKind);
  if (!ev) return Response.json({ error: "unknown AWB" }, { status: 404 });
  return Response.json(ev);
}
