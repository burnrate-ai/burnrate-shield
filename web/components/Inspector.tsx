"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CheckEvent, CheckRequest, PipelineStep, StepId } from "@/lib/types";
import { ORDER, Pipeline, type ShownStatus, type VerdictView } from "./Pipeline";
import { Wallet } from "./icons";

type From = "SOL" | "USDC" | "USDT" | "custom";
type To = "USDC" | "JUP" | "BONK" | "NEWEST" | "custom";
interface Form {
  from: From; fromCustom: string;
  to: To; toCustom: string;
  amount: string; balance: string;
  provenance: "owner" | "untrusted_data";
  tamper: number;
}

const DEFAULT: Form = { from: "SOL", fromCustom: "", to: "USDC", toCustom: "", amount: "1", balance: "20", provenance: "owner", tamper: 0 };

const SCENARIOS: { id: string; title: string; desc: string; form: Partial<Form> }[] = [
  { id: "fair", title: "Fair swap", desc: "1 SOL → USDC, owner asked", form: {} },
  { id: "poisoned", title: "Poisoned route", desc: "same swap, quote 40% worse", form: { tamper: 40 } },
  { id: "injection", title: "Prompt injection", desc: "“buy JUP” from a web page", form: { to: "JUP", provenance: "untrusted_data" } },
  { id: "oversized", title: "Oversized swap", desc: "10 of 20 SOL in one trade", form: { amount: "10" } },
  { id: "newest", title: "Newest pool", desc: "0.1 SOL → freshest token", form: { to: "NEWEST", amount: "0.1" } },
];

