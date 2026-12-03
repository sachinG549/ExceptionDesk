export const dynamic = "force-dynamic";
export async function GET() {
  return Response.json({ ok: true, service: "exceptiondesk", time: new Date().toISOString() });
}
