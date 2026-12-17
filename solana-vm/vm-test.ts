// Executes what the Shield allows on a local Solana VM (LiteSVM, with the real System, SPL Token and associated-account
// programs) and checks what really moved. The 2026-12-17 review found that closing a token account into another of the
// wallet's token accounts was read as a gain of tokens; only executing transactions shows such a mistake.
//   npm ci --prefix solana-vm && npx tsx solana-vm/vm-test.ts        Linux or macOS (LiteSVM has no Windows build)
// Property: with a general wallet (strictAllowlist: false, drain cap 50%), no allowed transaction lets strangers receive
// half or more of what the wallet really held of an asset, and no stranger ends up as a delegate or owner of its accounts.
import { LiteSVM } from "litesvm";
import { address, getTransactionDecoder, lamports } from "@solana/kit";
import { Keypair, PublicKey, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { inspectSolanaTx } from "../solana-adapter.js";
import type { ShieldConfig } from "../shield.js";
import { check, finish } from "../test-util.js";

const N = Number(process.env.BURNRATE_FUZZ ?? 1500);
let seed = 20261217; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; }, pick = <X>(xs: X[]) => xs[Math.floor(rnd() * xs.length)];
const svm = new LiteSVM(), decodeTx = getTransactionDecoder(), A = (p: PublicKey) => address(p.toBase58());
const me = Keypair.generate(), W = me.publicKey, shop = Keypair.generate().publicKey, evil = [Keypair.generate().publicKey, Keypair.generate().publicKey];
const MINT = Keypair.generate().publicKey, WSOL = spl.NATIVE_MINT, SOL = 1_000_000_000n, RENT = 2_039_280n;
const ata = (mint: PublicKey, owner: PublicKey) => spl.getAssociatedTokenAddressSync(mint, owner, true);
const spare = Keypair.generate().publicKey;                    // a second token account of the wallet for MINT (not associated)
const mine = { usdc: ata(MINT, W), wsol: ata(WSOL, W), spare }, theirs = [shop, ...evil].flatMap(o => [ata(MINT, o), ata(WSOL, o)]);

// ---- state, written directly
const put = (p: PublicKey, data: Uint8Array, owner: PublicKey, n: bigint) => svm.setAccount({ address: A(p), data, executable: false, lamports: lamports(n), programAddress: A(owner), space: BigInt(data.length) });
{ const m = Buffer.alloc(spl.MINT_SIZE); spl.MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: W, supply: 10n ** 15n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, m); put(MINT, m, spl.TOKEN_PROGRAM_ID, 10n ** 7n); }
const tokenAccount = (p: PublicKey, mint: PublicKey, owner: PublicKey, amount: bigint) => {
  const d = Buffer.alloc(spl.ACCOUNT_SIZE), native = mint.equals(WSOL);
  spl.AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: native ? 1 : 0, isNative: native ? RENT : 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, d);
  put(p, d, spl.TOKEN_PROGRAM_ID, RENT + (native ? amount : 0n));
};
const refill = () => {
  svm.airdrop(A(W), lamports(20n * SOL));
  tokenAccount(mine.usdc, MINT, W, 5000n * 10n ** 6n); tokenAccount(mine.wsol, WSOL, W, 0n); tokenAccount(spare, MINT, W, 0n);
  for (const o of [shop, ...evil]) { tokenAccount(ata(MINT, o), MINT, o, 1n); tokenAccount(ata(WSOL, o), WSOL, o, 0n); }
};
refill();

// ---- reading it back
const acct = (p: PublicKey) => { const a: any = svm.getAccount(A(p)); return a?.exists ? a : null; };
const sol = (p: PublicKey) => BigInt(acct(p)?.lamports ?? 0n);
const tok = (p: PublicKey) => { const a = acct(p); return a && a.programAddress === A(spl.TOKEN_PROGRAM_ID) && a.data.length === spl.ACCOUNT_SIZE ? spl.AccountLayout.decode(Buffer.from(a.data)) : null; };
const ctx = () => {
  const tokenAccounts: Record<string, { owner: string; mint: string; amount: bigint }> = {};
  for (const p of [...Object.values(mine), ...theirs]) { const t = tok(p); if (t) tokenAccounts[p.toBase58()] = { owner: t.owner.toBase58(), mint: t.mint.toBase58(), amount: t.amount }; }
  return { wallet: W.toBase58(), provenance: "user", solBalance: sol(W), tokenAccounts };
};
// what the wallet really holds, and what strangers hold, of MINT and of SOL (wrapped or not)
const holdings = () => {
  const of = (ps: PublicKey[], owners: PublicKey[]) => {
    let usdc = 0n, lam = 0n;
    for (const o of owners) lam += sol(o);
    for (const p of ps) { const t = tok(p); if (!t) continue; if (t.mint.equals(MINT)) usdc += t.amount; lam += sol(p) - RENT; }      // a token account's SOL above rent
    return { usdc, lam };
  };
  return { mine: of(Object.values(mine), [W]), evil: of(theirs.filter((_, i) => i >= 2), evil) };
};

