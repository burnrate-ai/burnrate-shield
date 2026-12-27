// Solana decoder for Burnrate Shield: serialized transaction (legacy, v0 or v1) -> ProposedTx[].
// Recipient, amount and kind are DERIVED from the bytes that will be signed. No dependency on web3.js.
// Programs this file does not understand become a `contract_call` to the program id (refused in strict mode unless
// the owner allowlisted it). NOTE: allowlisting a Solana program trusts it with the wallet's signature: it can move
// the wallet's tokens through CPI without any approval. Allowlist programs sparingly.
import { inspectAll, UNLABELLED, type AssetNames, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { JUPITER, readJupiter } from "./jupiter-route.js";

export interface SolanaContext {
  wallet: string;
  provenance?: string;                                  // omitted = untrusted
  solBalance: bigint;                                   // lamports
  // Existing token accounts, read from RPC by the integrator. Include the payee's: an account missing here is assumed
  // not to exist, so creating it for someone else counts as a payment of its rent. `lamports` (getAccountInfo) is needed
  // only to close one of the wallet's accounts to someone else: rent is a minimum, and an account can hold more SOL.
  // `delegate` / `delegated` are read only by inspectSolanaSimulated: a delegation that was already there is not charged again.
  tokenAccounts?: Record<string, { owner: string; mint: string; amount?: bigint; lamports?: bigint; delegate?: string | null; delegated?: bigint }>;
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
const STAKE = "Stake11111111111111111111111111111111111111";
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
  // SOL is ONE asset, wrapped or not, and an asset's balance is what the wallet held of it before this transaction plus what
  // it surely gains in it (a swap's minimum output). A move between the wallet's own accounts changes neither: SOL wrapped
  // here is not counted twice (2026-12-17 review, N2), and tokens shuffled between two accounts do not grow.
  const assetOf = (mint: string) => WSOL.has(mint) ? "SOL" : mint;
  const total = new Map<string, bigint>([["SOL", ctx.solBalance]]);
  const gain = (asset: string, n: bigint) => { total.set(asset, (total.get(asset) ?? 0n) + n); };
  for (const a of Object.values(ctx.tokenAccounts ?? {})) if (a.owner === wallet) gain(assetOf(a.mint), a.amount ?? 0n);
  const of = (asset: string) => ({ asset, balance: total.get(asset) ?? 0n, provenance });
  const sol = () => of("SOL");
  // Tokens each account gained (or lost) in this transaction, for checks against what ONE account holds.
  const added = new Map<string, bigint>();
  const credit = (a: string, n: bigint) => { added.set(a, (added.get(a) ?? 0n) + n); };
  // Lamports of the wallet's token accounts, followed through the transaction: SOL can sit in any of them, and closing one
  // hands ALL of it over (2026-12-17 review, N1). An upper bound; null = unknown.
  const lam = new Map<string, bigint | null>();
  const lamportsOf = (a: string): bigint | null => lam.has(a) ? lam.get(a)! : ctx.tokenAccounts?.[a]?.lamports ?? null;
  const addLamports = (a: string, n: bigint | null) => { const x = lamportsOf(a); lam.set(a, x == null || n == null ? null : x + n); };
  const paySol = (from: string, to: string, amount: bigint) => {
    if (to === wallet) return;                          // inbound, or to itself
    const acct = known.get(to);
    if (from === wallet && acct?.owner === wallet) {    // into one of its own token accounts: still the wallet's SOL
      if (amount > ctx.solBalance) throw new Error("wraps more than the SOL balance");
      addLamports(to, amount);
      if (WSOL.has(acct.mint)) credit(to, amount);      // wrapping
      return;
    }
    out.push({ kind: "spl_transfer", to, amount, ...sol() });
  };
  const handover = (kind: ProposedTx["kind"], to: string, asset: string) => out.push({ kind, to, asset, amount: 0n, balance: 0n, provenance });

  // Native staking (2026-12-17 re-score, S4h). A stake account initialized in this transaction with the wallet as the
  // withdrawer and no lockup stays the wallet's: only the withdrawer can take the SOL out, and the staker can only choose
  // a validator, split or merge (merging needs the same authorities). Funding such an account is not a payment.
  const ownStake = new Set<string>();
  for (const ix of instructions) if (ix.programId === STAKE && ix.data.length >= 4 && ix.accounts[0]) {
    const d = ix.data, tag = uint(d, 0, 4);
    if (tag === 0n && base58(d.subarray(36, 68)) === wallet && uint(d, 68, 16) === 0n) ownStake.add(ix.accounts[0]);   // Initialize
    if (tag === 9n && ix.accounts[3] === wallet) ownStake.add(ix.accounts[0]);                                         // InitializeChecked
  }
  const fund = (to: string, lamports: bigint, owner: Uint8Array) => {
    if (!ownStake.has(to) || base58(owner) !== STAKE) return false;
    if (lamports > ctx.solBalance) throw new Error("stakes more than the SOL balance");
    return true;
  };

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
        if (!ctx.tokenAccounts?.[acc(1)] || lam.get(acc(1)) === 0n) lam.set(acc(1), null);   // new, or closed earlier: SOL in it unknown
        continue;
      }
      throw new Error("unsupported associated-token instruction");
    }

    if (p === SYSTEM) {
      switch (Number(uint(d, 0, 4))) {
        case 0: if (acc(0) !== wallet || !fund(acc(1), uint(d, 4, 8), d.subarray(20, 52))) paySol(acc(0), acc(1), uint(d, 4, 8)); continue;   // CreateAccount
        case 1: {                                                            // Assign: the program becomes the account's owner
          const to = base58(d.subarray(4, 36));
          if (BUILTIN.has(to)) throw new Error("a wallet assigned to a built-in program is lost");
          handover("set_authority", to, "account"); continue;
        }
        case 2: paySol(acc(0), acc(1), uint(d, 4, 8)); continue;             // Transfer
        case 3: {                                                            // CreateAccountWithSeed: base, seed, lamports
          const seed = Number(uint(d, 36, 8)), n = uint(d, 44 + seed, 8);
          if (acc(0) !== wallet || !fund(acc(1), n, d.subarray(60 + seed, 92 + seed))) paySol(acc(0), acc(1), n);
          continue;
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
      const asset = (a: string) => { const m = known.get(a)?.mint; return m ? assetOf(m) : a; };
      const delegate = (to: string) => {                  // same rule as an EVM approval: never more than the account holds
        const n = uint(d, 1, 8);
        if (n > held(acc(0))) throw new Error("delegated amount exceeds the known balance of the token account");
        out.push({ kind: "spl_delegate", to, amount: n, ...of(asset(acc(0))) });
      };
      const ownerOf = (a: string) => known.get(a)?.owner ?? a;
      const move = (src: string, dst: string, amount: bigint, mint?: string) => {
        const s = known.get(src);
        if (!s) throw new Error(`token account ${src} was not resolved`);
        if (mint && s.mint !== mint) throw new Error("mint does not match the source account");
        if (amount > held(src)) throw new Error(`amount ${amount} exceeds balance ${held(src)} of token account ${src}`);
        const native = WSOL.has(s.mint);                  // wrapped SOL takes its lamports along
        credit(src, -amount); credit(dst, amount);
        if (native) { addLamports(src, -amount); addLamports(dst, amount); }
        if (ownerOf(dst) === wallet) return;
        out.push({ kind: "spl_transfer", to: ownerOf(dst), amount, ...of(assetOf(s.mint)) });
      };
      switch (d[0]) {
        case 3: move(acc(0), acc(1), uint(d, 1, 8)); continue;
        case 12: move(acc(0), acc(2), uint(d, 1, 8), acc(1)); continue;
        case 4: delegate(acc(1)); continue;
        case 13: delegate(acc(2)); continue;
        case 5: out.push({ kind: "approve", to: "revoke", asset: asset(acc(0)), amount: 0n, balance: 0n, revoke: true, provenance }); continue;
        case 6: handover("set_authority", d[2] === 1 ? base58(d.subarray(3, 35)) : "none", asset(acc(0))); continue;
        case 8: case 15: move(acc(0), "burn:" + acc(1), uint(d, 1, 8), acc(1)); continue;
        case 9: {                                                            // CloseAccount: ALL its lamports go to acc(1)
          const s = known.get(acc(0)), emptied = () => { lam.set(acc(0), 0n); added.set(acc(0), -(s?.amount ?? 0n)); };
          if (acc(1) === wallet) { emptied(); continue; }                    // back to the wallet: in its balance next time
          if (!s || (WSOL.has(s.mint) && s.amount == null)) throw new Error(`token account ${acc(0)} was not resolved`);
          // Someone else's account: its SOL was never the wallet's; its rent (plus wSOL) is counted as before.
          const n = s.owner === wallet ? lamportsOf(acc(0)) : (p === TOKEN22 ? RENT22 : RENT) + (WSOL.has(s.mint) ? s.amount! + (added.get(acc(0)) ?? 0n) : 0n);
          emptied();
          // Into another account of the wallet: the SOL lands as that account's lamports, NOT as its tokens (even a wSOL
          // account counts them only after SyncNative). It is followed there, and leaves when that account is closed.
          if (ownerOf(acc(1)) === wallet) { addLamports(acc(1), n); continue; }
          if (n == null) throw new Error(`the SOL in token account ${acc(0)} is unknown, and closing it hands all of it to ${ownerOf(acc(1))}: pass its lamports in tokenAccounts`);
          out.push({ kind: "spl_transfer", to: ownerOf(acc(1)), amount: n, ...sol() });
          continue;
        }
        case 1: case 16: case 18: {                                          // InitializeAccount, 2, 3: owner in the accounts or the data
          // An account the wallet knew, or closed earlier in this transaction, may be initialized again for someone else: what
          // is sent into it later belongs to the new owner, so it is followed as theirs (audit 2026-12-27).
          if (d[0] !== 1 && d.length < 33) throw new Error("truncated InitializeAccount instruction");
          const owner = d[0] === 1 ? acc(2) : base58(d.subarray(1, 33));
          known.set(acc(0), { owner, mint: acc(1), amount: 0n }); added.delete(acc(0));
          continue;
        }
        case 17: case 22: continue;                                          // sync native, immutable owner: move nothing
        case 26: if (d[1] === 1) { move(acc(0), acc(2), uint(d, 2, 8), acc(1)); continue; }  // TransferCheckedWithFee
      }
      throw new Error(`unsupported token instruction ${d[0]}`);
    }

    if (p === STAKE) {
      switch (Number(uint(d, 0, 4))) {
        case 0: case 2: case 3: case 5: case 7: case 9: case 13: continue;   // initialize, delegate, split, deactivate, merge: no SOL leaves
        case 1: case 10: {                                                   // Authorize / AuthorizeChecked
          const to = d[0] === 1 ? base58(d.subarray(4, 36)) : acc(3);
          if (to !== wallet) handover("set_authority", to, "stake");
          continue;
        }
        case 4: paySol(acc(0), acc(1), uint(d, 4, 8)); continue;             // Withdraw
      }
      throw new Error("unsupported stake instruction");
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
      const from = of(assetOf(j.mintIn));               // wrapped SOL is measured against all the wallet's SOL
      credit(j.source, -j.amountIn);
      if (dst.owner !== wallet) out.push({ kind: "spl_transfer", to: dst.owner, amount: j.amountIn, ...from });
      // A platform fee goes to an account of the integrator's, which the swap does not name in a fixed place: a payment of its
      // share of the input to an address no allowlist matches (2026-12-27; before, it was only counted in the slippage).
      if (j.feeBps > 0) out.push({ kind: "spl_transfer", to: "jupiter-platform-fee", amount: (j.amountIn * BigInt(j.feeBps) + 9999n) / 10000n, ...from });
      else { credit(j.destination, j.minOut); gain(assetOf(j.mintOut), j.minOut); if (WSOL.has(j.mintOut)) lam.set(j.destination, null); }   // at least minOut arrives
      const quote = ctx.quoteOut?.(j.mintIn, j.mintOut, j.amountIn);
      if (j.minOut > 0n && (quote == null || quote <= 0n)) throw new Error("no trusted quote to judge the swap's minimum output");
      out.push({ kind: "swap", to: p, amount: j.amountIn, slippageBps: j.minOut === 0n ? 10000 : j.minOut >= quote! ? 0 : Number(((quote! - j.minOut) * 10000n + quote! - 1n) / quote!), ...from });
      continue;
    }
    out.push({ kind: "contract_call", to: p, amount: 0n, ...sol() });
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
// The names this decoder gives assets: a `limits` key must be one of them, or it would never apply.
export const SOLANA_NAMES: AssetNames = {
  limitKey: k => /^sol$/i.test(k) ? null : WSOL.has(k) ? "is wrapped SOL, which counts as SOL: use 'SOL'"
    : /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(k) ? null : "is not a mint or 'SOL', the names the Solana decoder gives assets",
};
// `request` is a private copy of the bytes that were judged, present only when they are allowed. Sign it.
export function inspectSolanaTx(raw: string | Uint8Array, ctx: SolanaContext, cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[]; request?: string | Uint8Array } {
  const bytes = typeof raw === "string" ? raw : Uint8Array.from(raw);
  const d = inspectAll(() => solanaToProposedTxs(bytes, ctx), ctx.provenance, cfg, state, () => solanaFee(bytes, ctx), SOLANA_NAMES);
  return d.allow || d.escalate ? { ...d, request: bytes } : d;
}
