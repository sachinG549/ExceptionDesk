import { AI_MODEL, aiEnabled } from "@/lib/agent";
export const dynamic = "force-dynamic";
export async function GET() {
  return Response.json({ aiEnabled: aiEnabled(), model: aiEnabled() ? AI_MODEL : null, webhookSigning: Boolean(process.env.WEBHOOK_SECRET) });
}
