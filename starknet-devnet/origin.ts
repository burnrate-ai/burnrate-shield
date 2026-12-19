// The forking origin of the devnet test, so that CI does not depend on a public RPC. starknet-devnet forks mainnet at a pinned
// block and reads the state it needs (storage, nonces, class hashes, classes) from its origin as it goes; at a pinned block
// those answers never change. This server stands in for the origin:
//   npx tsx starknet-devnet/origin.ts record <upstream RPC> [file]   forwards every request and keeps the answers
//   npx tsx starknet-devnet/origin.ts replay [file]                  answers only from the file; anything else is an error
// File: starknet-devnet/origin-19700000.json.gz (written when the recorder gets SIGINT/SIGTERM or GET /save; GET /prune keeps only
// the answers asked for since this server started). Port 9545
// (ORIGIN_PORT). Run the devnet with --fork-network http://<host>:9545 --fork-block 19700000.
import { createServer } from "node:http";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

const [mode, a, b] = process.argv.slice(2);
const upstream = mode === "record" ? a : undefined, file = (mode === "record" ? b : a) ?? fileURLToPath(new URL("./origin-19700000.json.gz", import.meta.url));
if (mode !== "record" && mode !== "replay") { console.log("usage: origin.ts record <upstream> [file] | replay [file]"); process.exit(2); }
// a request is identified by its method and parameters (the id is not part of it)
const keyOf = (q: { method: string; params?: unknown }) => q.method + " " + JSON.stringify(q.params ?? []);
const book = new Map<string, unknown>(existsSync(file) ? Object.entries(JSON.parse(gunzipSync(readFileSync(file)).toString())) : []);
let misses = 0, hits = 0;
const used = new Set<string>();
const save = () => { writeFileSync(file, gzipSync(JSON.stringify(Object.fromEntries([...book].sort(([x], [y]) => x < y ? -1 : 1))), { level: 9 })); console.log(`origin: ${book.size} answers saved to ${file}`); };

async function answer(q: { id: unknown; method: string; params?: unknown }): Promise<unknown> {
  const k = keyOf(q);
  used.add(k);
  if (book.has(k)) { hits++; return { jsonrpc: "2.0", id: q.id, ...(book.get(k) as object) }; }
  if (!upstream) { misses++; console.log(`origin: NOT RECORDED ${k.slice(0, 200)}`); return { jsonrpc: "2.0", id: q.id, error: { code: -32603, message: `not recorded: ${q.method}` } }; }
  for (let i = 0; ; i++) {
    try {
      const r: any = await (await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: q.method, params: q.params }) })).json();
      // a rate limit or a server error is not an answer about the pinned block: retry, never record it
      if (r.error && (r.error.code === 429 || /Too Many|rate|limit|timeout/i.test(JSON.stringify(r.error)))) throw new Error(JSON.stringify(r.error));
      const kept = r.error ? { error: r.error } : { result: r.result };
      book.set(k, kept);
      return { jsonrpc: "2.0", id: q.id, ...kept };
    } catch (e) { if (i >= 8) throw e; await new Promise(res => setTimeout(res, 2000 * (i + 1))); }
  }
}

const server = createServer((req, res) => {
  if (req.method === "GET") {
    if (req.url === "/prune") for (const k of [...book.keys()]) if (!used.has(k)) book.delete(k);
    if (req.url === "/save" || req.url === "/prune") save(); res.end(JSON.stringify({ answers: book.size, hits, misses })); return; }
  const chunks: Buffer[] = [];
  req.on("data", c => chunks.push(c));
  req.on("end", async () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const out = Array.isArray(body) ? await Promise.all(body.map(answer)) : await answer(body);
      res.setHeader("content-type", "application/json"); res.end(JSON.stringify(out));
    } catch (e) { res.statusCode = 500; res.end(String(e)); }
  });
});
server.listen(Number(process.env.ORIGIN_PORT ?? 9545), "0.0.0.0", () => console.log(`origin: ${mode} on port ${process.env.ORIGIN_PORT ?? 9545}, ${book.size} answers in ${file}`));
const stop = () => { if (mode === "record") save(); else console.log(`origin: ${hits} answered, ${misses} not recorded`); process.exit(misses ? 1 : 0); };
process.on("SIGINT", stop); process.on("SIGTERM", stop);
