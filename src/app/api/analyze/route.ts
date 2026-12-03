import { aiEnabled, runClaudeAgent } from "@/lib/agent";
import { parseOverlay } from "@/lib/overlay";
import { buildView, currentAnchor } from "@/lib/view";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Run the Claude agent for one case. Falls back to the rules agent on any failure or when no key is set. */
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const overlay = parseOverlay(body?.overlay);
  overlay.anchor ??= currentAnchor();
  const caseId = String(body?.caseId ?? "");
  const view = buildView(overlay);
  const c = view.cases.find((x) => x.id === caseId);
  const s = view.shipments.find((x) => x.id === c?.shipmentId);
  if (!c || !s) return Response.json({ error: "case not found" }, { status: 404 });
  const prior = view.cases.filter((x) => x.shipmentId !== c.shipmentId && view.shipments.find((y) => y.id === x.shipmentId)?.customer.email === s.customer.email).length;
  const { id: _i, status: _s, proposal: _p, trace: _t, decision: _d, ...ex } = c;
  void _i; void _s; void _p; void _t; void _d;
  const result = await runClaudeAgent({ ...ex, id: c.id }, s, { priorExceptionsForCustomer: prior });
  return Response.json({ aiEnabled: aiEnabled(), ...result });
}
