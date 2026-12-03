import { parseOverlay } from "@/lib/overlay";
import { buildView, currentAnchor } from "@/lib/view";
export const dynamic = "force-dynamic";

/** Stateless: the browser sends its overlay (extra events, decisions, AI results); we derive the full view. */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const overlay = parseOverlay(body?.overlay);
  overlay.anchor ??= currentAnchor();
  const { truth: _truth, ...view } = buildView(overlay);
  void _truth;
  return Response.json({ view, overlay: { ...overlay, anchor: overlay.anchor } });
}
