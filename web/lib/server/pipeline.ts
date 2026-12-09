// The Swap Inspector pipeline. It runs the SAME code as the CLI demo, the tests and the MCP tool:
// price-guard.ts, jupiter.ts and shield.ts are imported from the repository root, not copied.
import { coingecko, guardSwapSteps, MINTS, type MarketData, type GuardStep } from "../../../price-guard.js";
import { jupiterQuote } from "../../../jupiter.js";
import { newState, type ShieldConfig } from "../../../shield.js";
import type { CheckEvent, CheckRequest, PipelineStep } from "../types";
import { cachedFetch } from "./cache";
import { serverEnv } from "./env";

export const PRESETS: Record<string, string> = {
  SOL: MINTS.SOL,
  USDC: MINTS.USDC,
  USDT: MINTS.USDT,
  JUP: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  BONK: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
};
const SYMBOL_OF: Record<string, string> = Object.fromEntries(Object.entries(PRESETS).map(([s, m]) => [m, s]));
const MINT_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

// Same thresholds the price-guard defaults use; surfaced to the UI so the gauge draws the real band.
const MIN_LIQUIDITY_USD = 50_000;
const MAX_TOP10_PCT = 80;

let md: MarketData | null = null;
function market(): MarketData {
  if (md) return md;
  const env = serverEnv();
  md = coingecko({ apiKey: env.coingeckoKey, plan: env.coingeckoKey ? env.coingeckoPlan : "demo", fetchImpl: cachedFetch });
  return md;
}

