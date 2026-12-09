// GET /api/balance?address=<base58> — reads the SOL balance of a public key over Solana JSON-RPC (getBalance).
// Read-only: used to fill the "wallet balance" field after a Phantom connect. Nothing is signed or sent.
import { serverEnv } from "@/lib/server/env";
import { clientIp, rateLimited } from "@/lib/server/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const address = new URL(req.url).searchParams.get("address") ?? "";
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return json({ error: "invalid address" }, 400);
  if (rateLimited(`bal:${clientIp(req)}`, 30)) return json({ error: "rate limited" }, 429);
  try {
    const r = await fetch(serverEnv().rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [address, { commitment: "confirmed" }] }),
    });
    const j: any = await r.json();
    const lamports = j?.result?.value;
    if (typeof lamports !== "number") return json({ error: j?.error?.message ?? `RPC HTTP ${r.status}` }, 502);
    return json({ sol: lamports / 1e9, source: "Solana JSON-RPC getBalance" });
  } catch (e) {
    return json({ error: (e as Error).message }, 502);
  }
}
