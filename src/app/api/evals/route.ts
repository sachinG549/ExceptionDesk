import { runRulesEval } from "@/lib/evals";
export const dynamic = "force-dynamic";
export async function GET() {
  return Response.json(runRulesEval());
}
