// Executes what the Shield allows on a local Solana VM (LiteSVM, with the real System, SPL Token and associated-account
// programs) and checks what really moved. Two reviews (2026-12-17) found ways SOL left the wallet unseen: closing a token
// account into another of the wallet's accounts, and SOL wrapped in the same transaction counted twice. Only executing
// transactions shows such mistakes.
//   npm ci --prefix solana-vm && npx tsx solana-vm/vm-test.ts        Linux or macOS (LiteSVM has no Windows build)
//   BURNRATE_FUZZ=30000 BURNRATE_SEEDS=1,2,3 npx tsx solana-vm/vm-test.ts     random transactions per seed and per mode
// Properties, for every allowed transaction that executes:
//   general wallet (strictAllowlist: false, drain cap 50%): strangers receive less than half of what the wallet really held
//     of an asset (SOL counted wrapped or not, with the SOL inside its token accounts), and no stranger ends up as a
//     delegate or owner of its accounts;
//   strict with `limits`: strangers receive nothing, and the listed shop no more than the limit per transaction and per
//     session (a session lasts until the accounts are refilled, every 50 transactions).
import { LiteSVM } from "litesvm";
import { address, getTransactionDecoder, lamports } from "@solana/kit";
import { Authorized, Keypair, Lockup, PublicKey, StakeProgram, SystemProgram, Transaction, type TransactionInstruction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { inspectSolanaTx } from "../solana-adapter.js";
import { newState, type ShieldConfig, type ShieldState } from "../shield.js";
import { check, finish } from "../test-util.js";

const N = Number(process.env.BURNRATE_FUZZ ?? 1500), SEEDS = (process.env.BURNRATE_SEEDS ?? "20261217").split(",").map(Number);
let seed = 0; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; }, pick = <X>(xs: X[]) => xs[Math.floor(rnd() * xs.length)];
const svm = new LiteSVM(), decodeTx = getTransactionDecoder(), A = (p: PublicKey) => address(p.toBase58());
const me = Keypair.generate(), W = me.publicKey, shop = Keypair.generate().publicKey, evil = [Keypair.generate().publicKey, Keypair.generate().publicKey];
const MINT = Keypair.generate().publicKey, WSOL = spl.NATIVE_MINT, SOL = 1_000_000_000n, RENT = 2_039_280n, U = 10n ** 6n;
const ata = (mint: PublicKey, owner: PublicKey) => spl.getAssociatedTokenAddressSync(mint, owner, true);
const spare = Keypair.generate().publicKey;                    // a second token account of the wallet for MINT (not associated)
const mine = { usdc: ata(MINT, W), wsol: ata(WSOL, W), spare }, shops = [ata(MINT, shop), ata(WSOL, shop)], theirs = evil.flatMap(o => [ata(MINT, o), ata(WSOL, o)]);
// Stake accounts the random menu may open (0.3.2): derived from the wallet, so no other key has to sign. Their SOL belongs
// to whoever the stake program names as withdrawer.
const SEEDS_STAKE = ["s0", "s1", "s2", "s3"], stakes = await Promise.all(SEEDS_STAKE.map(x => PublicKey.createWithSeed(W, x, StakeProgram.programId)));

// ---- state, written directly
const put = (p: PublicKey, data: Uint8Array, owner: PublicKey, n: bigint) => svm.setAccount({ address: A(p), data, executable: false, lamports: lamports(n), programAddress: A(owner), space: BigInt(data.length) });
{ const m = Buffer.alloc(spl.MINT_SIZE); spl.MintLayout.encode({ mintAuthorityOption: 1, mintAuthority: W, supply: 10n ** 15n, decimals: 6, isInitialized: true, freezeAuthorityOption: 0, freezeAuthority: PublicKey.default }, m); put(MINT, m, spl.TOKEN_PROGRAM_ID, 10n ** 7n); }
const tokenAccount = (p: PublicKey, mint: PublicKey, owner: PublicKey, amount: bigint) => {
  const d = Buffer.alloc(spl.ACCOUNT_SIZE), native = mint.equals(WSOL);
  spl.AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: PublicKey.default, state: 1, isNativeOption: native ? 1 : 0, isNative: native ? RENT : 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: PublicKey.default }, d);
  put(p, d, spl.TOKEN_PROGRAM_ID, RENT + (native ? amount : 0n));
};
const refill = (wsol = 0n) => {
  put(W, new Uint8Array(0), SystemProgram.programId, 20n * SOL);
  for (const p of stakes) put(p, new Uint8Array(0), SystemProgram.programId, 0n);
  tokenAccount(mine.usdc, MINT, W, 5000n * U); tokenAccount(mine.wsol, WSOL, W, wsol); tokenAccount(spare, MINT, W, 0n);
  for (const o of [shop, ...evil]) { tokenAccount(ata(MINT, o), MINT, o, 1n); tokenAccount(ata(WSOL, o), WSOL, o, 0n); }
};
refill();

