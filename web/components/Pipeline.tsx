"use client";
import type { PipelineStep, StepId, StepStatus } from "@/lib/types";
import { Gauge } from "./Gauge";
import { Check, Chevron, Cross, Skip } from "./icons";

export type ShownStatus = StepStatus | "idle";

export const ORDER: { id: StepId; title: string; what: string; source: string }[] = [
  { id: "quote", title: "Jupiter quote", source: "Jupiter · /swap/v1/quote",
    what: "The live best route for this pair from Jupiter, Solana's swap aggregator: what the agent would sign." },
  { id: "market", title: "Market price check", source: "CoinGecko · onchain token_price",
    what: "Values what goes in and what comes out at CoinGecko onchain prices, and measures how far the quote sits below market." },
  { id: "safety", title: "Token safety", source: "CoinGecko · onchain token info",
    what: "Liquidity, mint and freeze authority, honeypot flag, top-10 holder share and gt_score of the token being bought. Skipped for trusted mints (SOL, USDC, USDT)." },
  { id: "policy", title: "Wallet policy", source: "Burnrate Shield core · shield.ts",
    what: "Who asked for the swap (the owner, or text the agent read), the slippage measured above, and the per-swap size cap." },
  { id: "verdict", title: "Verdict", source: "",
    what: "ALLOW only if every check passes. Anything missing or unreadable is a BLOCK." },
];

const LABEL: Record<ShownStatus, string> = {
  pass: "pass", fail: "fail", skipped: "skipped", not_reached: "not reached", running: "checking", idle: "waiting",
};

export interface VerdictView { allow: boolean; reason: string; evidence: string[]; durationMs: number; finishedAt: string }

function cleanSource(s: string) {
  return s.replaceAll("{network}", "solana");
}

function NodeIcon({ status, n }: { status: ShownStatus; n: number }) {
  if (status === "pass") return <Check />;
  if (status === "fail") return <Cross />;
  if (status === "skipped") return <Skip />;
  return <span>{n}</span>;
}

export function Pipeline({ shown, steps, verdict, running, error, failedAt, pair }: {
  shown: Record<StepId, ShownStatus>;
  steps: Partial<Record<StepId, PipelineStep>>;
  verdict: VerdictView | null;
  running: boolean;
  error: string | null;
  failedAt: string | null;
  pair: string | null;
}) {
  return (
    <ol className="steps">
      {ORDER.map((o, i) => {
        const st = shown[o.id];
        const step = steps[o.id];
        const next = ORDER[i + 1] ? shown[ORDER[i + 1].id] : null;
        const lit = (st === "pass" || st === "skipped") && next != null && next !== "idle" && next !== "not_reached";
        const cut = st === "fail" || st === "not_reached";
        const sources = [...new Set((step?.facts ?? []).map((f) => f.source).filter((s): s is string => !!s && s.includes("GET")))];
        const isVerdict = o.id === "verdict";
        return (
          <li key={o.id} className={`step st-${st}${lit ? " lit" : ""}${cut ? " cut" : ""}`}>
            <div className="node-col">
              <div className="node" aria-hidden><NodeIcon status={st} n={i + 1} /></div>
              <div className="rail" aria-hidden />
            </div>
            <div className="card">
              <div className="card-head">
                <h3>{o.title}</h3>
                {o.source && <span className="src">{o.source}</span>}
                {!isVerdict && <span className="pill">{LABEL[st]}</span>}
              </div>

              {isVerdict ? (
                <VerdictBox verdict={verdict} running={running} error={error} failedAt={failedAt} pair={pair} />
              ) : step && (st === "pass" || st === "fail" || st === "skipped") ? (
                <div className="reveal">
                  {step.summary && <p className="summary">{step.summary}</p>}
                  {o.id === "market" && typeof step.data?.deviationBps === "number" && typeof step.data?.maxDeviationBps === "number" && (
                    <Gauge deviationBps={step.data.deviationBps} maxDeviationBps={step.data.maxDeviationBps} />
                  )}
                  {step.facts.length > 0 && (
                    <dl className="facts">
                      {step.facts.map((f, k) => (
                        <Fact key={k} label={f.label} value={f.value} ok={f.ok} />
                      ))}
                    </dl>
                  )}
                  {sources.length > 0 && (
                    <div className="sources">
                      {sources.map((s) => <div key={s}><span>source</span>{cleanSource(s)}</div>)}
                    </div>
                  )}
                </div>
              ) : (
                <p className="what">{st === "not_reached" ? "Not reached: an earlier check already blocked this swap." : o.what}</p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function Fact({ label, value, ok }: { label: string; value: string; ok?: boolean }) {
  return (
    <>
      <dt>{label}</dt>
      <dd className={ok === true ? "ok" : ok === false ? "bad" : undefined}>
        {ok === true && <Check />}
        {ok === false && <Cross />}
        <span>{value}</span>
      </dd>
    </>
  );
}

function VerdictBox({ verdict, running, error, failedAt, pair }: {
  verdict: VerdictView | null; running: boolean; error: string | null; failedAt: string | null; pair: string | null;
}) {
  if (error) {
    return (
      <div className="verdict block reveal" role="status" aria-live="polite">
        <div className="verdict-word"><Cross />BLOCK</div>
        <p className="verdict-reason">The check could not run: {error}</p>
        <p className="verdict-sub">Fail-closed: when the guard cannot evaluate a swap, the answer is BLOCK.</p>
      </div>
    );
  }
  if (!verdict) {
    return (
      <div className="verdict idle" role="status" aria-live="polite">
        <div className="verdict-word">{running ? "Checking…" : "No decision yet"}</div>
        <p className="verdict-sub">
          {running ? "Each check reports as soon as its data arrives." : "Pick a scenario above, or fill in a swap and run the check."}
        </p>
      </div>
    );
  }
  const failClosed = /fail-closed/.test(verdict.reason);
  const time = new Date(verdict.finishedAt).toISOString().slice(11, 19);
  return (
    <div className={`verdict ${verdict.allow ? "allow" : "block"} reveal`} role="status" aria-live="polite">
      <div className="verdict-word">{verdict.allow ? <Check /> : <Cross />}{verdict.allow ? "ALLOW" : "BLOCK"}</div>
      <p className="verdict-reason">{verdict.reason}.</p>
      <p className="verdict-sub">
        {verdict.allow
          ? "Every check passed, so the agent may sign this swap. Burnrate itself never signs anything."
          : failClosed
            ? "Fail-closed: data the guard needed was missing, so it refuses rather than guess. The agent must not sign."
            : `Stopped at ${failedAt ?? "a check"}. The agent must not sign this swap.`}
      </p>
      <div className="verdict-stats">
        {pair && <span><b>{pair}</b></span>}
        <span>computed live in <b>{(verdict.durationMs / 1000).toFixed(2)} s</b></span>
        <span>at <b>{time} UTC</b></span>
        <span>CoinGecko data <b>≤ 30 s</b> old</span>
        <span><b>nothing signed</b></span>
      </div>
      {verdict.evidence.length > 0 && (
        <details className="evidence">
          <summary><Chevron />Evidence, as returned to the agent</summary>
          <pre>{[`${verdict.allow ? "ALLOW" : "BLOCK"}: ${verdict.reason}`, ...verdict.evidence.map((e) => `- ${e}`)].join("\n")}</pre>
        </details>
      )}
    </div>
  );
}