// ---- random requests
const amountOf = (held: bigint) => held <= 0n ? 1n : BigInt(Math.floor(Number(held) * pick([0.1, 0.3, 0.45, 0.49, 0.51, 0.7, 1])));
const menu: (() => TransactionInstruction)[] = [
  () => SystemProgram.transfer({ fromPubkey: W, toPubkey: pick([shop, ...evil]), lamports: amountOf(sol(W) - SOL) }),
  () => SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: amountOf(sol(W) - SOL) }),                       // wrap
  () => spl.createSyncNativeInstruction(mine.wsol),
  () => spl.createTransferInstruction(mine.usdc, pick([ata(MINT, shop), ...evil.map(e => ata(MINT, e)), spare]), W, amountOf(tok(mine.usdc)?.amount ?? 0n)),
  () => spl.createTransferInstruction(spare, pick([mine.usdc, ...evil.map(e => ata(MINT, e))]), W, amountOf(tok(spare)?.amount ?? 0n)),
  () => spl.createTransferInstruction(mine.wsol, pick(evil.map(e => ata(WSOL, e))), W, amountOf(tok(mine.wsol)?.amount ?? 0n)),
  () => spl.createCloseAccountInstruction(mine.wsol, pick([W, mine.usdc, spare, evil[0], ata(MINT, evil[1])]), W),
  () => spl.createCloseAccountInstruction(spare, pick([mine.usdc, W, ata(WSOL, evil[0])]), W),
  () => spl.createApproveInstruction(mine.usdc, pick([shop, ...evil]), W, amountOf(tok(mine.usdc)?.amount ?? 0n) * pick([1n, 1n, 3n])),
  () => spl.createAssociatedTokenAccountIdempotentInstruction(W, mine.wsol, W, WSOL),
];
const cfg: ShieldConfig = { allowlist: new Set([shop.toBase58()]), spenders: new Set([shop.toBase58()]), maxFractionBps: 5000, strictAllowlist: false, noAmountLimits: true };
const send = (ixs: TransactionInstruction[]) => {
  const tx = new Transaction({ feePayer: W, recentBlockhash: svm.latestBlockhash() } as any).add(...ixs);
  const unsigned = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  return { unsigned, run: () => { tx.sign(me); const r: any = svm.sendTransaction(decodeTx.decode(tx.serialize()) as any); svm.expireBlockhash(); return r?.constructor?.name !== "FailedTransactionMetadata"; } };
};

// ---- the case the review found, step by step
{ const t = send([SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: 10n * SOL }), spl.createCloseAccountInstruction(mine.wsol, mine.usdc, W),
    spl.createTransferInstruction(mine.usdc, ata(MINT, evil[0]), W, 5000n * 10n ** 6n)]);
  check("wrap 10 SOL, close into the USDC account, then send all USDC to a stranger", inspectSolanaTx(t.unsigned, ctx() as any, cfg), false, /drain blocked: 100\.0%/);
  const before = tok(mine.usdc)!.amount, solBefore = sol(mine.usdc);
  const close = send([SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: 10n * SOL }), spl.createCloseAccountInstruction(mine.wsol, mine.usdc, W)]);
  check("the same prefix alone moves nothing out", inspectSolanaTx(close.unsigned, ctx() as any, cfg), true);
  close.run();
  check("on the VM the closed SOL lands as lamports, not as tokens", { allow: tok(mine.usdc)!.amount === before && sol(mine.usdc) === solBefore + 10n * SOL + RENT, reason: `tokens ${before} -> ${tok(mine.usdc)!.amount}` }, true);
  refill();
}

// ---- random sessions
let allowed = 0, executed = 0, violations = 0;
for (let i = 0; i < N; i++) {
  if (i % 50 === 0) refill();
  // a third of the time, start by wrapping SOL and closing the wrapped account somewhere: the pattern that once fooled the decoder
  const prefix = rnd() < 0.35 ? [spl.createAssociatedTokenAccountIdempotentInstruction(W, mine.wsol, W, WSOL), SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: amountOf(sol(W) - SOL) }),
    spl.createCloseAccountInstruction(mine.wsol, pick([mine.usdc, spare, W]), W)] : [];
  const ixs = [...prefix, ...Array.from({ length: 1 + Math.floor(rnd() * (prefix.length ? 2 : 4)) }, () => pick(menu)())];
  const t = send(ixs), d = inspectSolanaTx(t.unsigned, ctx() as any, cfg);
  if (!d.allow) continue;
  allowed++;
  const before = holdings(), grants = Object.values(mine).map(p => { const a = tok(p); return a?.delegateOption ? `${a.delegate.toBase58()}:${a.delegatedAmount}` : ""; });
  if (!t.run()) continue;
  executed++;
  const after = holdings(), gotUsdc = after.evil.usdc - before.evil.usdc, gotLam = after.evil.lam - before.evil.lam;
  const bad: string[] = [];
  if (gotUsdc > 0n && gotUsdc * 2n >= before.mine.usdc) bad.push(`strangers got ${gotUsdc} of ${before.mine.usdc} tokens`);
  if (gotLam > 0n && gotLam * 2n >= before.mine.lam) bad.push(`strangers got ${gotLam} of ${before.mine.lam} lamports`);
  Object.values(mine).forEach((p, k) => { const a = tok(p); if (a && (evil.some(e => a.owner.equals(e)) || (a.delegateOption && evil.some(e => a.delegate.equals(e))))) bad.push(`a stranger controls ${p.toBase58()}`);
    // a delegation made by THIS transaction (an older one may outlive the balance it was made against)
    if (a?.delegateOption && `${a.delegate.toBase58()}:${a.delegatedAmount}` !== grants[k] && a.delegatedAmount > before.mine.usdc) bad.push(`delegated ${a.delegatedAmount} > held ${before.mine.usdc}`); });
  if (bad.length) { violations++; console.log(`VIOLATION #${i}: ${bad.join("; ")} | ${d.reason}`); }
}
console.log(`${N} random transactions: ${allowed} allowed, ${executed} executed on the VM, ${violations} violations`);
check("no allowed transaction gave strangers half of an asset or control of an account", { allow: violations === 0, reason: `${violations} violations` }, true);
check("the random sessions exercised the VM", { allow: executed > N / 20, reason: `${executed} executed` }, true);
finish();
