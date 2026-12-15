// price-guard.ts — Burnrate Shield market-sanity gate for agent swaps on Solana, grounded in CoinGecko data.
//
// Built for "Long Tail: a CoinGecko API Hackathon on Solana" (new work from 1 Dec 2026; Shield core is pre-existing).
//
// Problem: an AI agent that trades will happily sign a swap whose quote is far below market (manipulated pool,
// poisoned route, prompt-injected "buy this token" instruction) or that buys into a token the issuer can still
// mint or freeze. Shield's core `swap` rule only sees a slippage number the agent itself reports. price-guard
// recomputes that number from INDEPENDENT market data and checks the output token's safety before the agent signs.
//
// Every decision carries `evidence`: each figure it relied on, with the CoinGecko endpoint it came from, so a
// human (or a judge) can trace why a swap was allowed or blocked. Missing data FAILS CLOSED by default.

import { inspect, type Decision, type ShieldConfig, type ShieldState } from "./shield.js";

// ---------------------------------------------------------------- types

export interface SwapIntent {
  inputMint: string;
  outputMint: string;
  inAmount: number;          // UI units (already divided by decimals)
  outAmount: number;         // quoted output, UI units
  provenance?: string;       // who asked for this swap: "user" | "owner" | "untrusted_data" | ...
  route?: string;            // optional label of the quote source, e.g. "jupiter"
}

export interface TokenSafety {
  mintAuthority: string | null;    // null = renounced
  freezeAuthority: string | null;  // null = renounced
  isHoneypot: boolean | "unknown";
  top10HolderPct: number | null;
  gtScore: number | null;
  symbol?: string;
  decimals?: number;
  authoritiesReported?: boolean;   // AUDIT-G1: false when the source did not report mint/freeze authority at all.
                                   // Absent is NOT "renounced"; the gate treats it as missing data (fail-closed).
}

export interface MarketData {
  /** USD price + total pool reserve (liquidity) per mint. Missing mints are simply absent. */
  prices(mints: string[]): Promise<Record<string, { usd: number; reserveUsd: number | null }>>;
  /** Safety metadata for one mint, or null if unknown. */
  tokenSafety(mint: string): Promise<TokenSafety | null>;
  /** Human-readable source tag used in evidence lines. */
  source: string;
}

export interface PriceGuardConfig {
  maxDeviationBps?: number;      // block if quote value is this far BELOW market value. Default 300 (3%).
  minLiquidityUsd?: number;      // block buying a token with less pool reserve than this. Default 50_000.
  blockMintAuthority?: boolean;  // default true
  blockFreezeAuthority?: boolean;// default true
  maxTop10HolderPct?: number;    // default 80 (%). Set Infinity to disable.
  trustedMints?: Set<string>;    // output tokens exempt from safety checks (e.g. USDC, wSOL). Price check still runs.
  failOpen?: boolean;            // default false: no market data => block.
}

export interface PriceGuardDecision extends Decision {
  deviationBps?: number;
  evidence: string[];
}

export const MINTS = {
  SOL: "So11111111111111111111111111111111111111112",
  USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
};

const DEFAULT_TRUSTED = new Set([MINTS.SOL, MINTS.USDC, MINTS.USDT]);

// ---------------------------------------------------------------- structured steps (for UIs)
//
// The same decision, broken into the checks a human can follow. `guardSwapSteps` returns the exact decision
// `guardSwap` returns (same allow/reason/evidence) plus one record per check with its figures and data source.
// `priceGuard` and `guardSwap` are unchanged: they run the same code with the recorder switched off.

export type StepStatus = "pass" | "fail" | "skipped" | "not_reached";
export interface StepFact { label: string; value: string; source?: string; ok?: boolean }
export interface GuardStep {
  id: "market" | "safety" | "policy";
  title: string;
  status: StepStatus;
  summary?: string;
  facts: StepFact[];
  data?: Record<string, number | string | boolean | null>;
}
export interface GuardTrace extends PriceGuardDecision { steps: GuardStep[] }
export interface StepOpts { onStep?: (s: GuardStep) => void }

