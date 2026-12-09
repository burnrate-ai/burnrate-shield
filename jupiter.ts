// jupiter.ts — minimal Jupiter quote client (Solana swap aggregator). No key needed for lite-api.
import { MINTS, type MarketData } from "./price-guard.js";

const KNOWN_DECIMALS: Record<string, number> = { [MINTS.SOL]: 9, [MINTS.USDC]: 6, [MINTS.USDT]: 6 };

async function decimalsOf(mint: string, md: MarketData): Promise<number> {
  if (KNOWN_DECIMALS[mint] != null) return KNOWN_DECIMALS[mint];
  const s = await md.tokenSafety(mint);
  if (s?.decimals == null) throw new Error(`unknown decimals for ${mint}`);
  return (KNOWN_DECIMALS[mint] = Number(s.decimals));
}

export async function jupiterQuote(inputMint: string, outputMint: string, amountUi: number, md: MarketData,
  base = process.env.JUPITER_API ?? "https://lite-api.jup.ag/swap/v1") {
  const [inDec, outDec] = await Promise.all([decimalsOf(inputMint, md), decimalsOf(outputMint, md)]);
  const raw = BigInt(Math.round(amountUi * 10 ** inDec));
  const r = await fetch(`${base}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${raw}&slippageBps=50`);
  if (!r.ok) throw new Error(`Jupiter quote HTTP ${r.status}`);
  const j: any = await r.json();
  if (!j.outAmount) throw new Error(`Jupiter: no route (${j.error ?? "unknown"})`);
  return {
    outAmount: Number(j.outAmount) / 10 ** outDec,
    inDecimals: inDec, outDecimals: outDec,
    route: (j.routePlan ?? []).map((h: any) => h.swapInfo?.label).filter(Boolean).join(" → ") || "unknown",
    raw: j,
  };
}