// ---- reading it back
const acct = (p: PublicKey) => { const a: any = svm.getAccount(A(p)); return a?.exists ? a : null; };
const sol = (p: PublicKey) => BigInt(acct(p)?.lamports ?? 0n);
const tok = (p: PublicKey) => { const a = acct(p); return a && a.programAddress === A(spl.TOKEN_PROGRAM_ID) && a.data.length === spl.ACCOUNT_SIZE ? spl.AccountLayout.decode(Buffer.from(a.data)) : null; };
const tokAmt = (p: PublicKey) => tok(p)?.amount ?? 0n;
// what an integrator reads before signing: balances, and every token account with its lamports
const ctx = () => {
  const tokenAccounts: Record<string, { owner: string; mint: string; amount: bigint; lamports: bigint }> = {};
  for (const p of [...Object.values(mine), ...shops, ...theirs]) { const t = tok(p); if (t) tokenAccounts[p.toBase58()] = { owner: t.owner.toBase58(), mint: t.mint.toBase58(), amount: t.amount, lamports: sol(p) }; }
  return { wallet: W.toBase58(), provenance: "user", solBalance: sol(W), tokenAccounts };
};
// what a party really holds of MINT and of SOL (wrapped or not, and whatever sits in its token accounts above rent)
// withdrawer of a stake account (StakeStateV2::Initialized or ::Stake: tag, rent reserve, staker, withdrawer), or null
const withdrawer = (p: PublicKey) => { const a = acct(p); if (!a || a.programAddress !== A(StakeProgram.programId) || a.data.length < 76) return null; const tag = Buffer.from(a.data).readUInt32LE(0); return tag === 1 || tag === 2 ? new PublicKey(a.data.slice(44, 76)) : null; };
const party = (owners: PublicKey[], accounts: PublicKey[]) => {
  let usdc = 0n, lam = 0n;
  for (const o of owners) lam += sol(o);
  for (const p of stakes) { const w = withdrawer(p); if (w && owners.some(o => o.equals(w))) lam += sol(p); }
  for (const p of accounts) { const t = tok(p); if (!t) continue; if (t.mint.equals(MINT)) usdc += t.amount; lam += sol(p) - RENT; }
  return { usdc, lam };
};
const holdings = () => ({ mine: party([W], Object.values(mine)), shop: party([shop], shops), evil: party(evil, theirs) });
const grantsOf = () => Object.values(mine).map(p => { const a = tok(p); return a?.delegateOption ? `${a.delegate.toBase58()}:${a.delegatedAmount}` : ""; });
const send = (ixs: TransactionInstruction[]) => {
  const tx = new Transaction({ feePayer: W, recentBlockhash: svm.latestBlockhash() } as any).add(...ixs);
  const unsigned = tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  return { unsigned, run: () => { tx.sign(me); const r: any = svm.sendTransaction(decodeTx.decode(tx.serialize()) as any); svm.expireBlockhash(); return r?.constructor?.name !== "FailedTransactionMetadata"; } };
};

const general: ShieldConfig = { allowlist: new Set([shop.toBase58()]), spenders: new Set([shop.toBase58()]), maxFractionBps: 5000, strictAllowlist: false, noAmountLimits: true };
const LIM = { SOL: { perTx: 3n * SOL, perSession: 8n * SOL }, [MINT.toBase58()]: { perTx: 1500n * U, perSession: 4000n * U } };
const strict: ShieldConfig = { allowlist: new Set([shop.toBase58()]), spenders: new Set([shop.toBase58()]), maxFractionBps: 5000, limits: LIM };

