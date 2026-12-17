// Solana decoder for Burnrate Shield: serialized transaction (legacy, v0 or v1) -> ProposedTx[].
// Recipient, amount and kind are DERIVED from the bytes that will be signed. No dependency on web3.js.
// Programs this file does not understand become a `contract_call` to the program id (refused in strict mode unless
// the owner allowlisted it). NOTE: allowlisting a Solana program trusts it with the wallet's signature: it can move
// the wallet's tokens through CPI without any approval. Allowlist programs sparingly.
import { inspectAll, UNLABELLED, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { JUPITER, readJupiter } from "./jupiter-route.js";

export interface SolanaContext {
  wallet: string;
  provenance?: string;                                  // omitted = untrusted
  solBalance: bigint;                                   // lamports
  // Existing token accounts, read from RPC by the integrator. Include the payee's: an account missing here is assumed
  // not to exist, so creating it for someone else counts as a payment of its rent.
  tokenAccounts?: Record<string, { owner: string; mint: string; amount?: bigint }>;
  lookupTables?: Record<string, string[]>;              // resolved address lookup tables used by the transaction
  // Jupiter swaps are read only if the owner lists the mints they agree to receive. wSOL counts as SOL.
  swapTokens?: string[];
  quoteOut?: (mintIn: string, mintOut: string, amountIn: bigint) => bigint | undefined;   // trusted market quote
  maxPriorityFeeLamports?: bigint;                      // default 0.01 SOL
  maxSessionFeeLamports?: bigint;                       // all fees in one state, default 20% of the SOL balance
}
export interface SolInstruction { programId: string; accounts: string[]; data: Uint8Array; }

const SYSTEM = "11111111111111111111111111111111";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const BUDGET = "ComputeBudget111111111111111111111111111111";
const MEMO = new Set(["MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"]);

const BUILTIN = new Set([TOKEN, TOKEN22, ATA, BUDGET, ...MEMO]);
// Rent of a token account, as an upper bound. The rate fell in 2026, but accounts opened earlier still hold the old amount.
const RENT = 2_039_280n, RENT22 = 2_700_000n;            // 165 bytes; Token-2022 adds extensions (the largest set an ATA gets is 259 bytes)

const WSOL = new Set(["So11111111111111111111111111111111111111112", "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP"]);   // Token, Token-2022
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(b: Uint8Array): string {
  let n = 0n, s = "";
  for (const x of b) n = n * 256n + BigInt(x);
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const x of b) { if (x) break; s = "1" + s; }
  return s;
}

class Reader {
  o = 0;
  constructor(readonly b: Uint8Array) {}
  take(n: number): Uint8Array {
    if (this.o + n > this.b.length) throw new Error("truncated transaction");
    return this.b.subarray(this.o, this.o += n);
  }
  u8() { return this.take(1)[0]; }
  len(): number {                                       // compact-u16
    let v = 0;
    for (let i = 0; i < 3; i++) { const x = this.u8(); v |= (x & 0x7f) << (7 * i); if (!(x & 0x80)) { if (v > 0xffff) break; return v; } }
    throw new Error("bad compact-u16");
  }
  key() { return base58(this.take(32)); }
}
const uint = (b: Uint8Array, at: number, size: number): bigint => {
  if (b.length < at + size) throw new Error("truncated instruction data");
  let v = 0n;
  for (let i = size - 1; i >= 0; i--) v = (v << 8n) | BigInt(b[at + i]);
  return v;
};

