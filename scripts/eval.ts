import { runRulesEval } from "../src/lib/evals";
const r = runRulesEval();
for (const x of r.results) console.log(`${x.ok ? "PASS" : "FAIL"}  ${x.name}  ${x.ok ? "" : `expected ${x.expected} got ${x.got}`}`);
for (const g of r.guardrails) console.log(`${g.ok ? "PASS" : "FAIL"}  [guardrail] ${g.name}`);
console.log(`\nrules agent: ${r.passed}/${r.total} (${(r.accuracy * 100).toFixed(0)}%)`);
process.exit(r.passed === r.total && r.guardrails.every((g) => g.ok) ? 0 : 1);