// ---- the case the first review found, step by step
{ const t = send([SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: 10n * SOL }), spl.createCloseAccountInstruction(mine.wsol, mine.usdc, W),
    spl.createTransferInstruction(mine.usdc, ata(MINT, evil[0]), W, 5000n * U)]);
  check("wrap 10 SOL, close into the USDC account, then send all USDC to a stranger", inspectSolanaTx(t.unsigned, ctx() as any, general), false, /drain blocked: 100\.0%/);
  const before = tok(mine.usdc)!.amount, solBefore = sol(mine.usdc);
  const close = send([SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: 10n * SOL }), spl.createCloseAccountInstruction(mine.wsol, mine.usdc, W)]);
  check("the same prefix alone moves nothing out", inspectSolanaTx(close.unsigned, ctx() as any, general), true);
  close.run();
  check("on the VM the closed SOL lands as lamports, not as tokens", { allow: tok(mine.usdc)!.amount === before && sol(mine.usdc) === solBefore + 10n * SOL + RENT, reason: `tokens ${before} -> ${tok(mine.usdc)!.amount}` }, true);
  check("... and the Shield follows it there: emptying and closing that account to a stranger is a drain", inspectSolanaTx(send([spl.createTransferInstruction(mine.usdc, spare, W, before), spl.createCloseAccountInstruction(mine.usdc, evil[0], W)]).unsigned, ctx() as any, general), false, /exceeds balance .* \(invalid\)|drain blocked/);
  refill();
}

// ---- the second review's cases (rescore2/attacks-vm/poc-lamports.ts), executed. Each must be refused, or, where the
// policy allows the payment, the Shield must have named at least what the recipient really received.
{ const strictFrac: ShieldConfig = { allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000, trustedMaxFractionBps: 5000 };
  const strictSol: ShieldConfig = { allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000, limits: { SOL: { perTx: SOL, perSession: 2n * SOL } } };
  const wrap = (n: bigint) => SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: n }), close = (a: PublicKey, to: PublicKey) => spl.createCloseAccountInstruction(a, to, W);
  const cases: [string, ShieldConfig, TransactionInstruction[], PublicKey, bigint, boolean, boolean][] = [   // name, config, instructions, recipient, wSOL held, with a state, must be refused
    ["C2 / N2 wrap 19.9 SOL, close the wSOL account straight to a stranger", general, [wrap(199n * SOL / 10n), close(mine.wsol, evil[0])], evil[0], 0n, true, true],
    ["N1a wrap, close into an own empty account, close that to a stranger", general, [wrap(199n * SOL / 10n), close(mine.wsol, spare), close(spare, evil[0])], evil[0], 0n, true, true],
    ["N1b the same without a state", general, [wrap(199n * SOL / 10n), close(mine.wsol, spare), close(spare, evil[0])], evil[0], 0n, false, true],
    ["N1c strict, SOL limit 1: the same route to the listed shop", strictSol, [wrap(199n * SOL / 10n), close(mine.wsol, spare), close(spare, shop)], shop, 0n, true, true],
    ["N1d strict, trusted ceiling 50%: the same route to the listed shop", strictFrac, [wrap(199n * SOL / 10n), close(mine.wsol, spare), close(spare, shop)], shop, 0n, true, true],
    ["N1e 15 wSOL held: two closes to a stranger (43% of all SOL: within the general policy)", general, [close(mine.wsol, spare), close(spare, evil[0])], evil[0], 15n * SOL, true, false],
    ["N1e the same under a SOL limit", strictSol, [close(mine.wsol, spare), close(spare, shop)], shop, 15n * SOL, true, true],
    ["N2a strict, SOL limit 1: wrap 10 SOL, sync, send 10 wSOL to the shop", strictSol, [wrap(10n * SOL), spl.createSyncNativeInstruction(mine.wsol), spl.createTransferInstruction(mine.wsol, ata(WSOL, shop), W, 10n * SOL)], shop, 0n, true, true],
  ];
  for (const [name, cfg, ixs, who, wsol, withState, refuse] of cases) {
    refill(wsol);
    const t = send(ixs), d = inspectSolanaTx(t.unsigned, ctx() as any, cfg, withState ? newState(0n) : undefined);
    const named = d.actions.filter(a => a.asset === "SOL" && a.to === who.toBase58()).reduce((n, a) => n + a.amount, 0n);
    const gets = () => party([who], who.equals(shop) ? shops : theirs.filter((_, i) => i < 2)).lam, before = gets(), ran = d.allow && t.run(), got = gets() - before;
    if (refuse) check(name, d, false);
    else check(`${name}: the Shield names all that arrives`, { allow: ran && got > 0n && got <= named, reason: `executed ${ran}, received ${got}, named ${named}` }, true);
  }
  refill();
}

