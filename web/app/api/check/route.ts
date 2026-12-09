// POST /api/check — runs one Swap Inspector pass. Server-side only: the CoinGecko key never reaches the browser.
// Default response is one JSON object; send `Accept: application/x-ndjson` (the UI does) to receive each
// pipeline step as it resolves.
import { InputError, runCheck, validate } from "@/lib/server/pipeline";
import { clientIp, rateLimited } from "@/lib/server/ratelimit";
import type { CheckEvent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export async function POST(req: Request) {
  if (rateLimited(clientIp(req))) return json({ error: "Too many checks from this address. Wait a minute and try again." }, 429);
  let input: ReturnType<typeof validate>;
  try { input = validate(await req.json()); }
  catch (e) { return json({ error: e instanceof InputError ? e.message : "body must be JSON" }, 400); }

  const wantsStream = (req.headers.get("accept") ?? "").includes("application/x-ndjson");
  if (!wantsStream) {
    const events: CheckEvent[] = [];
    await runCheck(input, (e) => events.push(e));
    const meta = events.find((e) => e.type === "meta");
    const verdict = events.find((e) => e.type === "verdict");
    return json({ ...(meta && { input: meta.input, output: meta.output, config: meta.config }), ...verdict });
  }

  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const emit = (e: CheckEvent) => controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
      try { await runCheck(input, emit); }
      catch (e) { emit({ type: "error", message: (e as Error).message }); }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
