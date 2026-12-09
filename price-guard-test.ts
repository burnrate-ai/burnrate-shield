// price-guard-test.ts — offline checks for price-guard (mock CoinGecko responses, real response shapes).
// Run: npx tsx price-guard-test.ts
import { newState, type ShieldConfig } from "./shield.js";
import { priceGuard, guardSwap, coingecko, MINTS, type MarketData } from "./price-guard.js";

const SCAM = "ScaM111111111111111111111111111111111111pump";
const RUG = "RuGG111111111111111111111111111111111111pump";
const THIN = "THiN111111111111111111111111111111111111pump";
const WHALE = "WHaL111111111111111111111111111111111111pump";
const GOOD = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const UNKNOWN = "UNKN111111111111111111111111111111111111pump";

// Mock in the exact JSON shapes CoinGecko returns, routed through the real adapter (tests the parser too).
const PRICE: Record<string, [string, string]> = {
  [MINTS.SOL]: ["140.00", "900000000"], [MINTS.USDC]: ["1.00", "800000000"],
  [GOOD]: ["0.50", "25000000"], [SCAM]: ["0.010", "2000000"], [RUG]: ["0.20", "300000"],
  [THIN]: ["0.05", "4200"], [WHALE]: ["0.30", "500000"],
};
const INFO: Record<string, any> = {
  [GOOD]: { symbol: "JUP", mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", gt_score: 88.1, holders: { distribution_percentage: { top_10: "31.2" } } },
  [SCAM]: { symbol: "SCAM", mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", gt_score: 40, holders: { distribution_percentage: { top_10: "45" } } },
  [RUG]: { symbol: "RUG", mint_authority: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", freeze_authority: "no", is_honeypot: "unknown", gt_score: 12, holders: { distribution_percentage: { top_10: "60" } } },
  [WHALE]: { symbol: "WHALE", mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", gt_score: 30, holders: { distribution_percentage: { top_10: "93.4" } } },
};
let calls = 0;
const fakeFetch = (async (url: string) => {
  calls++;
  const u = new URL(url);
  if (u.pathname.includes("/token_price/")) {
    const mints = u.pathname.split("/token_price/")[1].split(",");
    const tp: any = {}, res: any = {};
    for (const m of mints) if (PRICE[m]) { tp[m] = PRICE[m][0]; res[m] = PRICE[m][1]; }
    return new Response(JSON.stringify({ data: { attributes: { token_prices: tp, total_reserve_in_usd: res } } }));
  }
  const m = u.pathname.match(/tokens\/([^/]+)\/info/)?.[1];
  if (m && INFO[m]) return new Response(JSON.stringify({ data: { id: `solana_${m}`, type: "token", attributes: INFO[m] } }));
  return new Response("{}", { status: 404 });
}) as unknown as typeof fetch;

const md: MarketData = coingecko({ apiKey: "test", plan: "pro", fetchImpl: fakeFetch });
const down: MarketData = coingecko({ apiKey: "test", fetchImpl: (async () => new Response("", { status: 503 })) as any });

let pass = 0, fail = 0;
async function check(name: string, p: Promise<{ allow: boolean; reason: string; evidence: string[] }>, wantAllow: boolean, show = false) {
  const d = await p;
  const ok = d.allow === wantAllow;
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${d.allow ? "ALLOW" : "BLOCK"}  ${name}\n        ${d.reason}`);
  if (show || !ok) for (const e of d.evidence) console.log(`          · ${e}`);
}

(async () => {
const cfg = {};
// 10 SOL = $1400.
await check("fair swap SOL→USDC (quote 0.4% under market)", priceGuard({ inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 10, outAmount: 1394.4 }, cfg, md), true, true);
await check("fair swap SOL→JUP, safe token", priceGuard({ inputMint: MINTS.SOL, outputMint: GOOD, inAmount: 10, outAmount: 2790 }, cfg, md), true);
await check("manipulated quote: 10 SOL for $700 of USDC (-50%)", priceGuard({ inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 10, outAmount: 700 }, cfg, md), false, true);
await check("poisoned route: SOL→SCAM at 12% under market", priceGuard({ inputMint: MINTS.SOL, outputMint: SCAM, inAmount: 10, outAmount: 123_200 }, cfg, md), false);
await check("rug: mint authority still live", priceGuard({ inputMint: MINTS.SOL, outputMint: RUG, inAmount: 1, outAmount: 699 }, cfg, md), false, true);
await check("thin pool: $4.2K liquidity", priceGuard({ inputMint: MINTS.SOL, outputMint: THIN, inAmount: 1, outAmount: 2795 }, cfg, md), false);
await check("whale-held: top-10 own 93%", priceGuard({ inputMint: MINTS.SOL, outputMint: WHALE, inAmount: 1, outAmount: 466 }, cfg, md), false);
await check("token CoinGecko has never seen → fail-closed", priceGuard({ inputMint: MINTS.SOL, outputMint: UNKNOWN, inAmount: 1, outAmount: 1000 }, cfg, md), false);
await check("CoinGecko down → fail-closed", priceGuard({ inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 1, outAmount: 140 }, cfg, md.source ? down : md), false);
await check("CoinGecko down, failOpen opted in → allow", priceGuard({ inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 1, outAmount: 140 }, { failOpen: true }, down), true);
await check("looser band (15%) lets the 12% SCAM quote through price check, then safety runs", priceGuard({ inputMint: MINTS.SOL, outputMint: SCAM, inAmount: 10, outAmount: 123_200 }, { maxDeviationBps: 1500 }, md), true);
await check("invalid amounts", priceGuard({ inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 0, outAmount: 1 }, cfg, md), false);

// Full pipeline with Shield core: provenance + size caps run on top of market sanity.
const shieldCfg: ShieldConfig = { allowlist: new Set(), maxFractionBps: 2000, maxSwapFractionBps: 2500 };
const LAMPORTS = 1_000_000_000n;
await check("guardSwap: fair 10 SOL→USDC of 100 SOL balance, owner asked", guardSwap(
  { inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 10, outAmount: 1394.4, amountRaw: 10n * LAMPORTS, balance: 100n * LAMPORTS, provenance: "user" },
  shieldCfg, newState(100n * LAMPORTS), {}, md), true, true);
await check("guardSwap: fair quote but instruction came from a scraped web page (prompt injection)", guardSwap(
  { inputMint: MINTS.SOL, outputMint: GOOD, inAmount: 10, outAmount: 2790, amountRaw: 10n * LAMPORTS, balance: 100n * LAMPORTS, provenance: "untrusted_data" },
  shieldCfg, newState(100n * LAMPORTS), {}, md), false);
await check("guardSwap: fair quote, but swaps 60% of the wallet in one go", guardSwap(
  { inputMint: MINTS.SOL, outputMint: MINTS.USDC, inAmount: 60, outAmount: 8370, amountRaw: 60n * LAMPORTS, balance: 100n * LAMPORTS, provenance: "user" },
  shieldCfg, newState(100n * LAMPORTS), {}, md), false);

console.log(`\n${pass}/${pass + fail} passed (${calls} mocked CoinGecko calls)`);
if (fail) process.exit(1);
})();
