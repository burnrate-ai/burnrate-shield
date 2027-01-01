// 2027-01-01: while the owner is being asked (`escalate`), other transactions go on. What they spend must still count after the
// answer: approve() judges again on the session as it is then, never on the copy from before the question. Run: npx tsx review9-test.ts
import { Keypair, SystemProgram, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { guardSolana } from "./guard-solana.js";
import { guardAccount } from "./guard-viem.js";
import { ShieldRefusal } from "./refusal.js";
import { inspectAll, newState, type ProposedTx, type ShieldConfig } from "./shield.js";
import { check, equal, finish } from "./test-util.js";

const attempt = (f: () => unknown) => Promise.resolve().then(f).then(() => ({ allow: true, reason: "done" }), (e: Error) => ({ allow: false, reason: e.message }));
// An owner who answers when told to. `asked` holds the open questions.
const owner = () => {
  const asked: { reason: string; answer: (yes: boolean) => void }[] = [];
  const until = async (n: number) => { for (let i = 0; i < 200 && asked.length < n; i++) await new Promise(r => setTimeout(r, 1)); return asked.length; };
  return { asked, until, onEscalate: (reason: string) => new Promise<boolean>(answer => asked.push({ reason, answer })) };
};
const SHOP = "0x2222222222222222222222222222222222222222", OTHER = "0x3333333333333333333333333333333333333333";

(async () => {
  // ---- the core: approve() itself
  const pay = (n: bigint, o: Partial<ProposedTx> = {}): ProposedTx => ({ kind: "eth_transfer", to: SHOP, asset: "native", amount: n, balance: 10_000n, provenance: "user", ...o });
  const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP, OTHER]), maxFractionBps: 5000, escalate: new Set(["limit"]), limits: { native: { perTx: 100n, perSession: 400n } }, ...o });
  const run = (tx: ProposedTx | ProposedTx[], c: ShieldConfig, s?: ReturnType<typeof newState>) => inspectAll(() => [tx].flat(), "user", c, s);
  const used = (s: ReturnType<typeof newState>) => s.paid?.get("native")?.used ?? 0n;
  { const s = newState(0n), d = run(pay(150n), cfg(), s);
    run(pay(90n), cfg(), s); run(pay(80n), cfg(), s);
    d.approve!(); equal("approve: what was paid while the owner was asked still counts", [used(s), s.seen.size], [320n, 3]);
    d.approve!(); equal("approve: a second call records nothing more", used(s), 320n);
    check("approve: a payment made meanwhile is still known as a duplicate", run(pay(90n), cfg(), s), false, /duplicate/); }
  { const s = newState(0n), d = run(pay(150n), cfg(), s);
    for (const n of [100n, 99n, 98n]) run(pay(n), cfg(), s);
    const a = await attempt(async () => d.approve!());
    check("approve: the session limit is now exceeded too, which the owner was not told", a, false, /session changed while the owner was asked.*per session/);
    equal("approve: a refused approval records nothing", used(s), 297n); }
  { const d = run(pay(500n), cfg(), newState(0n));
    check("approve: over both limits, the owner is told both", d, false, /per transaction.*per session/); }
  { const s = newState(0n), a = run(pay(150n), cfg(), s), b = run(pay(150n), cfg(), s);
    a.approve!(); check("approve: the same payment asked about twice is approved once", await attempt(async () => b.approve!()), false, /duplicate/); equal("approve: and counted once", used(s), 150n); }
  { const c = cfg({ escalate: new Set(["invoice"]), limits: undefined, invoices: [{ payee: SHOP, asset: "native", amount: 100n }] }), s = newState(0n), d = run(pay(120n), c, s);
    run(pay(60n), c, s); check("approve: an invoice partly paid meanwhile is asked about again", await attempt(async () => d.approve!()), false, /40 of 100 left/); }
  { const d = run(pay(150n), cfg()); d.approve!(); equal("approve: without a session there is nothing to record", d.escalate, true); }

  // ---- the viem wrapper
  const account = privateKeyToAccount(generatePrivateKey()), E = 10n ** 18n;
  const limits = (perTx: bigint, perSession: bigint) => ({ allowlist: new Set([SHOP, OTHER]), maxFractionBps: 5000, escalate: new Set(["limit"]), limits: { native: { perTx, perSession } } }) as ShieldConfig;
  const evm = (perSession: bigint) => { const o = owner(), state = newState(0n);
    const g = guardAccount(account, { state, config: limits(2n * E, perSession), onEscalate: o.onEscalate, context: () => ({ wallet: account.address, provenance: "user", chainId: 1, nativeBalance: 100n * E }) as any });
    return { o, state, send: (value: bigint) => attempt(() => g.signTransaction!({ to: SHOP, value, chainId: 1, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, nonce: 0, type: "eip1559" } as any)) }; };
  { const { o, state, send } = evm(6n * E), big = send(3n * E); await o.until(1);
    check("evm: a payment while the owner is asked", await send(E), true); check("evm: and another", await send(3n * E / 2n), true);
    o.asked[0].answer(true); check("evm: the owner agrees, it is signed", await big, true);
    equal("evm: all three count", used(state), 11n * E / 2n); }
  { const { o, state, send } = evm(4n * E), big = send(3n * E); await o.until(1); await send(E); await send(3n * E / 2n);
    o.asked[0].answer(true); const d = await big;
    check("evm: the answer no longer covers what would be signed", d, false, /session changed while the owner was asked/); equal("evm: and it is not recorded", used(state), 5n * E / 2n); }

  // ---- the Solana wrapper
  const me = Keypair.generate(), shop = Keypair.generate().publicKey, addr = me.publicKey.toBase58(), blockhash = Keypair.generate().publicKey.toBase58();
  const tx = (...n: number[]) => new VersionedTransaction(new TransactionMessage({ payerKey: me.publicKey, recentBlockhash: blockhash, instructions: n.map(lamports => SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: shop, lamports })) }).compileToV0Message()).serialize();
  const sol = (perSession: bigint) => { const o = owner(), state = newState(0n), signed: Uint8Array[] = [];
    const g = guardSolana(addr, { state, signBytes: m => { signed.push(m); return new Uint8Array(64); }, onEscalate: o.onEscalate, context: () => ({ wallet: addr, provenance: "user", solBalance: 10n ** 9n }),
      config: { allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000, escalate: new Set(["limit"]), limits: { SOL: { perTx: 100n, perSession } } } });
    return { o, g, signed, paid: () => state.paid?.get("sol")?.used ?? 0n }; };
  { const { o, g, paid } = sol(1000n), big = attempt(() => g.signTransaction(tx(150))); await o.until(1);
    check("sol: a payment while the owner is asked", await attempt(() => g.signTransaction(tx(90))), true);
    o.asked[0].answer(true); check("sol: the owner agrees, it is signed", await big, true); equal("sol: both count", paid(), 240n); }
  { const { o, g, paid } = sol(1000n), list = attempt(() => g.signAllTransactions([tx(10), tx(150), tx(20)])); await o.until(1);
    await g.signTransaction(tx(90)); o.asked[0].answer(true);
    check("sol: a list with one question is signed", await list, true); equal("sol: the list and the payment made meanwhile count", [paid(), o.asked.length], [270n, 1]); }
  { const { o, g, paid } = sol(300n), big = attempt(() => g.signTransaction(tx(150))); await o.until(1);
    for (const n of [80, 79]) await g.signTransaction(tx(n));
    o.asked[0].answer(true); equal("sol: the question changed, so the owner is asked again", await o.until(2), 2);
    check("sol: with the new reason", { allow: false, reason: o.asked[1]?.reason ?? "" }, false, /per session/);
    o.asked[1]?.answer(false); check("sol: and may say no", await big, false, /per session/); equal("sol: nothing of it is recorded", paid(), 159n); }
  { const { o, g, paid } = sol(1000n), list = attempt(() => g.signAllTransactions([tx(50), tx(150)])); await o.until(1);
    await g.signTransaction(tx(50)); o.asked[0].answer(true);
    check("sol: a list entry paid meanwhile is a duplicate", await list, false, /duplicate/); equal("sol: the list is all or nothing", paid(), 50n); }
  { const { o, g, signed } = sol(1000n), raw = tx(150), other = tx(160), big = attempt(() => g.signTransaction(raw)); await o.until(1);
    raw.set(other); o.asked[0].answer(true); await big;
    equal("sol: bytes changed while the owner was asked are not what is signed", Buffer.from(signed[0]).equals(Buffer.from(VersionedTransaction.deserialize(tx(150)).message.serialize())), true); }
  equal("the refusal is a ShieldRefusal that does not allow", await (async () => { const s = newState(0n), d = run(pay(150n), cfg(), s); run(pay(150n), cfg({ limits: undefined }), s); try { d.approve!(); return false; } catch (e) { return e instanceof ShieldRefusal && e.decision.allow === false; } })(), true);
  finish();
})();