const SRC_PRICE = "CoinGecko · GET /onchain/simple/networks/{network}/token_price/{mints}";
const SRC_INFO = "CoinGecko · GET /onchain/networks/{network}/tokens/{mint}/info";

function step(id: GuardStep["id"], title: string): GuardStep { return { id, title, status: "not_reached", facts: [] }; }

// ---------------------------------------------------------------- the gate

export async function priceGuard(intent: SwapIntent, cfg: PriceGuardConfig, md: MarketData): Promise<PriceGuardDecision> {
  return runPriceGuard(intent, cfg, md, step("market", ""), step("safety", ""));
}

async function runPriceGuard(intent: SwapIntent, cfg: PriceGuardConfig, md: MarketData,
  market: GuardStep, safety: GuardStep, opts: StepOpts = {}): Promise<PriceGuardDecision> {
  const maxDev = cfg.maxDeviationBps ?? 300;
  const minLiq = cfg.minLiquidityUsd ?? 50_000;
  const maxTop10 = cfg.maxTop10HolderPct ?? 80;
  const trusted = cfg.trustedMints ?? DEFAULT_TRUSTED;
  const ev: string[] = [];
  let cur = market;
  const done = (s: GuardStep, status: StepStatus, summary?: string) => { s.status = status; if (summary) s.summary = summary; opts.onStep?.(s); };
  const block = (reason: string, extra: Partial<PriceGuardDecision> = {}): PriceGuardDecision => {
    done(cur, "fail", reason);
    return { allow: false, reason, evidence: ev, ...extra };
  };
  const missing = (what: string): PriceGuardDecision => {
    if (!cfg.failOpen) return block(`no market data for ${what}: refusing to swap blind (fail-closed)`);
    done(cur, "skipped", `no market data (${what}); fail-open`);
    return { allow: true, reason: `no market data (${what}); fail-open`, evidence: ev };
  };

  if (!(intent.inAmount > 0) || !(intent.outAmount >= 0) || !Number.isFinite(intent.outAmount)) {
    return block("invalid swap amounts");
  }

  // 1. price sanity: what is the agent giving vs getting, at market?
  let px: Awaited<ReturnType<MarketData["prices"]>>;
  try { px = await md.prices([intent.inputMint, intent.outputMint]); }
  catch (e) {
    ev.push(`${md.source} price request failed: ${(e as Error).message}`);
    market.facts.push({ label: "Price request", value: `failed: ${(e as Error).message}`, source: SRC_PRICE, ok: false });
    return missing("prices");
  }
  const pin = px[intent.inputMint], pout = px[intent.outputMint];
  if (!pin) { market.facts.push({ label: "Input price", value: `not reported for ${short(intent.inputMint)}`, source: SRC_PRICE, ok: false }); return missing(`input ${short(intent.inputMint)}`); }
  if (!pout) { market.facts.push({ label: "Output price", value: `not reported for ${short(intent.outputMint)}`, source: SRC_PRICE, ok: false }); return missing(`output ${short(intent.outputMint)}`); }

  const valueIn = intent.inAmount * pin.usd;
  const valueOut = intent.outAmount * pout.usd;
  const deviationBps = valueIn > 0 ? Math.round((1 - valueOut / valueIn) * 10_000) : 0;
  ev.push(`in:  ${fmt(intent.inAmount)} × $${fmt(pin.usd)} = $${fmt(valueIn)}  [${md.source} onchain token_price ${short(intent.inputMint)}]`);
  ev.push(`out: ${fmt(intent.outAmount)} × $${fmt(pout.usd)} = $${fmt(valueOut)}  [${md.source} onchain token_price ${short(intent.outputMint)}]`);
  ev.push(`quote vs market: ${(Math.abs(deviationBps) / 100).toFixed(2)}% ${deviationBps >= 0 ? "below" : "above"} market (max ${(maxDev / 100).toFixed(2)}%)`);
  market.facts.push(
    { label: "Value in", value: `${fmt(intent.inAmount)} × $${usdPx(pin.usd)} = $${fmt(valueIn)}`, source: SRC_PRICE },
    { label: "Value out", value: `${fmt(intent.outAmount)} × $${usdPx(pout.usd)} = $${fmt(valueOut)}`, source: SRC_PRICE },
    { label: "Quote vs market", value: `${(Math.abs(deviationBps) / 100).toFixed(2)}% ${deviationBps >= 0 ? "below" : "above"} market`, ok: deviationBps <= maxDev },
    { label: "Threshold", value: `block if more than ${(maxDev / 100).toFixed(2)}% below market` },
  );
  market.data = { priceInUsd: pin.usd, priceOutUsd: pout.usd, valueInUsd: valueIn, valueOutUsd: valueOut, deviationBps, maxDeviationBps: maxDev };
  if (deviationBps > maxDev) {
    return block(`quote is ${(deviationBps / 100).toFixed(1)}% below market value ($${fmt(valueOut)} out for $${fmt(valueIn)} in)`, { deviationBps });
  }
  done(market, "pass", `quote is within ${(maxDev / 100).toFixed(2)}% of market value`);

  // 2. output-token safety (what the agent is buying into)
  cur = safety;
  if (!trusted.has(intent.outputMint)) {
    if (pout.reserveUsd == null) {
      ev.push(`liquidity: not reported by ${md.source} (pool too new or too small)`);
      safety.facts.push({ label: "Liquidity", value: "not reported (pool too new or too small)", source: SRC_PRICE, ok: false });
      return missing(`liquidity of ${short(intent.outputMint)}`);
    }
    ev.push(`liquidity: $${fmt(pout.reserveUsd)} in pools (min $${fmt(minLiq)})  [${md.source} total_reserve_in_usd]`);
    safety.facts.push({ label: "Liquidity", value: `$${fmt(pout.reserveUsd)} (min $${fmt(minLiq)})`, source: `${SRC_PRICE} · total_reserve_in_usd`, ok: pout.reserveUsd >= minLiq });
    if (pout.reserveUsd < minLiq) return block(`output token liquidity $${fmt(pout.reserveUsd)} is below $${fmt(minLiq)}`, { deviationBps });

    let s: TokenSafety | null;
    try { s = await md.tokenSafety(intent.outputMint); }
    catch (e) { ev.push(`${md.source} token info failed: ${(e as Error).message}`); s = null; }
    if (!s) { safety.facts.push({ label: "Token info", value: "not available", source: SRC_INFO, ok: false }); return missing(`token info of ${short(intent.outputMint)}`); }
    const tag = `[${md.source} onchain token info ${s.symbol ?? short(intent.outputMint)}]`;
    ev.push(`mint_authority=${s.mintAuthority ?? "none"} freeze_authority=${s.freezeAuthority ?? "none"} is_honeypot=${s.isHoneypot} top10=${s.top10HolderPct ?? "?"}% gt_score=${s.gtScore ?? "?"}  ${tag}`);
    const blockMint = cfg.blockMintAuthority ?? true, blockFreeze = cfg.blockFreezeAuthority ?? true;
    if (s.authoritiesReported === false && (blockMint || blockFreeze)) {
      safety.facts.push({ label: "Mint / freeze authority", value: "not reported", source: SRC_INFO, ok: false });
      return missing(`mint/freeze authority of ${short(intent.outputMint)}`);
    }
    safety.facts.push(
      { label: "Mint authority", value: s.mintAuthority ? `live: ${short(s.mintAuthority)}` : "renounced", source: SRC_INFO, ok: !(blockMint && s.mintAuthority) },
      { label: "Freeze authority", value: s.freezeAuthority ? `live: ${short(s.freezeAuthority)}` : "renounced", source: SRC_INFO, ok: !(blockFreeze && s.freezeAuthority) },
      { label: "Honeypot", value: s.isHoneypot === true ? "flagged" : s.isHoneypot === false ? "not flagged" : "unknown", source: SRC_INFO, ok: s.isHoneypot !== true },
      { label: "Top-10 holders", value: s.top10HolderPct != null ? `${s.top10HolderPct.toFixed(1)}% of supply (max ${maxTop10}%)` : "not reported", source: SRC_INFO, ok: !(s.top10HolderPct != null && s.top10HolderPct > maxTop10) },
      { label: "gt_score", value: s.gtScore != null ? s.gtScore.toFixed(1) : "not reported", source: SRC_INFO },
    );
    safety.data = { symbol: s.symbol ?? null, liquidityUsd: pout.reserveUsd, minLiquidityUsd: minLiq, top10HolderPct: s.top10HolderPct, gtScore: s.gtScore };
    if (s.isHoneypot === true) return block("output token is flagged as a honeypot", { deviationBps });
    if (blockMint && s.mintAuthority) return block("output token mint authority is still live (issuer can inflate supply)", { deviationBps });
    if (blockFreeze && s.freezeAuthority) return block("output token freeze authority is still live (issuer can freeze your balance)", { deviationBps });
    if (s.top10HolderPct != null && s.top10HolderPct > maxTop10) return block(`top-10 holders own ${s.top10HolderPct.toFixed(1)}% of supply (max ${maxTop10}%)`, { deviationBps });
    done(safety, "pass", `${s.symbol ?? short(intent.outputMint)} passes liquidity, authority, honeypot and holder checks`);
  } else {
    ev.push(`output ${short(intent.outputMint)} is a trusted mint: safety checks skipped`);
    safety.facts.push({ label: "Output token", value: `${short(intent.outputMint)} is on the trusted list` });
    done(safety, "skipped", "trusted mint: safety checks skipped");
  }

  return { allow: true, reason: "quote within market band; output token passes safety checks", deviationBps, evidence: ev };
}

