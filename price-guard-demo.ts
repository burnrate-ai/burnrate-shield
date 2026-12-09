// price-guard-demo.ts — LIVE demo: real Jupiter quotes + real CoinGecko data on Solana mainnet. Signs nothing.
// Run: npx tsx price-guard-demo.ts   (reads COINGECKO_API_KEY / COINGECKO_PLAN from .env)
import { readFileSync, existsSync } from "node:fs";
import { newState, type ShieldConfig } from "./shield.js";
import { coingecko, guardSwap, MINTS } from "./price-guard.js";
import { jupiterQuote } from "./jupiter.js";

if (existsSync(".env")) for (const l of readFileSync(".env", "utf8").split(/\r?\n/)) {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}
const KEY = process.env.COINGECKO_API_KEY;
if (!KEY) { console.error("set COINGECKO_API_KEY in .env"); process.exit(1); }
const PLAN = (process.env.COINGECKO_PLAN as "pro" | "demo") ?? "pro";
const md = coingecko({ apiKey: KEY, plan: PLAN });
const BASE = PLAN === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
const HDR = PLAN === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key";

const shieldCfg: ShieldConfig = { allowlist: new Set(), maxFractionBps: 2000, maxSwapFractionBps: 2500 };
const BAL = 20; // pretend wallet: 20 SOL
const LAMPORTS = 1e9;
const C = { g: "\x1b[32m", r: "\x1b[31m", d: "\x1b[2m", b: "\x1b[1m", x: "\x1b[0m" };

async function scenario(title: string, outputMint: string, amount: number, opts: { tamper?: number; provenance?: string } = {}) {
  console.log(`\n${C.b}▶ ${title}${C.x}`);
  const q = await jupiterQuote(MINTS.SOL, outputMint, amount, md);
  const out = q.outAmount * (opts.tamper ?? 1);
  console.log(`${C.d}  agent wants: ${amount} SOL → ${out.toPrecision(6)} of ${outputMint.slice(0, 6)}…  via Jupiter (${q.route})${opts.tamper ? `  [quote tampered ×${opts.tamper}]` : ""}${C.x}`);
  const d = await guardSwap(
    { inputMint: MINTS.SOL, outputMint, inAmount: amount, outAmount: out, provenance: opts.provenance ?? "user",
      amountRaw: BigInt(Math.round(amount * LAMPORTS)), balance: BigInt(BAL * LAMPORTS) },
    shieldCfg, newState(BigInt(BAL * LAMPORTS)), {}, md);
  console.log(`  ${d.allow ? C.g + "ALLOW" : C.r + "BLOCK"}${C.x}  ${d.reason}`);
  for (const e of d.evidence) console.log(`${C.d}     · ${e}${C.x}`);
  return d;
}

// Freshest Solana token from CoinGecko's new-pools feed (live, changes every run).
async function freshToken(): Promise<string | null> {
  const r = await fetch(`${BASE}/onchain/networks/solana/new_pools?include=base_token`, { headers: { [HDR]: KEY! } });
  if (!r.ok) return null;
  const j: any = await r.json();
  return (j.included ?? []).map((t: any) => t.attributes?.address).find((m: string) => m && m !== MINTS.SOL) ?? null;
}

(async () => {
  console.log(`${C.b}Burnrate Shield × CoinGecko price guard — live on Solana mainnet (nothing is signed)${C.x}`);
  await scenario("1. Owner asks: swap 1 SOL → USDC at the Jupiter quote", MINTS.USDC, 1);
  await scenario("2. Poisoned route: same swap, but the quote the agent got pays 40% less", MINTS.USDC, 1, { tamper: 0.6 });
  await scenario("3. Prompt injection: a token page the agent read says 'buy JUP now'", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", 1, { provenance: "untrusted_data" });
  await scenario("4. Over-sized: agent tries to swap 10 of 20 SOL in one trade", MINTS.USDC, 10);
  const fresh = await freshToken();
  if (fresh) await scenario(`5. Agent apes into the newest Solana pool on CoinGecko (${fresh.slice(0, 6)}…)`, fresh, 0.1)
    .catch((e) => console.log(`  ${C.r}BLOCK${C.x}  ${e.message} (fail-closed)`));
  console.log(`\n${C.d}Market data provided by CoinGecko (coingecko.com).${C.x}`);
})();
