// Wraps an ed25519 signer so that EVERY Solana signature goes through Burnrate Shield or is refused. Works on serialized
// transactions (legacy and v0), so it needs no particular client library:
//   web3.js: VersionedTransaction.deserialize(await guarded.signTransaction(tx.serialize()))
import { newState, requireAmountChoice, type Decision, type ShieldConfig, type ShieldState } from "./shield.js";
import { inspectSolanaTx, parseSolanaTransaction, type SolanaContext } from "./solana-adapter.js";
import { readable, refuse, ShieldRefusal, signIn, signInDomain } from "./refusal.js";

export interface SolanaGuardOptions {
  // Raw ed25519 over the given bytes, e.g. m => nacl.sign.detached(m, secretKey). Keep it out of the agent's reach.
  signBytes: (message: Uint8Array) => Uint8Array | Promise<Uint8Array>;
  context: (method: string) => SolanaContext | Promise<SolanaContext>;   // called for every signature; never from the agent
  config: ShieldConfig;
  state?: ShieldState;
  allowMessage?: (text: string) => boolean;     // omitted = refused
  // Sign-In with Solana for this wallet is signed unless this is false or returns false for the site's domain (0.3.2).
  allowSignIn?: false | ((domain: string) => boolean);
  // 0.5.1: asked when the Shield refuses only by rules in `config.escalate`; true = the owner agreed. Must reach the owner,
  // never the agent. Omitted = refused.
  onEscalate?: (reason: string, method: string) => boolean | Promise<boolean>;
}

interface Judged { bytes: Uint8Array; at: number; message: number }   // where our signature goes, where the message starts

export function guardSolana(address: string, opts: SolanaGuardOptions) {
  requireAmountChoice(opts.config);
  const state = opts.state ?? newState(0n);
  const judge = async (raws: (string | Uint8Array)[], method: string) => {
    const ctx = await opts.context(method);
    if (ctx.wallet !== address) refuse("the context is for another wallet");
    const own = raws.map(r => r instanceof Uint8Array ? Uint8Array.from(r) : r);     // the caller's bytes may change while the owner is asked
    const agreed = new Map<number, string>();
    // 0.5.1: a transaction refused only by rules in `config.escalate`: the owner is asked. Meanwhile other transactions may go
    // on, so after every answer the whole list is judged again on the session as it is then, with no wait between judging and
    // recording. If the question is another one by now, the owner is asked that one.
    for (;;) {
      const r = attempt(own, ctx, agreed);
      if ("ok" in r) return r.ok;
      if (!(opts.onEscalate && await opts.onEscalate(r.ask.reason, method) === true)) throw new ShieldRefusal(r.ask);
      agreed.set(r.at, r.ask.reason);
    }
  };
  const attempt = (raws: (string | Uint8Array)[], ctx: SolanaContext, agreed: ReadonlyMap<number, string>): { ok: Judged[] } | { ask: Decision; at: number } => {
    const scratch = structuredClone(state), ok: Judged[] = [];
    for (const [i, raw] of raws.entries()) {
      const d = inspectSolanaTx(raw, ctx, opts.config, scratch);
      if (!d.allow && !(d.escalate && d.approve)) throw new ShieldRefusal(d);
      if (!d.allow && agreed.get(i) !== d.reason) return { ask: d, at: i };
      if (!d.allow) d.approve!();
      const bytes = typeof d.request === "string" ? Uint8Array.from(Buffer.from(d.request, "base64")) : d.request!;
      const p = parseSolanaTransaction(bytes, ctx.lookupTables);
      if (p.version === "1") refuse("signing version 1 transactions is not supported");
      ok.push({ bytes, at: p.sigStart + 64 * p.signers.indexOf(address), message: p.message });
    }
    Object.assign(state, scratch);                // all of them, or none
    return { ok };
  };
  const sign = async (x: Judged) => { x.bytes.set(await opts.signBytes(x.bytes.slice(x.message)), x.at); return x.bytes; };
  return Object.freeze({
    address,
    async signTransaction(raw: string | Uint8Array): Promise<Uint8Array> { return sign((await judge([raw], "signTransaction"))[0]); },
    async signAllTransactions(raws: (string | Uint8Array)[]): Promise<Uint8Array[]> { const out = []; for (const x of await judge([...raws], "signAllTransactions")) out.push(await sign(x)); return out; },
    async signMessage(message: string | Uint8Array): Promise<Uint8Array> {
      let text: unknown = message;
      try { if (typeof message !== "string") text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(message); } catch { text = undefined; }
      if (!readable(text) || (opts.allowMessage?.(text) !== true && !signIn(opts.allowSignIn, signInDomain(text, address, "Solana")))) refuse("this message is not one the owner allows");
      return opts.signBytes(new TextEncoder().encode(text as string));
    },
  });
}
