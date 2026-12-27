// The signer as a separate service (0.5.3). The agent never holds a key: it sends what it wants signed, and this service judges
// it with the Shield, signs only what passes and writes a receipt for every decision. The context (balances, provenance,
// quotes) comes from the owner's side through the wrapper options, never from the request, so the agent cannot describe the
// wallet to the guard. Run it where the agent cannot read its memory or files (another machine, a container, an enclave).
//   const svc = createSignerService({ evm: { account, options }, receipts: { key: ed25519PrivateKey, write: line => append(line) } });
//   svc.listen(8787)            POST /sign { chain: "evm" | "solana", method: "signTransaction" | "sendTransaction", payload }
// Receipts are JSON lines, each signed (Ed25519) and chained to the one before by its hash: one taken out, changed or
// reordered breaks the chain. verifyReceipts(lines, publicKey) checks them.
import { createHash, createPublicKey, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { LocalAccount } from "viem";
import { guardAccount, type GuardOptions } from "./guard-viem.js";
import { guardSolana, type SolanaGuardOptions } from "./guard-solana.js";
import { privateEvmSender, privateSolanaSender, type PrivateRelay } from "./private-send.js";
import { ShieldRefusal } from "./refusal.js";

export interface SignerServiceOptions {
  evm?: { account: LocalAccount; options: GuardOptions; relay?: PrivateRelay };
  solana?: { address: string; options: SolanaGuardOptions; relay?: PrivateRelay };
  receipts: { key: KeyObject; write: (line: string) => void | Promise<void> };
  maxBody?: number;                        // bytes, default 256 KiB
}
export interface SignRequest { chain: "evm" | "solana"; method: "signTransaction" | "sendTransaction" | "signTypedData"; payload: unknown }
export interface SignResult { ok: boolean; result?: string; reason?: string; receipt: Receipt }
export interface Receipt { seq: number; at: string; chain: string; method: string; request: string; allow: boolean; reason: string; prev: string; sig: string }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const canon = (x: unknown): string => JSON.stringify(x, (_, v) => typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v);
const body = (r: Omit<Receipt, "sig">) => canon([r.seq, r.at, r.chain, r.method, r.request, r.allow, r.reason, r.prev]);
const GENESIS = "0".repeat(64);

// EVM transactions arrive as JSON: amounts as decimal or 0x strings.
const BIG = ["value", "gas", "gasPrice", "maxFeePerGas", "maxPriorityFeePerGas"], NUM = ["nonce", "chainId"];
function evmTx(p: any): any {
  if (!p || typeof p !== "object" || Array.isArray(p)) throw new ShieldRefusal({ allow: false, reason: "the request is not a transaction" });
  const t: any = { ...p };
  for (const k of BIG) if (t[k] != null) t[k] = BigInt(t[k]);
  for (const k of NUM) if (t[k] != null) t[k] = Number(t[k]);
  return t;
}

export function createSignerService(o: SignerServiceOptions) {
  if (!o.receipts?.key || typeof o.receipts.write !== "function") throw new TypeError("a receipt key and a writer are required");
  const evm = o.evm && { sign: guardAccount(o.evm.account, o.evm.options), send: o.evm.relay && privateEvmSender(o.evm.account, { ...o.evm.options, state: o.evm.options.state, relay: o.evm.relay }) };
  const sol = o.solana && { sign: guardSolana(o.solana.address, o.solana.options), send: o.solana.relay && privateSolanaSender(o.solana.address, { ...o.solana.options, relay: o.solana.relay }) };
  let seq = 0, prev = GENESIS, queue = Promise.resolve();
  const receipt = async (chain: string, method: string, request: string, allow: boolean, reason: string): Promise<Receipt> => {
    const r = { seq: ++seq, at: new Date().toISOString(), chain, method, request, allow, reason, prev };
    const full: Receipt = { ...r, sig: edSign(null, Buffer.from(body(r)), o.receipts.key).toString("base64") };
    prev = sha(canon(full));
    await o.receipts.write(canon(full));
    return full;
  };
  // One request at a time: the session state and the receipt chain are updated in order.
  async function handle(req: SignRequest): Promise<SignResult> {
    const run = queue.then(async (): Promise<SignResult> => {
      const chain = String(req?.chain), method = String(req?.method), request = sha(canon(req?.payload ?? null));
      try {
        let result: string;
        if (chain === "evm" && evm) {
          if (method === "signTransaction") result = await evm.sign.signTransaction!(evmTx(req.payload));
          else if (method === "sendTransaction" && evm.send) result = await evm.send.sendTransaction(evmTx(req.payload));
          else if (method === "signTypedData") result = await evm.sign.signTypedData!(req.payload as any);
          else throw new ShieldRefusal({ allow: false, reason: `method ${method} is not offered for evm` });
        } else if (chain === "solana" && sol) {
          if (typeof req.payload !== "string") throw new ShieldRefusal({ allow: false, reason: "a Solana transaction is sent as base64" });
          if (method === "signTransaction") result = Buffer.from(await sol.sign.signTransaction(req.payload)).toString("base64");
          else if (method === "sendTransaction" && sol.send) result = await sol.send.sendTransaction(req.payload);
          else throw new ShieldRefusal({ allow: false, reason: `method ${method} is not offered for solana` });
        } else throw new ShieldRefusal({ allow: false, reason: `chain ${chain} is not served` });
        return { ok: true, result, receipt: await receipt(chain, method, request, true, "within policy") };
      } catch (e) {
        const reason = e instanceof ShieldRefusal ? e.decision.reason : `error: ${(e as Error).message}`;
        return { ok: false, reason, receipt: await receipt(chain, method, request, false, reason) };
      }
    });
    queue = run.then(() => undefined, () => undefined);
    return run;
  }
  function listen(port: number, host = "127.0.0.1"): Server {
    const max = o.maxBody ?? 256 * 1024;
    const server = createServer((rq, rs) => {
      if (rq.method !== "POST" || rq.url !== "/sign") { rs.statusCode = 404; rs.end(); return; }
      let n = 0; const chunks: Buffer[] = [];
      rq.on("data", c => { n += c.length; if (n > max) { rs.statusCode = 413; rs.end(); rq.destroy(); } else chunks.push(c); });
      rq.on("end", async () => {
        if (rs.writableEnded) return;
        let req: SignRequest; try { req = JSON.parse(Buffer.concat(chunks).toString()); } catch { rs.statusCode = 400; rs.end(); return; }
        const out = await handle(req);
        rs.setHeader("content-type", "application/json"); rs.statusCode = out.ok ? 200 : 403; rs.end(canon(out));
      });
    });
    return server.listen(port, host);
  }
  return Object.freeze({ handle, listen, publicKey: createPublicKey(o.receipts.key) });
}

// Checks a list of receipt lines: every signature, the sequence and the hash chain. Returns the first problem, or null.
export function verifyReceipts(lines: string[], publicKey: KeyObject): string | null {
  let prev = GENESIS;
  for (const [i, line] of lines.entries()) {
    let r: Receipt; try { r = JSON.parse(line); } catch { return `line ${i + 1} is not JSON`; }
    if (r.seq !== i + 1) return `line ${i + 1} has sequence ${r.seq}`;
    if (r.prev !== prev) return `line ${i + 1} does not follow the line before it`;
    const { sig, ...rest } = r;
    if (typeof sig !== "string" || !edVerify(null, Buffer.from(body(rest)), publicKey, Buffer.from(sig, "base64"))) return `line ${i + 1} has a bad signature`;
    prev = sha(canon(r));
  }
  return null;
}
