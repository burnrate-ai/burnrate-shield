// Server-only configuration. The CoinGecko key is read here and never leaves the server:
// it is not prefixed NEXT_PUBLIC_, never serialized into a response, and never logged.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

let loaded = false;

/** Local dev convenience: if the key is not in the environment, read the repo-root ../.env (same file the CLI demo uses). */
function loadParentEnv() {
  if (loaded) return;
  loaded = true;
  if (process.env.COINGECKO_API_KEY) return;
  for (const p of [path.resolve(process.cwd(), "..", ".env"), path.resolve(process.cwd(), ".env")]) {
    if (!existsSync(p)) continue;
    for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z_]+)=(.*)$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    }
  }
}

export function serverEnv() {
  loadParentEnv();
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    coingeckoKey: process.env.COINGECKO_API_KEY || undefined,
    coingeckoPlan: (process.env.COINGECKO_PLAN === "demo" ? "demo" : "pro") as "pro" | "demo",
    maxDeviationBps: num(process.env.MAX_DEVIATION_BPS, 300),
    maxSwapFractionBps: num(process.env.MAX_SWAP_FRACTION_BPS, 2500),
    rpcUrl: process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com",
  };
}
