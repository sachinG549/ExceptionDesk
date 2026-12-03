"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { CaseView, Shipment } from "@/lib/types";
import type { Overlay, View } from "@/lib/view";

type Tab = "queue" | "integrations" | "invoices" | "simulator" | "evals";
type Filter = "ALL" | "PENDING_APPROVAL" | "AUTO_RESOLVED" | "DONE";
interface Config { aiEnabled: boolean; model: string | null }
interface EvalReport { total: number; passed: number; accuracy: number; results: { name: string; ok: boolean; expected: string; got: string }[]; guardrails: { name: string; ok: boolean; detail: string }[] }

const KEY = "exceptiondesk:overlay:v1";
const empty = (): Overlay => ({ extraA: [], extraB: [], decisions: {}, ai: {} });
const usd = (n?: number) => `$${(n ?? 0).toFixed(2)}`;
const when = (iso: string) => new Date(iso).toISOString().replace("T", " ").slice(0, 16) + "Z";
const label = (s: string) => s.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());

async function post<T>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return r.json();
}

export default function Page() {
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [cfg, setCfg] = useState<Config | null>(null);
  const [tab, setTab] = useState<Tab>("queue");
  const [filter, setFilter] = useState<Filter>("ALL");
  const [selId, setSelId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const refresh = useCallback(async (o: Overlay) => {
    try {
      const r = await post<{ view: View; overlay: Overlay }>("/api/state", { overlay: o });
      setView(r.view);
      setOverlay(r.overlay);
      try { localStorage.setItem(KEY, JSON.stringify(r.overlay)); } catch {}
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "request failed");
    }
  }, []);

  useEffect(() => {
    let o = empty();
    try { const raw = localStorage.getItem(KEY); if (raw) o = { ...empty(), ...JSON.parse(raw) }; } catch {}
    refresh(o);
    fetch("/api/config").then((r) => r.json()).then(setCfg).catch(() => setCfg({ aiEnabled: false, model: null }));
  }, [refresh]);

  const selected = useMemo(() => view?.cases.find((c) => c.id === selId) ?? null, [view, selId]);
  const shipment = useMemo(() => view?.shipments.find((s) => s.id === selected?.shipmentId) ?? null, [view, selected]);

  const cases = useMemo(() => {
    if (!view) return [];
    return view.cases.filter((c) => filter === "ALL" || (filter === "DONE" ? c.status === "APPROVED" || c.status === "REJECTED" : c.status === filter));
  }, [view, filter]);

  const decide = async (c: CaseView, d: "approve" | "reject" | null) => {
    if (!overlay) return;
    const decisions = { ...overlay.decisions };
    if (d) decisions[c.id] = { decision: d, at: new Date().toISOString() };
    else delete decisions[c.id];
    await refresh({ ...overlay, decisions });
  };

  const analyze = async (c: CaseView) => {
    if (!overlay) return;
    setBusy("analyze");
    try {
      const r = await post<{ proposal: CaseView["proposal"]; trace: CaseView["trace"] }>("/api/analyze", { overlay, caseId: c.id });
      await refresh({ ...overlay, ai: { ...overlay.ai, [c.id]: { proposal: r.proposal, trace: r.trace } } });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "analysis failed");
    }
    setBusy(null);
  };

  const reset = async () => {
    try { localStorage.removeItem(KEY); } catch {}
    setSelId(null);
    await refresh(empty());
  };

  if (!view || !overlay) return <div className="wrap"><div className="empty">{err ? `Error: ${err}` : "Loading ExceptionDesk…"}</div></div>;
  const m = view.metrics;

  return (
    <div className="wrap">
      <header className="top">
        <div>
          <h1>ExceptionDesk</h1>
          <p>Ingest messy ERP + carrier data → detect exceptions → guard-railed agent proposes → human approves.</p>
        </div>
        <div className="badges">
          <span className={`badge ${cfg?.aiEnabled ? "ai" : "off"}`}>{cfg == null ? "…" : cfg.aiEnabled ? `Claude agent on (${cfg.model})` : "Claude agent off · rules agent only"}</span>
          <span className="badge">data as of {when(view.asOf)}</span>
          <button className="btn" onClick={reset}>Reset demo</button>
        </div>
      </header>
      {err && <div className="card bad" style={{ marginBottom: 12 }}>{err}</div>}

      <div className="tiles">
        <Tile n={m.shipments} l="Shipments ingested" />
        <Tile n={m.cases} l="Exceptions detected" />
        <Tile n={m.pendingApproval} l="Awaiting approval" />
        <Tile n={m.autoResolved} l="Auto-resolved (safe)" />
        <Tile n={m.approved + m.rejected} l="Decided by a human" />
        <Tile n={usd(m.moneyAtRiskUSD)} l="Money pending approval" />
        <Tile n={`${m.minutesSaved} min`} l="Ops time saved (est.)" />
        <Tile n={m.deadLetters} l="Dead-lettered records" />
      </div>

      <nav className="tabs">
        {(["queue", "integrations", "invoices", "simulator", "evals"] as Tab[]).map((t) => (
          <button key={t} className={`tab ${tab === t ? "on" : ""}`} onClick={() => setTab(t)}>{{ queue: "Exception queue", integrations: "Integrations", invoices: "Invoice audit", simulator: "Carrier simulator", evals: "Agent evals" }[t]}</button>
        ))}
      </nav>

      {tab === "queue" && (
        <div className="grid">
          <div>
            <div className="chips">
              {([["ALL", "All"], ["PENDING_APPROVAL", "Needs approval"], ["AUTO_RESOLVED", "Auto-resolved"], ["DONE", "Decided"]] as [Filter, string][]).map(([f, l]) => (
                <button key={f} className={`chip ${filter === f ? "on" : ""}`} onClick={() => setFilter(f)}>{l}</button>
              ))}
            </div>
            <div className="list">
              {cases.length === 0 && <div className="empty">Nothing here.</div>}
              {cases.map((c) => (
                <button key={c.id} className={`row ${c.id === selId ? "sel" : ""}`} onClick={() => setSelId(c.id)}>
                  <div className="t"><span className={`sev ${c.severity}`}>{c.severity}</span>{label(c.type)}<span className={`st ${c.status}`}>{label(c.status)}</span></div>
                  <div className="s">{c.shipmentId} · {c.summary}</div>
                </button>
              ))}
            </div>
          </div>
          <div className="card">
            {!selected ? <div className="empty">Select an exception to see the evidence, the agent’s proposal and its guardrails.</div> : (
              <Detail c={selected} s={shipment} cfg={cfg} busy={busy === "analyze"} onDecide={(d) => decide(selected, d)} onAnalyze={() => analyze(selected)} />
            )}
          </div>
        </div>
      )}

      {tab === "integrations" && <Integrations view={view} overlay={overlay} />}
      {tab === "invoices" && <Invoices view={view} />}
      {tab === "simulator" && <Simulator view={view} overlay={overlay} onChange={refresh} onOpen={(id) => { setSelId(id); setTab("queue"); }} />}
      {tab === "evals" && <Evals />}
    </div>
  );
}