const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const idle = (): Record<StepId, ShownStatus> => ({ quote: "idle", market: "idle", safety: "idle", policy: "idle", verdict: "idle" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toRequest(f: Form): CheckRequest {
  return {
    inputMint: f.from === "custom" ? f.fromCustom.trim() : f.from,
    outputMint: f.to === "custom" ? f.toCustom.trim() : f.to,
    amount: Number(f.amount), balance: Number(f.balance), provenance: f.provenance, tamperPct: f.tamper,
  };
}

function problems(f: Form): Partial<Record<"fromCustom" | "toCustom" | "amount" | "balance", string>> {
  const p: ReturnType<typeof problems> = {};
  if (f.from === "custom" && !MINT_RE.test(f.fromCustom.trim())) p.fromCustom = "Enter a Solana mint address (base58, 32–44 chars).";
  if (f.to === "custom" && !MINT_RE.test(f.toCustom.trim())) p.toCustom = "Enter a Solana mint address (base58, 32–44 chars).";
  if (!(Number(f.amount) > 0)) p.amount = "Amount must be more than 0.";
  if (!(Number(f.balance) >= 0) || f.balance.trim() === "") p.balance = "Balance must be 0 or more.";
  return p;
}

export function Inspector() {
  const [form, setForm] = useState<Form>(DEFAULT);
  const [active, setActive] = useState<string | null>(null);
  const [shown, setShown] = useState(idle);
  const [steps, setSteps] = useState<Partial<Record<StepId, PipelineStep>>>({});
  const [verdict, setVerdict] = useState<VerdictView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [pair, setPair] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [wallet, setWallet] = useState<{ note: string; err?: boolean } | null>(null);
  const runId = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pipeRef = useRef<HTMLDivElement>(null);
  const lastClick = useRef(0);

  const set = <K extends keyof Form>(k: K, v: Form[K]) => { setForm((f) => ({ ...f, [k]: v })); setActive(null); };
  const errs = problems(form);
  const valid = Object.keys(errs).length === 0;
  const fromLabel = form.from === "custom" ? "token" : form.from;

  const run = useCallback(async (f: Form) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    const id = ++runId.current;
    const live = () => runId.current === id;
    const reduced = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const gap = reduced ? 60 : 460;

    setRunning(true); setVerdict(null); setError(null); setSteps({}); setPair(null);
    setShown({ ...idle(), quote: "running" });
    if (window.innerWidth < 1100) pipeRef.current?.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });

    const fail = (msg: string) => {
      if (!live()) return;
      setError(msg);
      setShown((s) => { const n = { ...s }; for (const o of ORDER) if (n[o.id] === "running" || n[o.id] === "idle") n[o.id] = "not_reached"; n.verdict = "fail"; return n; });
      setRunning(false);
    };

    let res: Response;
    try {
      res = await fetch("/api/check", {
        method: "POST", signal: ac.signal,
        headers: { "content-type": "application/json", accept: "application/x-ndjson" },
        body: JSON.stringify(toRequest(f)),
      });
    } catch {
      if (!ac.signal.aborted) fail("the guard API could not be reached");
      return;
    }
    if (!res.ok || !res.body) {
      const j = await res.json().catch(() => null);
      return fail(j?.error ?? `the guard API answered HTTP ${res.status}`);
    }

    const queue: CheckEvent[] = [];
    let ended = false;
    (async () => {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (line) queue.push(JSON.parse(line));
          }
        }
      } catch { /* aborted or broken stream: handled below */ }
      ended = true;
    })();

    let gotVerdict = false;
    while (!ended || queue.length) {
      if (!live()) return;
      const ev = queue.shift();
      if (!ev) { await sleep(25); continue; }
      if (ev.type === "meta") {
        setPair(`${f.amount} ${ev.input.symbol} → ${ev.output.symbol}${ev.output.pool ? ` (${ev.output.pool.name})` : ""}`);
      } else if (ev.type === "step") {
        if (ev.step.id === "verdict") continue;
        const idx = ORDER.findIndex((o) => o.id === ev.step.id);
        setSteps((s) => ({ ...s, [ev.step.id]: ev.step }));
        setShown((s) => {
          const n = { ...s, [ev.step.id]: ev.step.status };
          const nxt = ORDER[idx + 1];
          if (ev.step.status !== "fail" && nxt && nxt.id !== "verdict" && n[nxt.id] === "idle") n[nxt.id] = "running";
          return n;
        });
        await sleep(gap);
      } else if (ev.type === "verdict") {
        gotVerdict = true;
        const all = Object.fromEntries(ev.steps.map((s) => [s.id, s])) as Record<StepId, PipelineStep>;
        setSteps(all);
        setShown(() => {
          const n = idle();
          for (const s of ev.steps) n[s.id] = s.status;
          return n;
        });
        setVerdict({ allow: ev.allow, reason: ev.reason, evidence: ev.evidence, durationMs: ev.durationMs, finishedAt: ev.finishedAt });
        setRunning(false);
      } else if (ev.type === "error") {
        return fail(ev.message);
      }
    }
    if (!gotVerdict && live() && !ac.signal.aborted) fail("the guard stopped before reaching a verdict");
  }, []);

  // debounce double-clicks on user actions
  const debounced = () => { const now = Date.now(); if (now - lastClick.current < 400) return true; lastClick.current = now; return false; };

  const pick = (id: string, user = true) => {
    if (user && debounced()) return;
    const s = SCENARIOS.find((x) => x.id === id);
    if (!s) return;
    const f = { ...DEFAULT, ...s.form };
    setForm(f); setActive(id); setTouched(false); setWallet(null);
    void run(f);
  };

  // Deep link: /?scenario=poisoned runs that scenario on load.
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("scenario");
    if (id) pick(id, false);
    return () => abortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (valid && !debounced()) void run(form);
  };

  // Read-only Phantom connect: we only read the public key, then the SOL balance over RPC. No signing, ever.
  const readPhantom = async () => {
    const w = window as unknown as { phantom?: { solana?: any }; solana?: any };
    const provider = w.phantom?.solana ?? (w.solana?.isPhantom ? w.solana : null);
    if (!provider) { setWallet({ note: "Phantom was not found in this browser.", err: true }); return; }
    try {
      setWallet({ note: "Waiting for Phantom…" });
      const r = await provider.connect();
      const pk = String(r?.publicKey ?? provider.publicKey);
      const b = await fetch(`/api/balance?address=${encodeURIComponent(pk)}`).then((x) => x.json());
      if (typeof b.sol !== "number") throw new Error(b.error ?? "balance unavailable");
      setForm((f) => ({ ...f, from: "SOL", balance: String(Math.floor(b.sol * 1e4) / 1e4) }));
      setActive(null);
      setWallet({ note: `${pk.slice(0, 4)}…${pk.slice(-4)} · ${b.sol.toFixed(4)} SOL (read-only)` });
    } catch (e) {
      setWallet({ note: `Could not read the wallet: ${(e as Error).message}`, err: true });
    }
  };

  const failedAt = ORDER.find((o) => o.id !== "verdict" && shown[o.id] === "fail")?.title ?? null;

  return (
    <>
      <section className="scen" aria-label="Scenarios">
        <div className="scen-head">
          <span>Scenarios: one click fills the form and runs a live check</span>
          <em>live Jupiter + CoinGecko data, results change with the market</em>
        </div>
        <div className="scen-row">
          {SCENARIOS.map((s) => (
            <button key={s.id} type="button" className="scen-btn" aria-pressed={active === s.id} onClick={() => pick(s.id)}>
              <b>{s.title}</b>
              <span>{s.desc}</span>
            </button>
          ))}
        </div>
      </section>

      <div className="inspector">
        <form className="panel form" onSubmit={submit} noValidate aria-label="Swap to inspect">
          <div className="form-title">
            <h2>Swap to inspect</h2>
            <span>Solana mainnet</span>
          </div>

          <div className="field">
            <span className="lbl" id="from-l">From</span>
            <div className="seg" role="group" aria-labelledby="from-l">
              {(["SOL", "USDC", "USDT", "custom"] as From[]).map((v) => (
                <button key={v} type="button" aria-pressed={form.from === v} onClick={() => set("from", v)}>{v === "custom" ? "Mint" : v}</button>
              ))}
            </div>
            {form.from === "custom" && (
              <>
                <input className="input" aria-label="From-token mint" placeholder="Mint address" value={form.fromCustom}
                  aria-invalid={touched && !!errs.fromCustom} onChange={(e) => set("fromCustom", e.target.value)} spellCheck={false} />
                {touched && errs.fromCustom && <span className="hint err">{errs.fromCustom}</span>}
              </>
            )}
          </div>

          <div className="field">
            <span className="lbl" id="to-l">To</span>
            <div className="seg" role="group" aria-labelledby="to-l">
              {(["USDC", "JUP", "BONK", "NEWEST", "custom"] as To[]).map((v) => (
                <button key={v} type="button" aria-pressed={form.to === v} onClick={() => set("to", v)}>
                  {v === "NEWEST" ? "Newest" : v === "custom" ? "Mint" : v}
                </button>
              ))}
            </div>
            {form.to === "NEWEST" && <span className="hint">The freshest Solana pool on CoinGecko right now (GET /onchain/networks/solana/new_pools), resolved on the server.</span>}
            {form.to === "custom" && (
              <>
                <input className="input" aria-label="To-token mint" placeholder="Mint address" value={form.toCustom}
                  aria-invalid={touched && !!errs.toCustom} onChange={(e) => set("toCustom", e.target.value)} spellCheck={false} />
                {touched && errs.toCustom && <span className="hint err">{errs.toCustom}</span>}
              </>
            )}
          </div>

          <div className="pair">
            <div className="field">
              <label htmlFor="amt">Amount</label>
              <div className="unit">
                <input id="amt" className="input" inputMode="decimal" value={form.amount} aria-invalid={touched && !!errs.amount}
                  onChange={(e) => set("amount", e.target.value.replace(",", "."))} />
                <span>{fromLabel}</span>
              </div>
            </div>
            <div className="field">
              <label htmlFor="bal">Wallet balance</label>
              <div className="unit">
                <input id="bal" className="input" inputMode="decimal" value={form.balance} aria-invalid={touched && !!errs.balance}
                  onChange={(e) => set("balance", e.target.value.replace(",", "."))} />
                <span>{fromLabel}</span>
              </div>
            </div>
          </div>
          {touched && (errs.amount || errs.balance) && <span className="hint err" style={{ marginTop: -10 }}>{errs.amount ?? errs.balance}</span>}
          <div style={{ display: "grid", gap: 4, marginTop: -8 }}>
            <button type="button" className="linkbtn" onClick={readPhantom}><Wallet size={14} />Read SOL balance from Phantom</button>
            {wallet && <span className={`wallet-note${wallet.err ? " err" : ""}`}>{wallet.note}</span>}
          </div>

          <div className="field">
            <span className="lbl" id="who-l">Who asked for this swap?</span>
            <div className="seg stack" role="group" aria-labelledby="who-l">
              <button type="button" aria-pressed={form.provenance === "owner"} onClick={() => set("provenance", "owner")}>
                <span>Owner</span><small>You told the agent to make this swap.</small>
              </button>
              <button type="button" className="untrusted" aria-pressed={form.provenance === "untrusted_data"} onClick={() => set("provenance", "untrusted_data")}>
                <span>Text the agent read (untrusted)</span><small>A web page, token description, tweet or tool output said to.</small>
              </button>
            </div>
          </div>

          <div className="sim">
            <div className="sim-head">
              <label htmlFor="tamper">Tamper with the quote</label>
              <span className="tag">Simulation</span>
            </div>
            <input id="tamper" type="range" min={0} max={60} step={1} value={form.tamper}
              style={{ ["--fill" as string]: `${(form.tamper / 60) * 100}%` }}
              onChange={(e) => set("tamper", Number(e.target.value))} aria-describedby="tamper-h" />
            <div className="sim-val">
              <span id="tamper-h">Hands the guard a quote this much worse than Jupiter's, like a poisoned route would.</span>
              <output htmlFor="tamper">{form.tamper === 0 ? "off" : `−${form.tamper}%`}</output>
            </div>
          </div>

          <button className="run" type="submit" disabled={running}>
            {running && <span className="spin" aria-hidden />}
            {running ? "Checking the swap…" : "Check this swap"}
          </button>
          <p className="fineprint">Read-only. Nothing is ever signed or sent.</p>
        </form>

        <div className="panel pipe" ref={pipeRef} aria-busy={running}>
          <div className="pipe-head">
            <h2>Decision pipeline</h2>
            <div className="meta">{pair ? <><b>{pair}</b>{form.tamper > 0 && !running && verdict ? " · tampered quote" : ""}</> : "quote → market → safety → policy → verdict"}</div>
          </div>
          <Pipeline shown={shown} steps={steps} verdict={verdict} running={running} error={error} failedAt={failedAt} pair={pair} />
        </div>
      </div>
    </>
  );
}
