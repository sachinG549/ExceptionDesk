# ExceptionDesk

A logistics **exception-handling system** modelled on what a Forward Deployed Engineer builds inside an enterprise customer:
messy source systems in, trustworthy decisions out, a human in the loop for anything that matters.

> Fictional customer: **AcmeRetail**, shipping ~150 parcels through two carriers, with an ERP export that nobody has cleaned.

```
ERP CSV export ─┐
SwiftLine REST ─┼─► adapters + zod validation ─► idempotent de-dup ─► canonical shipments
BluePost webhook┘        │ bad data                                          │
                         ▼                                                   ▼
                   dead-letter queue                            rules engine (deterministic)
                                                                              │ exception cases
                                                                              ▼
                                         agent (rules agent, or Claude tool-use loop)  ──►  guardrails (code)
                                                                              │ proposal
                                                                              ▼
                                                     auto-execute (safe)  |  human approval queue
```

## What it demonstrates

| FDE skill | Where |
|---|---|
| Integrating three differently-shaped sources | `src/lib/ingest.ts` (CSV parser, SwiftLine poll adapter, BluePost webhook adapter) |
| Cleaning messy data | mixed date formats, `kg`/`g`/comma decimals, quoted CSV, case/whitespace drift, duplicate rows |
| Reliability | idempotent de-dup by event id, order-independent ingest, dead-letter queue, raw payloads kept so the pipeline can be **replayed** (`/api/replay` proves replaying everything twice changes nothing) |
| Webhook hygiene | `src/app/api/webhooks/bluepost/route.ts`: HMAC signature check (set `WEBHOOK_SECRET`), schema validation, 202/401/422 semantics |
| Deterministic first, LLM second | `src/lib/rules.ts` detects; only *resolution* is delegated to the agent |
| Safe agents | `applyGuardrails` in `src/lib/agent.ts`: money actions always need approval, amounts capped, VIPs and low confidence reviewed, schema-validated output, automatic fallback to the rules agent |
| Evals | `src/lib/evals.ts`: 17 resolution cases + 7 adversarial guardrail checks; ground-truth detection test over generated scenarios |
| Business value | metrics tile (ops minutes saved, money pending approval) and a carrier **invoice audit** that finds overcharges against the rate card |

## Run it

```bash
npm install
npm run dev          # http://localhost:3000
npm test             # 12 tests: parsers, idempotency, order independence, ground-truth detection, guardrails
npm run eval         # resolution eval + guardrail checks
```

Works fully **without** an API key (rules agent). To enable the Claude agent:

```bash
export ANTHROPIC_API_KEY=sk-ant-...      # on Vercel: Project → Settings → Environment Variables
export ANTHROPIC_MODEL=claude-opus-5-5   # optional override (default claude-opus-5-5)
```

Then open any case and press **Analyze with Claude**. The agent investigates with tools (`get_shipment`, `get_customer_history`, `get_policy`),
calls `propose_resolution`, and its output passes through the same guardrails as the rules agent. The full tool trace is shown in the UI.
On refusal, API error, invalid output or timeout it falls back to the rules agent and says so in the trace.

## Architecture notes (and honest limitations)

- **Stateless server, state in the browser.** Vercel functions have no durable memory, so the dataset is a pure function of a day-anchored seed and the
  browser keeps an *overlay* (simulated events, approve/reject decisions, AI results) in `localStorage`, sending it with each request.
  Approvals therefore survive a refresh but are per-browser. In production this would be Postgres (orders, events, decisions, audit log) plus a queue.
- **"Now" is pinned.** All rule evaluation uses the dataset anchor (and the latest simulated event), never `Date.now()`, so case IDs (`EX-<order>-<type>`) are stable.
- **Webhook endpoint is a validator/normaliser** in this demo (no database to write to); the simulator posts to it and then adds the event to the overlay.
- **Actions are mocked.** "Auto-executed" means the guardrail layer would allow it; no emails are sent and no refunds issued.
- Synthetic data only. Carrier names are fictional.

## Layout

```
src/lib/generator.ts   synthetic messy data + ground-truth scenarios
src/lib/ingest.ts      adapters, validation, idempotent pipeline, invoice reconciliation
src/lib/rules.ts       exception detection + severity + policy thresholds
src/lib/agent.ts       rules agent, Claude tool-use agent, guardrails
src/lib/view.ts        pure view builder (overlay -> everything the UI shows)
src/lib/evals.ts       eval set + guardrail checks
src/app/api/*          state, analyze, simulate, replay, evals, webhook
src/app/page.tsx       dashboard UI
tests/                 node:test suites
```