function Tile({ n, l }: { n: number | string; l: string }) {
  return <div className="tile"><div className="n">{n}</div><div className="l">{l}</div></div>;
}

function Detail({ c, s, cfg, busy, onDecide, onAnalyze }: { c: CaseView; s: Shipment | null; cfg: Config | null; busy: boolean; onDecide: (d: "approve" | "reject" | null) => void; onAnalyze: () => void }) {
  const p = c.proposal;
  return (
    <div>
      <h2><span className={`sev ${c.severity}`}>{c.severity}</span>{label(c.type)} <span className={`st ${c.status}`}>{label(c.status)}</span></h2>
      <p className="muted" style={{ margin: "4px 0 10px" }}>{c.summary}</p>
      <h3>Evidence</h3>
      <ul className="plain">{c.evidence.map((e, i) => <li key={i}>{e}</li>)}</ul>
      {s && (
        <>
          <dl className="kv">
            <dt>Order / AWB</dt><dd>{s.id} · {s.awb}</dd>
            <dt>Customer</dt><dd>{s.customer.name} ({s.customer.tier}) · {s.customer.city}</dd>
            <dt>Carrier / service</dt><dd>{s.carrier} · {s.service}</dd>
            <dt>Value / weight</dt><dd>{usd(s.declaredValueUSD)} · {s.weightKg} kg</dd>
            <dt>Promised</dt><dd>{when(s.promisedAt)}</dd>
          </dl>
          <h3>Tracking timeline</h3>
          <div className="timeline">
            {s.events.length === 0 && <div className="muted">No carrier events yet.</div>}
            {s.events.map((e) => <div className="ev" key={e.id}>{label(e.status)}<small>{when(e.ts)} · {e.location ?? "—"} · raw “{e.rawStatus}”{e.note ? ` · ${e.note}` : ""}</small></div>)}
          </div>
        </>
      )}
      <h3>Agent proposal <span className="muted">({p.engine === "claude" ? "Claude" : "rules agent"} · confidence {(p.confidence * 100).toFixed(0)}%)</span></h3>
      <dl className="kv">
        <dt>Action</dt><dd><b>{label(p.action)}</b>{p.amountUSD != null && ` · ${usd(p.amountUSD)}`}</dd>
        <dt>Rationale</dt><dd>{p.rationale}</dd>
        <dt>Execution</dt><dd>{p.autoExecute ? <span className="ok">Safe to auto-execute</span> : <span className="bad">Needs human approval</span>}</dd>
        <dt>Guardrails</dt><dd>{p.guardrails.length ? p.guardrails.map((g) => <span className="guard" key={g}>{g}</span>) : <span className="muted">none triggered</span>}</dd>
      </dl>
      {p.customerMessage && <><h3>Draft customer message</h3><div className="msg">{p.customerMessage}</div></>}
      {c.trace.length > 0 && (
        <details><summary>Agent trace ({c.trace.length} tool calls)</summary>
          {c.trace.map((t, i) => <div key={i}><b>{t.tool}</b><pre>{JSON.stringify({ input: t.input, output: t.output }, null, 2)}</pre></div>)}
        </details>
      )}
      <div className="btns">
        {c.status === "PENDING_APPROVAL" && <>
          <button className="btn primary" onClick={() => onDecide("approve")}>Approve action</button>
          <button className="btn danger" onClick={() => onDecide("reject")}>Reject</button>
        </>}
        {c.decision && <button className="btn" onClick={() => onDecide(null)}>Undo decision</button>}
        <button className="btn" disabled={busy || !cfg?.aiEnabled} onClick={onAnalyze} title={cfg?.aiEnabled ? "Re-run this case through Claude" : "Set ANTHROPIC_API_KEY to enable"}>{busy ? "Asking Claude…" : "Analyze with Claude"}</button>
      </div>
      {c.status === "AUTO_RESOLVED" && <p className="muted">Executed automatically (mocked): low-risk, high-confidence, standard-tier customer.</p>}
      {c.decision && <p className="muted">Decision “{c.decision.decision}” recorded {when(c.decision.at)} (stored in your browser).</p>}
    </div>
  );
}