function cgBase() {
  const env = serverEnv();
  const pro = env.coingeckoKey && env.coingeckoPlan === "pro";
  return {
    base: pro ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3",
    headers: env.coingeckoKey ? { [pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: env.coingeckoKey } : {},
  };
}

export class InputError extends Error {}

export function resolveMint(v: string, field: string): string {
  const s = String(v ?? "").trim();
  if (PRESETS[s.toUpperCase()]) return PRESETS[s.toUpperCase()];
  if (MINT_RE.test(s)) return s;
  throw new InputError(`${field}: expected SOL/USDC/USDT/JUP/BONK or a Solana mint address`);
}

/** Freshest Solana pool on CoinGecko (GET /onchain/networks/solana/new_pools), cached ≤30 s. */
export async function newestPool() {
  const { base, headers } = cgBase();
  const r = await cachedFetch(`${base}/onchain/networks/solana/new_pools?include=base_token`, { headers: { accept: "application/json", ...headers } });
  if (!r.ok) throw new Error(`CoinGecko new_pools HTTP ${r.status}`);
  const j: any = await r.json();
  const skip = new Set([MINTS.SOL, MINTS.USDC, MINTS.USDT]);
  for (const p of j?.data ?? []) {
    const id: string | undefined = p?.relationships?.base_token?.data?.id;
    const mint = id?.replace(/^solana_/, "");
    if (!mint || skip.has(mint)) continue;
    const tok = (j.included ?? []).find((t: any) => t?.id === id)?.attributes;
    return {
      mint,
      symbol: String(tok?.symbol ?? mint.slice(0, 4)),
      pool: {
        name: String(p.attributes?.name ?? ""),
        address: String(p.attributes?.address ?? ""),
        createdAt: p.attributes?.pool_created_at ?? null,
        reserveUsd: p.attributes?.reserve_in_usd != null ? Number(p.attributes.reserve_in_usd) : null,
      },
    };
  }
  throw new Error("CoinGecko new_pools returned no usable pool");
}

async function symbolOf(mint: string): Promise<string> {
  if (SYMBOL_OF[mint]) return SYMBOL_OF[mint];
  try { return (await market().tokenSafety(mint))?.symbol ?? short(mint); } catch { return short(mint); }
}

const short = (m: string) => (m.length > 12 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m);
const fmt = (n: number) => {
  if (!Number.isFinite(n)) return String(n);
  const a = Math.abs(n);
  return a >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : a >= 1 ? n.toFixed(4).replace(/0+$/, "").replace(/\.$/, "") : n.toPrecision(4);
};

export function validate(body: any): CheckRequest & { tamperPct: number } {
  const amount = Number(body?.amount), balance = Number(body?.balance), tamperPct = Number(body?.tamperPct ?? 0);
  if (!(amount > 0) || !Number.isFinite(amount) || amount > 1e12) throw new InputError("amount must be a positive number");
  if (!(balance >= 0) || !Number.isFinite(balance) || balance > 1e15) throw new InputError("wallet balance must be zero or a positive number");
  if (!(tamperPct >= 0 && tamperPct <= 60)) throw new InputError("tamper must be between 0 and 60%");
  const provenance = body?.provenance === "untrusted_data" ? "untrusted_data" : body?.provenance === "owner" ? "owner" : null;
  if (!provenance) throw new InputError("provenance must be 'owner' or 'untrusted_data'");
  return { inputMint: String(body?.inputMint ?? ""), outputMint: String(body?.outputMint ?? ""), amount, balance, provenance, tamperPct };
}

/** Runs one inspection and streams each step as it resolves. Never throws after validation: failures become BLOCK. */
export async function runCheck(req: CheckRequest & { tamperPct: number }, emit: (e: CheckEvent) => void) {
  const env = serverEnv();
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  const shieldCfg: ShieldConfig = { allowlist: new Set(), maxFractionBps: 2000, maxSwapFractionBps: env.maxSwapFractionBps };
  const pgCfg = { maxDeviationBps: env.maxDeviationBps, minLiquidityUsd: MIN_LIQUIDITY_USD, maxTop10HolderPct: MAX_TOP10_PCT };
  const config = { maxDeviationBps: env.maxDeviationBps, maxSwapFractionBps: env.maxSwapFractionBps, minLiquidityUsd: MIN_LIQUIDITY_USD, maxTop10HolderPct: MAX_TOP10_PCT };

  const quote: PipelineStep = { id: "quote", title: "Jupiter quote", status: "not_reached", facts: [] };
  const later: PipelineStep[] = [
    { id: "market", title: "Market price check", status: "not_reached", facts: [] },
    { id: "safety", title: "Token safety", status: "not_reached", facts: [] },
    { id: "policy", title: "Wallet policy", status: "not_reached", facts: [] },
  ];
  const finish = (allow: boolean, reason: string, evidence: string[], steps: PipelineStep[]) => {
    const verdict: PipelineStep = {
      id: "verdict", title: "Verdict", status: allow ? "pass" : "fail", summary: reason,
      facts: [{ label: "Decision", value: allow ? "ALLOW: safe to sign" : "BLOCK: do not sign" }],
    };
    emit({ type: "step", step: verdict });
    emit({ type: "verdict", allow, reason, evidence, steps: [...steps, verdict], durationMs: Date.now() - t0, finishedAt: new Date().toISOString() });
  };
  const failQuote = (msg: string) => {
    quote.status = "fail";
    quote.summary = msg;
    emit({ type: "step", step: quote });
    finish(false, `could not evaluate swap (${msg}); fail-closed`, [`BLOCK: could not evaluate swap (${msg}); fail-closed`], [quote, ...later]);
  };

  // 0. resolve tokens
  let inputMint: string, outputMint: string;
  let pool: { name: string; address: string; createdAt: string | null; reserveUsd: number | null } | undefined;
  let outSymbol: string | undefined;
  try {
    inputMint = resolveMint(req.inputMint, "from-token");
    if (req.outputMint.toUpperCase() === "NEWEST") {
      const n = await newestPool();
      outputMint = n.mint; outSymbol = n.symbol; pool = n.pool;
    } else outputMint = resolveMint(req.outputMint, "to-token");
  } catch (e) {
    const msg = (e as Error).message;
    emit({ type: "meta", input: { mint: "", symbol: req.inputMint }, output: { mint: "", symbol: req.outputMint }, config, startedAt });
    return failQuote(msg);
  }
  if (inputMint === outputMint) {
    emit({ type: "meta", input: { mint: inputMint, symbol: SYMBOL_OF[inputMint] ?? short(inputMint) }, output: { mint: outputMint, symbol: SYMBOL_OF[outputMint] ?? short(outputMint) }, config, startedAt });
    return failQuote("from-token and to-token are the same");
  }

  const [inSym, outSym] = await Promise.all([symbolOf(inputMint), outSymbol ? Promise.resolve(outSymbol) : symbolOf(outputMint)]);
  const input = { mint: inputMint, symbol: inSym }, output = { mint: outputMint, symbol: outSym, pool };
  emit({ type: "meta", input, output, config, startedAt });

  // 1. live Jupiter quote
  let q: Awaited<ReturnType<typeof jupiterQuote>>;
  try {
    q = await jupiterQuote(inputMint, outputMint, req.amount, market());
  } catch (e) {
    quote.facts.push({ label: "Pair", value: `${req.amount} ${inSym} → ${outSym}`, source: "Jupiter · GET lite-api.jup.ag/swap/v1/quote" });
    return failQuote((e as Error).message);
  }
  const tampered = req.tamperPct > 0;
  const outAmount = q.outAmount * (1 - req.tamperPct / 100);
  const impact = Number(q.raw?.priceImpactPct);
  quote.facts.push(
    { label: "Route", value: q.route, source: "Jupiter · GET lite-api.jup.ag/swap/v1/quote" },
    { label: "You pay", value: `${fmt(req.amount)} ${inSym}` },
    { label: "Jupiter quote", value: `${fmt(q.outAmount)} ${outSym}`, source: "Jupiter · outAmount" },
    ...(Number.isFinite(impact) ? [{ label: "Price impact (Jupiter)", value: `${(impact * 100).toFixed(3)}%`, source: "Jupiter · priceImpactPct" }] : []),
    ...(tampered ? [{ label: "Quote the agent received", value: `${fmt(outAmount)} ${outSym} (simulated ${req.tamperPct}% worse)`, source: "Simulation: tamper slider", ok: false }] : []),
    { label: "Decimals", value: `${inSym} ${q.inDecimals} · ${outSym} ${q.outDecimals}`, source: SYMBOL_OF[outputMint] ? "known mint" : "CoinGecko · GET /onchain/networks/solana/tokens/{mint}/info" },
  );
  quote.status = "pass";
  quote.summary = tampered
    ? `Jupiter found a route; the agent was handed a quote ${req.tamperPct}% worse (simulation)`
    : `Jupiter found a route via ${q.route}`;
  quote.data = { outAmount: q.outAmount, quotedOut: outAmount, tamperPct: req.tamperPct, inDecimals: q.inDecimals, outDecimals: q.outDecimals };
  emit({ type: "step", step: quote });

  // 2–4. price-guard (CoinGecko) then Shield core, streamed per step
  const scale = 10 ** q.inDecimals;
  const toRaw = (x: number) => BigInt(Math.round(x * scale));
  try {
    const d = await guardSwapSteps(
      { inputMint, outputMint, inAmount: req.amount, outAmount, provenance: req.provenance, route: tampered ? "jupiter (tampered)" : "jupiter",
        amountRaw: toRaw(req.amount), balance: toRaw(req.balance) },
      shieldCfg, newState(toRaw(req.balance)), pgCfg, market(),
      { onStep: (s: GuardStep) => emit({ type: "step", step: s as PipelineStep }) },
    );
    finish(d.allow, d.reason, d.evidence, [quote, ...(d.steps as PipelineStep[])]);
  } catch (e) {
    finish(false, `could not evaluate swap (${(e as Error).message}); fail-closed`, [], [quote, ...later]);
  }
}