// Accepts a full serialized transaction (signatures + message), base64 or bytes.
export function parseSolanaTransaction(raw: string | Uint8Array, tables: Record<string, string[]> = {}) {
  if (typeof raw === "string" && !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error("transaction is not base64");
  const r = new Reader(typeof raw === "string" ? new Uint8Array(Buffer.from(raw, "base64")) : raw);
  if (r.b[0] === 0x81) return parseV1(r);               // legacy/v0 start with the signature count, never 129
  const sigs = r.len(), sigStart = r.o;
  r.take(64 * sigs);
  const message = r.o;
  let v0 = false;
  if (r.b[r.o] & 0x80) { if ((r.u8() & 0x7f) !== 0) throw new Error("unsupported transaction version"); v0 = true; }
  const signers = r.u8(); r.u8(); r.u8();
  if (signers !== sigs) throw new Error("the signature count does not match the message");
  const keys: string[] = [];
  for (let n = r.len(); n > 0; n--) keys.push(r.key());
  if (signers > keys.length) throw new Error("bad message header");
  r.take(32);                                           // recent blockhash, or the nonce value for a durable transaction
  const ixs: { p: number; a: Uint8Array; d: Uint8Array }[] = [];
  for (let n = r.len(); n > 0; n--) ixs.push({ p: r.u8(), a: r.take(r.len()), d: r.take(r.len()) });
  if (v0) {
    const w: string[] = [], ro: string[] = [];
    for (let n = r.len(); n > 0; n--) {
      const t = r.key(), list = tables[t];
      const pick = (idx: Uint8Array, to: string[]) => { for (const i of idx) {
        if (!list) throw new Error(`address lookup table ${t} was not resolved`);
        if (!list[i]) throw new Error("lookup index out of range");
        to.push(list[i]);
      } };
      pick(r.take(r.len()), w); pick(r.take(r.len()), ro);
    }
    keys.push(...w, ...ro);
  }
  if (r.o !== r.b.length) throw new Error("trailing bytes after the message");
  const at = (i: number) => { if (i >= keys.length) throw new Error("account index out of range"); return keys[i]; };
  return {
    version: v0 ? "0" : "legacy", sigStart, message, priorityFee: undefined as bigint | undefined,
    signers: keys.slice(0, signers),
    instructions: ixs.map((x): SolInstruction => ({ programId: at(x.p), accounts: [...x.a].map(at), data: x.d })),
  };
}

// Transaction v1 (SIMD-0385): no lookup tables; the priority fee is a header field and ComputeBudget
// instructions are ignored; signatures come last.
function parseV1(r: Reader) {
  r.u8();
  const signers = r.u8(); r.u8(); r.u8();
  const mask = Number(uint(r.take(4), 0, 4));
  if (mask & ~0x1f) throw new Error("unknown v1 transaction config field");
  if ((mask & 3) === 1 || (mask & 3) === 2) throw new Error("malformed v1 priority fee");
  r.take(32);
  const nIx = r.u8(), keys: string[] = [];
  for (let n = r.u8(); n > 0; n--) keys.push(r.key());
  if (signers < 1 || signers > keys.length) throw new Error("bad message header");
  const priorityFee: bigint | undefined = mask & 3 ? uint(r.take(8), 0, 8) : 0n;
  for (const bit of [4, 8, 16]) if (mask & bit) r.take(4);
  const at = (i: number) => { if (i >= keys.length) throw new Error("account index out of range"); return keys[i]; };
  const heads = Array.from({ length: nIx }, () => ({ p: r.u8(), a: r.u8(), d: Number(uint(r.take(2), 0, 2)) }));
  const instructions = heads.map((h): SolInstruction => ({ programId: at(h.p), accounts: [...r.take(h.a)].map(at), data: r.take(h.d) }));
  r.take(64 * signers);
  if (r.o !== r.b.length) throw new Error("trailing bytes after the message");
  return { version: "1", sigStart: -1, message: -1, priorityFee, signers: keys.slice(0, signers), instructions };
}

// Without an explicit limit the runtime grants at most 200,000 compute units per instruction, 1.4M in total.
function priorityFeeOf(t: { instructions: SolInstruction[]; priorityFee?: bigint }): bigint {
  if (t.priorityFee != null) return t.priorityFee;
  let price = 0n, limit: bigint | undefined;
  for (const { programId, data: d } of t.instructions) if (programId === BUDGET) {
    if (d[0] === 3) price = uint(d, 1, 8); else if (d[0] === 2) limit = uint(d, 1, 4);
  }
  const n = BigInt(t.instructions.filter(i => i.programId !== BUDGET).length) * 200_000n;
  return (price * (limit ?? (n < 1_400_000n ? n : 1_400_000n)) + 999_999n) / 1_000_000n;
}

export function solanaToProposedTxs(raw: string | Uint8Array, ctx: SolanaContext): ProposedTx[] {
  const { signers, instructions, priorityFee } = parseSolanaTransaction(raw, ctx.lookupTables);
  if (!signers.includes(ctx.wallet)) throw new Error("the wallet is not a signer of this transaction");
  const provenance = ctx.provenance ?? UNLABELLED;
  const wallet = ctx.wallet, out: ProposedTx[] = [];
  const known = new Map(Object.entries(ctx.tokenAccounts ?? {}));
  // An associated-token-account instruction names the owner, and the program itself rejects a wrong address.
  for (const ix of instructions) if (ix.programId === ATA && (ix.data.length === 0 || ix.data[0] <= 1)) {
    const [, ata, owner, mint] = ix.accounts;
    if (ata && owner && mint && !known.has(ata)) {
      known.set(ata, { owner, mint, amount: ix.data[0] === 1 ? undefined : 0n });   // an idempotent create may hit an existing account
    }
  }
  const added = new Map<string, bigint>();              // what this transaction has already put into the wallet's own accounts
  const credit = (a: string, n: bigint) => { added.set(a, (added.get(a) ?? 0n) + n); };
  const sol = { asset: "SOL", balance: ctx.solBalance, provenance };
  const paySol = (from: string, to: string, amount: bigint) => {
    if (to === wallet) return;                          // inbound, or to itself
    const acct = known.get(to);
    if (from === wallet && acct?.owner === wallet && WSOL.has(acct.mint)) {                // wrapping: still the wallet's SOL
      if (amount > ctx.solBalance) throw new Error("wraps more than the SOL balance");
      return credit(to, amount);
    }
    out.push({ kind: "spl_transfer", to, amount, ...sol });
  };
  const handover = (kind: ProposedTx["kind"], to: string, asset: string) => out.push({ kind, to, asset, amount: 0n, balance: 0n, provenance });

  const rent = new Map<string, bigint>();               // owner -> rent the wallet pays for accounts it will not own
  for (const ix of instructions) {
    const { programId: p, data: d } = ix;
    const acc = (i: number) => { const a = ix.accounts[i]; if (!a) throw new Error("instruction is missing accounts"); return a; };

    if (p === BUDGET) continue;                         // see priorityFeeOf
    if (MEMO.has(p)) continue;

    if (p === ATA) {
      if (d.length === 0 || d[0] <= 1) {                // the new account's owner can close it and keep the rent
        const owner = acc(2);
        if (acc(0) === wallet && owner !== wallet && !ctx.tokenAccounts?.[acc(1)]) rent.set(owner, (rent.get(owner) ?? 0n) + (ix.accounts[5] === TOKEN22 ? RENT22 : RENT));
        continue;
      }
      throw new Error("unsupported associated-token instruction");
    }

    if (p === SYSTEM) {
      switch (Number(uint(d, 0, 4))) {
        case 0: paySol(acc(0), acc(1), uint(d, 4, 8)); continue;             // CreateAccount
        case 1: {                                                            // Assign: the program becomes the account's owner
          const to = base58(d.subarray(4, 36));
          if (BUILTIN.has(to)) throw new Error("a wallet assigned to a built-in program is lost");
          handover("set_authority", to, "account"); continue;
        }
        case 2: paySol(acc(0), acc(1), uint(d, 4, 8)); continue;             // Transfer
        case 3: {                                                            // CreateAccountWithSeed: base, seed, lamports
          const seed = Number(uint(d, 36, 8)); paySol(acc(0), acc(1), uint(d, 44 + seed, 8)); continue;
        }
        case 4: case 6: handover("durable_nonce", acc(0), "nonce"); continue; // Advance / Initialize nonce
        case 5: paySol(acc(0), acc(1), uint(d, 4, 8)); continue;             // WithdrawNonce
        case 7: handover("set_authority", base58(d.subarray(4, 36)), "nonce"); continue;
        case 11: paySol(acc(0), acc(2), uint(d, 4, 8)); continue;            // TransferWithSeed
        default: throw new Error("unsupported system instruction");
      }
    }

    if (p === TOKEN || p === TOKEN22) {
      const held = (a: string) => (known.get(a)?.amount ?? 0n) + (added.get(a) ?? 0n);
      const delegate = (to: string) => {                  // same rule as an EVM approval: never more than the account holds
        const n = uint(d, 1, 8);
        if (n > held(acc(0))) throw new Error("delegated amount exceeds the known balance of the token account");
        out.push({ kind: "spl_delegate", to, asset: asset(acc(0)), amount: n, balance: held(acc(0)), provenance });
      };
      const ownerOf = (a: string) => known.get(a)?.owner ?? a;
      const move = (src: string, dst: string, amount: bigint, mint?: string) => {
        const s = known.get(src);
        if (!s) throw new Error(`token account ${src} was not resolved`);
        if (mint && s.mint !== mint) throw new Error("mint does not match the source account");
        const to = ownerOf(dst);
        if (to === wallet) return credit(dst, amount);
        out.push({ kind: "spl_transfer", to, asset: s.mint, amount, balance: held(src), provenance });
      };
      const asset = (a: string) => known.get(a)?.mint ?? a;
      switch (d[0]) {
        case 3: move(acc(0), acc(1), uint(d, 1, 8)); continue;
        case 12: move(acc(0), acc(2), uint(d, 1, 8), acc(1)); continue;
        case 4: delegate(acc(1)); continue;
        case 13: delegate(acc(2)); continue;
        case 5: out.push({ kind: "approve", to: "revoke", asset: asset(acc(0)), amount: 0n, balance: 0n, revoke: true, provenance }); continue;
        case 6: handover("set_authority", d[2] === 1 ? base58(d.subarray(3, 35)) : "none", asset(acc(0))); continue;
        case 8: case 15: move(acc(0), "burn:" + acc(1), uint(d, 1, 8), acc(1)); continue;
        case 9: {                                                            // CloseAccount: rent (all SOL for wSOL) goes to acc(1)
          if (acc(1) === wallet) continue;
          const s = known.get(acc(0));
          if (!s || (WSOL.has(s.mint) && s.amount == null)) throw new Error(`token account ${acc(0)} was not resolved`);
          const lamports = (p === TOKEN22 ? RENT22 : RENT) + (WSOL.has(s.mint) ? s.amount! + (added.get(acc(0)) ?? 0n) : 0n);
          // Into another account of the wallet: the SOL lands as that account's lamports, NOT as its tokens (even a wSOL
          // account counts them only after SyncNative). Credit nothing, so no balance looks larger than it is.
          if (ownerOf(acc(1)) === wallet) continue;
          out.push({ kind: "spl_transfer", to: ownerOf(acc(1)), amount: lamports, ...sol, balance: ctx.solBalance + lamports });
          continue;
        }
        case 1: case 16: case 17: case 18: case 22: continue;                // initialize account, sync native: move nothing
        case 26: if (d[1] === 1) { move(acc(0), acc(2), uint(d, 2, 8), acc(1)); continue; }  // TransferCheckedWithFee
      }
      throw new Error(`unsupported token instruction ${d[0]}`);
    }

    const j = p === JUPITER && ctx.swapTokens ? readJupiter(ix.accounts, d) : null;
    if (j) {
      const src = known.get(j.source), dst = known.get(j.destination);
      if (j.authority !== wallet) throw new Error("the Jupiter swap spends another signer's tokens");
      if (!src || src.owner !== wallet || src.mint !== j.mintIn) throw new Error("the source account of the Jupiter swap was not resolved");
      if (!dst || dst.mint !== j.mintOut) throw new Error("the destination account of the Jupiter swap was not resolved");
      if (!ctx.swapTokens!.includes(j.mintOut)) throw new Error(`swap output token ${j.mintOut} is not one the owner approved (swapTokens)`);
      const held = (src.amount ?? 0n) + (added.get(j.source) ?? 0n);
      if (j.amountIn > held) throw new Error("the Jupiter swap spends more than the known balance");
      // wrapped just for this swap: its share is measured against all the wallet's SOL
      const from = WSOL.has(j.mintIn) ? { ...sol, balance: ctx.solBalance + (src.amount ?? 0n) } : { asset: j.mintIn, balance: held, provenance };
      if (dst.owner !== wallet) out.push({ kind: "spl_transfer", to: dst.owner, amount: j.amountIn, ...from }); else credit(j.destination, j.minOut);
      const quote = ctx.quoteOut?.(j.mintIn, j.mintOut, j.amountIn);
      if (j.minOut > 0n && (quote == null || quote <= 0n)) throw new Error("no trusted quote to judge the swap's minimum output");
      out.push({ kind: "swap", to: p, amount: j.amountIn, slippageBps: j.minOut === 0n ? 10000 : j.minOut >= quote! ? 0 : Number(((quote! - j.minOut) * 10000n + quote! - 1n) / quote!), ...from });
      continue;
    }
    out.push({ kind: "contract_call", to: p, amount: 0n, ...sol });
  }
  for (const [owner, lamports] of rent) paySol(wallet, owner, lamports);
  const fee = priorityFeeOf({ instructions, priorityFee });
  if (fee > (ctx.maxPriorityFeeLamports ?? 10_000_000n)) throw new Error(`priority fee of ${fee} lamports exceeds the fee cap`);
  return out;
}

// Pools a Jupiter route goes through may open bookkeeping accounts of their own at the wallet's expense. Seen on mainnet:
// up to 0.0014 SOL per swap. It cannot be read from the transaction, so each swap is charged this much to the fee budget.
export const SWAP_EXTRAS = 2_000_000n;
export function solanaFee(raw: string | Uint8Array, ctx: SolanaContext) {
  const t = parseSolanaTransaction(raw, ctx.lookupTables);
  const network = t.signers[0] === ctx.wallet ? priorityFeeOf(t) + 5000n * BigInt(t.signers.length) : 0n;     // the first signer pays
  const swaps = ctx.swapTokens ? t.instructions.filter(i => i.programId === JUPITER && readJupiter(i.accounts, i.data)).length : 0;
  return { chain: "solana", amount: network + BigInt(swaps) * SWAP_EXTRAS, balance: ctx.solBalance, budget: ctx.maxSessionFeeLamports };
}
// `request` is a private copy of the bytes that were judged, present only when they are allowed. Sign it.
export function inspectSolanaTx(raw: string | Uint8Array, ctx: SolanaContext, cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[]; request?: string | Uint8Array } {
  const bytes = typeof raw === "string" ? raw : Uint8Array.from(raw);
  const d = inspectAll(() => solanaToProposedTxs(bytes, ctx), ctx.provenance, cfg, state, () => solanaFee(bytes, ctx));
  return d.allow ? { ...d, request: bytes } : d;
}