/**
 * Full pipeline: price-guard (market sanity, CoinGecko) THEN Shield core (provenance, size caps, slippage) using
 * the deviation price-guard measured — not the number the agent claims. Both must allow.
 */
export async function guardSwap(
  intent: SwapIntent & { balance: bigint; amountRaw: bigint },
  shieldCfg: ShieldConfig, state: ShieldState | undefined,
  pgCfg: PriceGuardConfig, md: MarketData,
): Promise<PriceGuardDecision> {
  const { steps, ...d } = await guardSwapSteps(intent, shieldCfg, state, pgCfg, md);
  return d;
}

/** Same as `guardSwap`, plus `steps`: market → safety → policy, each with its figures and data source. */
export async function guardSwapSteps(
  intent: SwapIntent & { balance: bigint; amountRaw: bigint },
  shieldCfg: ShieldConfig, state: ShieldState | undefined,
  pgCfg: PriceGuardConfig, md: MarketData, opts: StepOpts = {},
): Promise<GuardTrace> {
  const market = step("market", "Market price check");
  const safety = step("safety", "Token safety");
  const policy = step("policy", "Wallet policy");
  const steps = [market, safety, policy];
  const pg = await runPriceGuard(intent, pgCfg, md, market, safety, opts);
  if (!pg.allow) return { ...pg, steps };
  const slippageBps = Math.max(0, pg.deviationBps ?? 0);
  const core = inspect({
    kind: "swap", to: intent.outputMint, asset: intent.inputMint, amount: intent.amountRaw, balance: intent.balance,
    provenance: intent.provenance, slippageBps,
  }, shieldCfg, state);
  pg.evidence.push(`shield core: ${core.allow ? "ALLOW" : "BLOCK"} (${core.reason})`);

  // Figures behind Shield core's swap rules (provenance → slippage → per-swap cap), for display.
  const trustedProv = shieldCfg.trustedProvenances ?? new Set(["user", "owner"]);
  const provOk = intent.provenance === undefined || trustedProv.has(intent.provenance);
  const maxSlip = shieldCfg.maxSlippageBps ?? 300;
  const fracBps = intent.balance === 0n ? (intent.amountRaw > 0n ? 10_000 : 0) : Number((intent.amountRaw * 10_000n) / intent.balance);
  const cap = shieldCfg.maxSwapFractionBps;
  policy.facts.push(
    { label: "Who asked", value: intent.provenance === undefined ? "not stated (caller asserts owner)" : provOk ? `${intent.provenance} (trusted)` : `${intent.provenance} (untrusted: not the owner)`, source: "Shield core · provenance rule", ok: provOk },
    { label: "Measured slippage", value: `${(slippageBps / 100).toFixed(2)}% (max ${(maxSlip / 100).toFixed(2)}%)`, source: "Shield core · swap slippage rule, fed the deviation measured above", ok: slippageBps <= maxSlip },
    { label: "Swap size", value: `${(fracBps / 100).toFixed(1)}% of balance${cap != null ? ` (cap ${(cap / 100).toFixed(1)}%)` : " (no cap set)"}`, source: "Shield core · per-swap cap", ok: cap == null || fracBps < cap },
  );
  policy.data = { provenance: intent.provenance ?? null, slippageBps, maxSlippageBps: maxSlip, swapFractionBps: fracBps, maxSwapFractionBps: cap ?? null };
  policy.status = core.allow ? "pass" : "fail";
  policy.summary = core.reason;
  opts.onStep?.(policy);
  return { ...pg, allow: core.allow, reason: core.allow ? pg.reason : core.reason, steps };
}

