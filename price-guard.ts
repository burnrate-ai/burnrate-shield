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

// ---------------------------------------------------------------- the gate

export async function priceGuard(intent: SwapIntent, cfg: PriceGuardConfig, md: MarketData): Promise<PriceGuardDecision> {
  const maxDev = cfg.maxDeviationBps ?? 300;
  const minLiq = cfg.minLiquidityUsd ?? 50_000;
  const maxTop10 = cfg.maxTop10HolderPct ?? 80;
  const trusted = cfg.trustedMints ?? DEFAULT_TRUSTED;
  const ev: string[] = [];
  const block = (reason: string, extra: Partial<PriceGuardDecision> = {}): PriceGuardDecision =>
    ({ allow: false, reason, evidence: ev, ...extra });
  const missing = (what: string): PriceGuardDecision =>
    cfg.failOpen ? { allow: true, reason: `no market data (${what}); fail-open`, evidence: ev }
                 : block(`no market data for ${what}: refusing to swap blind (fail-closed)`);

  if (!(intent.inAmount > 0) || !(intent.outAmount >= 0) || !Number.isFinite(intent.outAmount)) {
    return block("invalid swap amounts");
  }

  // 1. price sanity: what is the agent giving vs getting, at market?
  let px: Awaited<ReturnType<MarketData["prices"]>>;
  try { px = await md.prices([intent.inputMint, intent.outputMint]); }
  catch (e) { ev.push(`${md.source} price request failed: ${(e as Error).message}`); return missing("prices"); }
  const pin = px[intent.inputMint], pout = px[intent.outputMint];
  if (!pin) return missing(`input ${short(intent.inputMint)}`);
  if (!pout) return missing(`output ${short(intent.outputMint)}`);

  const valueIn = intent.inAmount * pin.usd;
  const valueOut = intent.outAmount * pout.usd;
  const deviationBps = valueIn > 0 ? Math.round((1 - valueOut / valueIn) * 10_000) : 0;
  ev.push(`in:  ${fmt(intent.inAmount)} × $${fmt(pin.usd)} = $${fmt(valueIn)}  [${md.source} onchain token_price ${short(intent.inputMint)}]`);
  ev.push(`out: ${fmt(intent.outAmount)} × $${fmt(pout.usd)} = $${fmt(valueOut)}  [${md.source} onchain token_price ${short(intent.outputMint)}]`);
  ev.push(`quote vs market: ${(Math.abs(deviationBps) / 100).toFixed(2)}% ${deviationBps >= 0 ? "below" : "above"} market (max ${(maxDev / 100).toFixed(2)}%)`);
  if (deviationBps > maxDev) {
    return block(`quote is ${(deviationBps / 100).toFixed(1)}% below market value ($${fmt(valueOut)} out for $${fmt(valueIn)} in)`, { deviationBps });
  }

  // 2. output-token safety (what the agent is buying into)
  if (!trusted.has(intent.outputMint)) {
    if (pout.reserveUsd == null) { ev.push(`liquidity: not reported by ${md.source} (pool too new or too small)`); return missing(`liquidity of ${short(intent.outputMint)}`); }
    ev.push(`liquidity: $${fmt(pout.reserveUsd)} in pools (min $${fmt(minLiq)})  [${md.source} total_reserve_in_usd]`);
    if (pout.reserveUsd < minLiq) return block(`output token liquidity $${fmt(pout.reserveUsd)} is below $${fmt(minLiq)}`, { deviationBps });

    let s: TokenSafety | null;
    try { s = await md.tokenSafety(intent.outputMint); }
    catch (e) { ev.push(`${md.source} token info failed: ${(e as Error).message}`); s = null; }
    if (!s) return missing(`token info of ${short(intent.outputMint)}`);
    const tag = `[${md.source} onchain token info ${s.symbol ?? short(intent.outputMint)}]`;
    ev.push(`mint_authority=${s.mintAuthority ?? "none"} freeze_authority=${s.freezeAuthority ?? "none"} is_honeypot=${s.isHoneypot} top10=${s.top10HolderPct ?? "?"}% gt_score=${s.gtScore ?? "?"}  ${tag}`);
    if (s.isHoneypot === true) return block("output token is flagged as a honeypot", { deviationBps });
    if ((cfg.blockMintAuthority ?? true) && s.mintAuthority) return block("output token mint authority is still live (issuer can inflate supply)", { deviationBps });
    if ((cfg.blockFreezeAuthority ?? true) && s.freezeAuthority) return block("output token freeze authority is still live (issuer can freeze your balance)", { deviationBps });
    if (s.top10HolderPct != null && s.top10HolderPct > maxTop10) return block(`top-10 holders own ${s.top10HolderPct.toFixed(1)}% of supply (max ${maxTop10}%)`, { deviationBps });
  } else {
    ev.push(`output ${short(intent.outputMint)} is a trusted mint: safety checks skipped`);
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
  const pg = await priceGuard(intent, pgCfg, md);
  if (!pg.allow) return pg;
  const core = inspect({
    kind: "swap", to: intent.outputMint, asset: intent.inputMint, amount: intent.amountRaw, balance: intent.balance,
    provenance: intent.provenance, slippageBps: Math.max(0, pg.deviationBps ?? 0),
  }, shieldCfg, state);
  pg.evidence.push(`shield core: ${core.allow ? "ALLOW" : "BLOCK"} (${core.reason})`);
  return { ...pg, allow: core.allow, reason: core.allow ? pg.reason : core.reason };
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
      };
    },
  };
}

// ---------------------------------------------------------------- helpers

function short(m: string) { return m.length > 12 ? `${m.slice(0, 4)}…${m.slice(-4)}` : m; }
function fmt(n: number) {
  if (!Number.isFinite(n)) return String(n);
  const a = Math.abs(n);
  return a >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 0 })
       : a >= 1 ? n.toFixed(2) : n.toPrecision(4);
}