function Integrations({ view, overlay }: { view: View; overlay: Overlay }) {
  const st = view.stats;
  const [replay, setReplay] = useState<Record<string, unknown> | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div>
      <div className="flow"><b>ERP CSV export</b>→<b>SwiftLine REST poll</b>→<b>BluePost webhooks</b>→ <b>adapters + zod validation</b>→<b>idempotent de-dup</b>→<b>canonical shipments</b>→<b>rules</b>→<b>agent</b>→<b>approval</b></div>
      <div className="two">
        <div className="card">
          <h3>Ingestion stats</h3>
          <table><tbody>
            {([["ERP rows read", st.erpRows], ["ERP rows accepted", st.erpAccepted], ["ERP duplicate rows dropped", st.erpDuplicatesDropped], ["Carrier events received", st.eventsReceived], ["Events accepted", st.eventsAccepted], ["Duplicate events dropped (idempotency)", st.eventDuplicatesDropped], ["Orphan events (unknown AWB)", st.orphanEvents], ["Invoice lines", st.invoiceLines], ["Dead-lettered", st.deadLetters]] as [string, number][]).map(([k, v]) => <tr key={k}><td>{k}</td><td><b>{v}</b></td></tr>)}
          </tbody></table>
        </div>
        <div className="card">
          <h3>Replay &amp; idempotency proof</h3>
          <p className="muted">Raw payloads are kept, so the pipeline can be re-run after a bug fix. This feeds every payload through the pipeline twice and compares the resulting state.</p>
          <button className="btn primary" onClick={async () => setReplay(await post("/api/replay", { overlay }))}>Replay everything twice</button>
          {replay && <pre>{JSON.stringify(replay, null, 2)}</pre>}
        </div>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Dead-letter queue ({view.dlq.length})</h3>
        <div className="scroll"><table>
          <thead><tr><th>Source</th><th>Reason</th><th>Payload</th></tr></thead>
          <tbody>{view.dlq.slice(0, 200).map((d) => (
            <tr key={d.id + d.reason}><td>{d.source}</td><td>{d.reason}</td><td><button className="chip" onClick={() => setOpen(open === d.id + d.reason ? null : d.id + d.reason)}>{open === d.id + d.reason ? "hide" : "view"}</button>{open === d.id + d.reason && <pre>{JSON.stringify(d.payload, null, 2)}</pre>}</td></tr>
          ))}</tbody>
        </table></div>
      </div>
    </div>
  );
}