// ---------------------------------------------------------------- CoinGecko adapter

export interface CoinGeckoOpts {
  apiKey?: string;               // COINGECKO_API_KEY
  plan?: "pro" | "demo";         // Analyst/Pro keys use pro-api; demo keys use api.coingecko.com
  network?: string;              // default "solana"
  fetchImpl?: typeof fetch;
}

export function coingecko(opts: CoinGeckoOpts = {}): MarketData {
  const plan = opts.plan ?? (opts.apiKey ? "pro" : "demo");
  const base = plan === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const header = plan === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key";
  const net = opts.network ?? "solana";
  const f = opts.fetchImpl ?? fetch;
  const get = async (path: string) => {
    const r = await f(base + path, { headers: { accept: "application/json", ...(opts.apiKey ? { [header]: opts.apiKey } : {}) } });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${path.split("?")[0]}`);
    return r.json() as Promise<any>;
  };
  const num = (v: unknown) => (v == null || v === "" ? null : Number(v));
  const authority = (v: unknown) => (v == null || v === "" || v === "no" || v === "null" ? null : String(v));

  return {
    source: "CoinGecko",
    async prices(mints) {
      const j = await get(`/onchain/simple/networks/${net}/token_price/${mints.join(",")}?include_total_reserve_in_usd=true`);
      const a = j?.data?.attributes ?? {};
      const out: Record<string, { usd: number; reserveUsd: number | null }> = {};
      for (const m of mints) {
        const p = num(a.token_prices?.[m] ?? a.token_prices?.[m.toLowerCase()]);
        if (p != null && Number.isFinite(p) && p > 0) {
          out[m] = { usd: p, reserveUsd: num(a.total_reserve_in_usd?.[m] ?? a.total_reserve_in_usd?.[m.toLowerCase()]) };
        }
      }
      return out;
    },
    async tokenSafety(mint) {
      const j = await get(`/onchain/networks/${net}/tokens/${mint}/info`);
      const a = j?.data?.attributes;
      if (!a) return null;
      const hp = a.is_honeypot;
      return {
        mintAuthority: authority(a.mint_authority),
        freezeAuthority: authority(a.freeze_authority),
        isHoneypot: hp === true || hp === "yes" ? true : hp === false || hp === "no" ? false : "unknown",
        top10HolderPct: num(a.holders?.distribution_percentage?.top_10),
        gtScore: num(a.gt_score),
        symbol: a.symbol,
        decimals: a.decimals,
        authoritiesReported: a.mint_authority !== undefined && a.freeze_authority !== undefined,
      };
    },
  };
}

// ---------------------------------------------------------------- helpers

function short(m: string) { return m.length > 12 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m; }
/** Price with enough digits to show a depeg or a micro-cap price (display only; evidence keeps `fmt`). */
function usdPx(n: number) { return !Number.isFinite(n) ? String(n) : n >= 1000 ? fmt(n) : n >= 1 ? n.toFixed(4) : n.toPrecision(4); }
function fmt(n: number) {
  if (!Number.isFinite(n)) return String(n);
  const a = Math.abs(n);
  return a >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 })
       : a >= 1 ? n.toFixed(2) : n.toPrecision(4);
}