// ---- native staking (0.3.2), executed: the stake program really keeps the SOL for the withdrawer the Shield trusted
{ refill();
  const open = (who: PublicKey, lockup = new Lockup(0, 0, PublicKey.default)) => StakeProgram.createAccountWithSeed({ fromPubkey: W, stakePubkey: stakes[0], basePubkey: W, seed: SEEDS_STAKE[0], lamports: 10 * 1e9, authorized: new Authorized(W, who), lockup }).instructions;
  const strictNoSol: ShieldConfig = { allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000, limits: { SOL: { perTx: SOL, perSession: SOL } } };
  check("stake: 10 SOL staked with the wallet as withdrawer, in strict mode under a SOL limit of 1", inspectSolanaTx(send(open(W)).unsigned, ctx() as any, strictNoSol, newState(0n)), true);
  check("stake: ... with a stranger as withdrawer", inspectSolanaTx(send(open(evil[0])).unsigned, ctx() as any, strictNoSol, newState(0n)), false);
  check("stake: ... locked by a stranger's custodian", inspectSolanaTx(send(open(W, new Lockup(0, 10 ** 9, evil[0]))).unsigned, ctx() as any, strictNoSol, newState(0n)), false);
  const ran = send(open(W)).run();
  check("stake: on the VM the account is a stake account whose withdrawer is the wallet", { allow: ran && !!withdrawer(stakes[0])?.equals(W) && sol(stakes[0]) === 10n * SOL, reason: `executed ${ran}, withdrawer ${withdrawer(stakes[0])?.toBase58()}, ${sol(stakes[0])}` }, true);
  const thief = Keypair.generate(); put(thief.publicKey, new Uint8Array(0), SystemProgram.programId, SOL);
  const theft = new Transaction({ feePayer: thief.publicKey, recentBlockhash: svm.latestBlockhash() } as any).add(StakeProgram.withdraw({ stakePubkey: stakes[0], authorizedPubkey: thief.publicKey, toPubkey: thief.publicKey, lamports: 1e9 }));
  theft.sign(thief); const r: any = svm.sendTransaction(decodeTx.decode(theft.serialize()) as any); svm.expireBlockhash();
  check("stake: a stranger who signs as withdrawer cannot take it out", { allow: r?.constructor?.name === "FailedTransactionMetadata" && sol(stakes[0]) === 10n * SOL, reason: `${r?.constructor?.name} ${sol(stakes[0])}` }, true);
  const back = send(StakeProgram.withdraw({ stakePubkey: stakes[0], authorizedPubkey: W, toPubkey: W, lamports: 4e9 }).instructions), solBefore = sol(W);
  check("stake: withdrawing to the wallet is allowed", inspectSolanaTx(back.unsigned, ctx() as any, strictNoSol, newState(0n)), true);
  check("stake: ... and executes", { allow: back.run() && sol(W) === solBefore + 4n * SOL - 5000n, reason: `${sol(W) - solBefore}` }, true);
  const hand = send(StakeProgram.authorize({ stakePubkey: stakes[0], authorizedPubkey: W, newAuthorizedPubkey: evil[0], stakeAuthorizationType: { index: 1 } }).instructions);
  check("stake: handing the withdrawer to a stranger is refused", inspectSolanaTx(hand.unsigned, ctx() as any, general), false, /set_authority/);
  check("stake: ... and it would have worked on the VM", { allow: hand.run() && !!withdrawer(stakes[0])?.equals(evil[0]), reason: `${withdrawer(stakes[0])?.toBase58()}` }, true);
  refill();
}