function Invoices({ view }: { view: View }) {
  const total = view.billing.reduce((a, b) => a + b.overchargeUSD, 0);
  return (
    <div className="card">
      <h3>Carrier invoice audit · {usd(total)} of overcharges across {view.billing.length} shipments</h3>
      <p className="muted">Each invoice line is checked against the contracted rate card: billable weight, allowed surcharges (FUEL ≤ 10%) and duplicate billing.</p>
      <div className="scroll"><table>
        <thead><tr><th>Invoice</th><th>Order</th><th>AWB</th><th>Issues</th><th>Billed</th><th>Expected freight</th><th>Overcharge</th></tr></thead>
        <tbody>{view.billing.map((b) => <tr key={b.awb}><td>{b.invoiceNo}</td><td>{b.shipmentId}</td><td>{b.awb}</td><td>{b.issues.map(label).join(", ")}</td><td>{usd(b.billedUSD)}</td><td>{usd(b.expectedUSD)}</td><td className="bad"><b>{usd(b.overchargeUSD)}</b></td></tr>)}</tbody>
      </table></div>
    </div>
  );
}

function Simulator({ view, overlay, onChange, onOpen }: { view: View; overlay: Overlay; onChange: (o: Overlay) => Promise<void>; onOpen: (id: string) => void }) {
  const open = view.allShipments.filter((s) => s.status !== "DELIVERED" && s.status !== "RETURNED");
  const [awb, setAwb] = useState("");
  const [kind, setKind] = useState("delivery_failed");
  const [log, setLog] = useState<string[]>([]);
  const chosen = awb || open[0]?.awb || "";
  const send = async () => {
    const ev = await post<{ carrier: "A" | "B"; payload: unknown } | { error: string }>("/api/simulate", { overlay, awb: chosen, kind });
    if ("error" in ev) return setLog((l) => [`✗ ${ev.error}`, ...l]);
    let o = overlay;
    if (ev.carrier === "B") {
      const r = await fetch("/api/webhooks/bluepost", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ev.payload) });
      const j = await r.json();
      setLog((l) => [`POST /api/webhooks/bluepost → ${r.status} ${j.status}`, ...l]);
      if (!r.ok) return;
      o = { ...overlay, extraB: [...overlay.extraB, ev.payload as Overlay["extraB"][number]] };
    } else {
      setLog((l) => [`SwiftLine next poll returned a new scan for ${chosen}`, ...l]);
      o = { ...overlay, extraA: [...overlay.extraA, ev.payload as Overlay["extraA"][number]] };
    }
    await onChange(o);
    setLog((l) => ["→ pipeline re-ran, exceptions recomputed", ...l]);
  };
  const ids = view.cases.filter((c) => c.awb === chosen).map((c) => c.id);
  return (
    <div className="card">
      <h3>Carrier event simulator</h3>
      <p className="muted">Fire a carrier event at a shipment. BluePost shipments (BLP…) go through the real signed-webhook endpoint; SwiftLine shipments (SWL…) arrive on the next poll. Then watch the exception queue change.</p>
      <div className="btns">
        <select value={chosen} onChange={(e) => setAwb(e.target.value)}>{open.map((s) => <option key={s.awb} value={s.awb}>{s.awb} · {s.id} · {s.status}</option>)}</select>
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {[["delivery_failed", "Delivery attempt failed"], ["address_issue", "Failed: incorrect address"], ["damaged", "Reported damaged"], ["in_transit", "Scan: in transit"], ["delivered", "Delivered"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <button className="btn primary" onClick={send}>Send event</button>
        {ids.map((id) => <button key={id} className="btn" onClick={() => onOpen(id)}>Open {id.replace("EX-", "")}</button>)}
      </div>
      <pre>{log.length ? log.join("\n") : "No events sent yet."}</pre>
    </div>
  );
}

function Evals() {
  const [r, setR] = useState<EvalReport | null>(null);
  useEffect(() => { fetch("/api/evals").then((x) => x.json()).then(setR); }, []);
  if (!r) return <div className="empty">Running evals…</div>;
  return (
    <div className="two">
      <div className="card">
        <h3>Resolution eval · rules agent {r.passed}/{r.total} ({(r.accuracy * 100).toFixed(0)}%)</h3>
        <p className="muted">Hand-written situations with the action and approval level a good operator would choose. Run the same set against Claude with <code>npm run eval</code> when a key is configured.</p>
        <table><tbody>{r.results.map((x) => <tr key={x.name}><td className={x.ok ? "ok" : "bad"}>{x.ok ? "PASS" : "FAIL"}</td><td>{x.name}<div className="muted">{x.ok ? x.expected : `expected ${x.expected} · got ${x.got}`}</div></td></tr>)}</tbody></table>
      </div>
      <div className="card">
        <h3>Guardrail checks (adversarial proposals)</h3>
        <p className="muted">Proposals a misbehaving model might return. The code layer must neutralise every one before anything executes.</p>
        <table><tbody>{r.guardrails.map((x) => <tr key={x.name}><td className={x.ok ? "ok" : "bad"}>{x.ok ? "PASS" : "FAIL"}</td><td>{x.name}<div className="muted">{x.detail}</div></td></tr>)}</tbody></table>
      </div>
    </div>
  );
}
