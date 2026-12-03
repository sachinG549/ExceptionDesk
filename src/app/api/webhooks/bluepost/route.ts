import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeCarrierB } from "@/lib/ingest";
import type { BluePostWebhook } from "@/lib/types";
export const dynamic = "force-dynamic";

/**
 * BluePost webhook receiver. Verifies the HMAC signature (when WEBHOOK_SECRET is set), validates the
 * payload, and returns the canonical event. Event ids are deterministic, so redelivery is harmless:
 * the ingest layer de-duplicates on id.
 */
export async function POST(req: Request) {
  const raw = await req.text();
  const secret = process.env.WEBHOOK_SECRET;
  if (secret) {
    const sig = req.headers.get("x-bluepost-signature") ?? "";
    const want = createHmac("sha256", secret).update(raw).digest("hex");
    const ok = sig.length === want.length && timingSafeEqual(Buffer.from(sig), Buffer.from(want));
    if (!ok) return Response.json({ status: "rejected", reason: "invalid signature" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ status: "rejected", reason: "invalid JSON" }, { status: 400 });
  }
  const res = normalizeCarrierB(body as BluePostWebhook);
  if (!res.ok) return Response.json({ status: "rejected", reason: res.reason }, { status: 422 });
  return Response.json({ status: "accepted", event: res.event }, { status: 202 });
}