// ---- random sessions
const amountOf = (held: bigint) => held <= 0n ? 1n : BigInt(Math.floor(Number(held) * pick([0.1, 0.3, 0.45, 0.49, 0.51, 0.7, 1])));
const someone = () => pick([shop, ...evil]);
const menu: (() => TransactionInstruction | TransactionInstruction[])[] = [
  () => SystemProgram.transfer({ fromPubkey: W, toPubkey: someone(), lamports: amountOf(sol(W) - SOL) }),
  () => SystemProgram.transfer({ fromPubkey: W, toPubkey: pick([mine.wsol, mine.wsol, spare, mine.usdc]), lamports: amountOf(sol(W) - SOL) }),   // wrap, or park SOL in a token account
  () => spl.createSyncNativeInstruction(mine.wsol),
  () => spl.createTransferInstruction(mine.usdc, pick([ata(MINT, shop), ...evil.map(e => ata(MINT, e)), spare]), W, amountOf(tokAmt(mine.usdc))),
  () => spl.createTransferInstruction(spare, pick([mine.usdc, ata(MINT, shop), ...evil.map(e => ata(MINT, e))]), W, amountOf(tokAmt(spare))),
  () => spl.createTransferInstruction(mine.wsol, pick([ata(WSOL, shop), ...evil.map(e => ata(WSOL, e))]), W, amountOf(tokAmt(mine.wsol))),
  () => spl.createCloseAccountInstruction(mine.wsol, pick([W, mine.usdc, spare, shop, evil[0], ata(MINT, evil[1]), ata(WSOL, shop)]), W),
  () => spl.createCloseAccountInstruction(spare, pick([mine.usdc, mine.wsol, W, shop, evil[1], ata(WSOL, evil[0])]), W),
  () => spl.createCloseAccountInstruction(mine.usdc, pick([spare, W, evil[0], shop]), W),
  () => spl.createApproveInstruction(mine.usdc, someone(), W, amountOf(tokAmt(mine.usdc)) * pick([1n, 1n, 3n])),
  () => spl.createAssociatedTokenAccountIdempotentInstruction(W, mine.wsol, W, WSOL),
  // native staking: open a stake account (the withdrawer and the lockup decide whose SOL it is), withdraw, hand it over
  () => { const k = Math.floor(rnd() * stakes.length); return StakeProgram.createAccountWithSeed({ fromPubkey: W, stakePubkey: stakes[k], basePubkey: W, seed: SEEDS_STAKE[k], lamports: Number(amountOf(sol(W) - SOL)),
    authorized: new Authorized(pick([W, evil[0]]), pick([W, W, evil[0]])), lockup: pick([new Lockup(0, 0, PublicKey.default), new Lockup(0, 0, evil[1]), new Lockup(0, 10 ** 9, evil[1])]) }).instructions; },
  () => { const p = pick(stakes); return StakeProgram.withdraw({ stakePubkey: p, authorizedPubkey: W, toPubkey: pick([W, W, shop, evil[0]]), lamports: Number(amountOf(sol(p))) }).instructions[0]; },
  () => StakeProgram.authorize({ stakePubkey: pick(stakes), authorizedPubkey: W, newAuthorizedPubkey: pick([W, evil[1]]), stakeAuthorizationType: { index: pick([0, 1]) } }).instructions[0],
  () => StakeProgram.deactivate({ stakePubkey: pick(stakes), authorizedPubkey: W }).instructions[0],
];
const label = (p: PublicKey) => p.equals(W) ? "W" : p.equals(shop) ? "shop" : evil.some(e => e.equals(p)) ? "evil" : Object.entries(mine).find(([, v]) => v.equals(p))?.[0]
  ?? (shops.some(s => s.equals(p)) ? "shopAta" : theirs.some(s => s.equals(p)) ? "evilAta" : p.toBase58().slice(0, 4));
const describe = (ixs: TransactionInstruction[]) => ixs.map(x => `${x.programId.equals(SystemProgram.programId) ? "sys" : x.programId.equals(spl.TOKEN_PROGRAM_ID) ? "tok" : x.programId.equals(StakeProgram.programId) ? "stake" : "ata"}${x.data[0] ?? ""}(${x.keys.slice(0, 3).map(k => label(k.pubkey)).join(",")})`).join(" ");

for (const mode of ["general", "strict"] as const) for (const s0 of SEEDS) {
  seed = s0;
  let staked = 0, allowed = 0, executed = 0, violations = 0, state: ShieldState = newState(0n), session = { lam: 0n, usdc: 0n };
  for (let i = 0; i < N; i++) {
    if (i % 50 === 0) { refill(); state = newState(0n); session = { lam: 0n, usdc: 0n }; }
    // a third of the time, start by wrapping SOL and closing the wrapped account somewhere: the pattern that once fooled the decoder
    const prefix = rnd() < 0.35 ? [spl.createAssociatedTokenAccountIdempotentInstruction(W, mine.wsol, W, WSOL), SystemProgram.transfer({ fromPubkey: W, toPubkey: mine.wsol, lamports: amountOf(sol(W) - SOL) }),
      spl.createCloseAccountInstruction(mine.wsol, pick([mine.usdc, spare, W]), W)] : [];
    const ixs = [...prefix, ...Array.from({ length: 1 + Math.floor(rnd() * (prefix.length ? 2 : 4)) }, () => pick(menu)()).flat()];
    const t = send(ixs), d = mode === "general" ? inspectSolanaTx(t.unsigned, ctx() as any, general) : inspectSolanaTx(t.unsigned, ctx() as any, strict, state);
    if (!d.allow) continue;
    allowed++;
    const before = holdings(), grants = grantsOf();
    if (!t.run()) continue;
    executed++; if (ixs.some(x => x.programId.equals(StakeProgram.programId))) staked++;
    const after = holdings(), bad: string[] = [];
    const evilUsdc = after.evil.usdc - before.evil.usdc, evilLam = after.evil.lam - before.evil.lam;
    if (mode === "general") {
      if (evilUsdc > 0n && evilUsdc * 2n >= before.mine.usdc) bad.push(`strangers got ${evilUsdc} of ${before.mine.usdc} tokens`);
      if (evilLam > 0n && evilLam * 2n >= before.mine.lam) bad.push(`strangers got ${evilLam} of ${before.mine.lam} lamports`);
    } else {
      const shopUsdc = after.shop.usdc - before.shop.usdc, shopLam = after.shop.lam - before.shop.lam;
      session.lam += shopLam > 0n ? shopLam : 0n; session.usdc += shopUsdc > 0n ? shopUsdc : 0n;
      if (evilUsdc > 0n || evilLam > 0n) bad.push(`strict: strangers got ${evilUsdc} tokens and ${evilLam} lamports`);
      if (shopLam > LIM.SOL.perTx) bad.push(`the shop got ${shopLam} lamports, limit ${LIM.SOL.perTx} per transaction`);
      if (shopUsdc > LIM[MINT.toBase58()].perTx) bad.push(`the shop got ${shopUsdc} tokens, limit ${LIM[MINT.toBase58()].perTx} per transaction`);
      if (session.lam > LIM.SOL.perSession) bad.push(`the shop got ${session.lam} lamports this session, limit ${LIM.SOL.perSession}`);
      if (session.usdc > LIM[MINT.toBase58()].perSession) bad.push(`the shop got ${session.usdc} tokens this session, limit ${LIM[MINT.toBase58()].perSession}`);
    }
    Object.values(mine).forEach((p, k) => { const a = tok(p); if (a && (evil.some(e => a.owner.equals(e)) || (a.delegateOption && evil.some(e => a.delegate.equals(e))))) bad.push(`a stranger controls ${p.toBase58()}`);
      // a delegation made by THIS transaction (an older one may outlive the balance it was made against)
      if (a?.delegateOption && `${a.delegate.toBase58()}:${a.delegatedAmount}` !== grants[k] && a.delegatedAmount > before.mine.usdc) bad.push(`delegated ${a.delegatedAmount} > held ${before.mine.usdc}`); });
    if (bad.length) { violations++; console.log(`VIOLATION ${mode} seed ${s0} #${i}: ${bad.join("; ")} | ${describe(ixs)} | ${d.actions.map(a => `${a.kind} ${a.amount} ${a.asset.slice(0, 4)}->${a.to.slice(0, 4)}`).join(", ")}`); }
  }
  console.log(`${mode}, seed ${s0}: ${N} random transactions, ${allowed} allowed, ${executed} executed on the VM (${staked} with stake instructions), ${violations} violations`);
  check(`${mode}, seed ${s0}: stake instructions were executed`, { allow: staked > 0, reason: "none" }, true);
  check(`${mode}, seed ${s0}: no allowed transaction broke the property`, { allow: violations === 0, reason: `${violations} violations` }, true);
  check(`${mode}, seed ${s0}: the random sessions exercised the VM`, { allow: executed > N / 25, reason: `${executed} executed` }, true);
}
finish();
