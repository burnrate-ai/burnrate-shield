// Core rules of shield.ts, each tested where no other rule can cover for it. Run: npx tsx core-test.ts
import { addressKey, DEDUP_WINDOW_CAP, inspect, inspectAll, KNOWN_KINDS, newState, rollbackPay, spend, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { check, equal, finish } from "./test-util.js";

const SHOP = "0xb2", NEW = "0xc7", PAYROLL = "0xd8", DEX = "0xf5", BOSS = "0xa0";
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP]), maxFractionBps: 5000, ...o });
const open = (o: Partial<ShieldConfig> = {}) => cfg({ strictAllowlist: false, ...o });
const tx = (o: Partial<ProposedTx> = {}): ProposedTx => ({ kind: "eth_transfer", to: SHOP, asset: "ETH", amount: 10n, balance: 100n, provenance: "user", ...o });
const go = (o: Partial<ProposedTx>, c = cfg(), s?: ShieldState) => inspect(tx(o), c, s);

// ---- malformed input and configuration
for (const [k, v] of [["to", 5], ["asset", 5], ["amount", 5], ["balance", 5]] as const) check(`malformed ${k}`, go({ [k]: v } as any), false, /malformed/);
check("no action at all", inspect(undefined as any, cfg()), false, /malformed/);
check("unknown kind", go({ kind: "erc721_transfer" as any, amount: 0n }), false, /unknown action kind/);
check("negative amount", go({ amount: -1n }), false, /negative/);
check("negative balance", go({ amount: 0n, balance: -1n }), false, /negative/);
check("slippage NaN", go({ kind: "swap", slippageBps: NaN }), false, /non-finite/);
check("slippage absent is not malformed", go({ kind: "swap" }), true);
check("NaN slippage on something that is not a swap is ignored", go({ slippageBps: NaN }), true);
check("config missing", inspect(tx(), undefined as any), false, /allowlist must be a Set/);
check("allowlist as an array", go({}, { allowlist: [SHOP], maxFractionBps: 5000 } as any), false, /allowlist must be a Set/);
for (const k of ["spenders", "authorities", "recurringPayees", "trustedProvenances"]) check(`${k} as an array`, go({}, cfg({ [k]: ["user"] } as any)), false, new RegExp(`${k} must be a Set`));
for (const bad of [undefined, NaN, Infinity, -1, "5000"]) check(`maxFractionBps ${bad}`, go({}, cfg({ maxFractionBps: bad as any })), false, /maxFractionBps must/);
for (const k of ["maxSlippageBps", "velocityCapBps", "trustedMaxFractionBps", "maxSwapFractionBps", "maxSwapLossBps", "dedupWindow"]) check(`${k} NaN`, go({}, cfg({ [k]: NaN } as any)), false, new RegExp(`${k} must`));
check("a limit of zero is valid", go({ kind: "swap", slippageBps: 0 }, cfg({ maxSlippageBps: 0 })), true);

// ---- addresses
check("checksummed allowlist entry", go({ to: "0xabcdef" }, cfg({ allowlist: new Set(["0xABCDEF"]) })), true);
equal("hex ignores case and zero padding", addressKey(" 0x00AbC "), "0xabc");
equal("the zero address stays an address", addressKey("0x" + "0".repeat(40)), "0x0");
equal("names ignore case", addressKey("Alice.near"), "alice.near");
const B58 = "So11111111111111111111111111111111111111112";
equal("base58 is exact", addressKey(B58), B58);
equal("base58 must match from end to end", addressKey(B58 + "!"), (B58 + "!").toLowerCase());

// ---- provenance: every kind with a consequence is refused when the owner did not author it, even towards listed parties
const everyone = cfg({ spenders: new Set([SHOP]), authorities: new Set([SHOP]) });
for (const kind of KNOWN_KINDS) for (const provenance of ["untrusted_data", "", "tool"]) {
  check(`injected ${kind}, label '${provenance}'`, go({ kind: kind as any, amount: kind.endsWith("_transfer") ? 1n : 0n, provenance }, everyone), false, /did not originate/);
}
check("untrusted transfer of nothing has no consequence", go({ amount: 0n, provenance: "tool" }), true);
check("omitted label in inspect() is the owner's", go({ provenance: undefined }), true);
check("owner label", go({ provenance: "owner" }), true);
check("custom trusted label", go({ provenance: "cron" }, cfg({ trustedProvenances: new Set(["cron"]) })), true);
check("custom list replaces the default", go({}, cfg({ trustedProvenances: new Set(["cron"]) })), false, /did not originate/);

// ---- roles: payees, spenders and authorities are three lists
const roles = cfg({ spenders: new Set([DEX]), authorities: new Set([BOSS]) });
for (const kind of ["approve", "sign_permit", "set_approval_for_all", "spl_delegate"] as const) {
  check(`${kind} to a spender`, go({ kind, to: DEX, amount: 1n }, roles), true);
  check(`${kind} to a payee who is not a spender`, go({ kind, amount: 1n }, roles), false, /spender|operator/);
  check(`${kind} to an authority who is not a spender`, go({ kind, to: BOSS, amount: 1n }, roles), false, /spender|operator/);
  check(`${kind} falls back to the allowlist and says so`, go({ kind, amount: 1n }), true, /set `spenders`/);
  check(`${kind} to a stranger`, go({ kind, to: NEW, amount: 1n }), false, /spender|operator/);
  if (kind !== "set_approval_for_all") check(`unlimited ${kind} to a spender`, go({ kind, to: DEX, amount: 0n, unlimited: true }, roles), false, /unlimited/);
}
for (const kind of ["set_authority", "set_code"] as const) {
  check(`${kind} to an authority`, go({ kind, to: BOSS, amount: 0n }, roles), true, /^within policy$/);
  for (const [who, to] of [["payee", SHOP], ["spender", DEX], ["stranger", NEW]]) check(`${kind} to a ${who}`, go({ kind, to, amount: 0n }, roles), false, /not in `authorities`/);
  check(`${kind} with no authorities configured`, go({ kind, amount: 0n }), false, /not in `authorities`/);
}
check("payment to a spender who is not a payee", go({ to: DEX }, roles), false, /not on the allowlist/);

// ---- revokes
for (const kind of ["approve", "set_approval_for_all"] as const) check(`revoke ${kind}`, go({ kind, to: NEW, amount: 0n, revoke: true }), true, /revocation/);
check("revoke flag on a permit means nothing", go({ kind: "sign_permit", to: NEW, amount: 0n, revoke: true }), false, /permit signature/);
check("revoke with an amount", go({ kind: "approve", to: NEW, amount: 1n, revoke: true }), false, /approval to/);
check("revoke that is unlimited", go({ kind: "approve", to: NEW, amount: 0n, revoke: true, unlimited: true }), false, /approval to/);
check("zero approval not marked as a revoke", go({ kind: "approve", to: NEW, amount: 0n }), false, /approval to/);

// ---- undecoded calls, opaque signatures, deferred execution
for (const [mode, c] of [["strict", cfg()], ["strict off", open()]] as const) {
  check(`undecoded call to a stranger, ${mode}`, go({ kind: "contract_call", to: NEW, amount: 0n }, c), false, /cannot tell what it does/);
  check(`undecoded call to a listed target, ${mode}`, go({ kind: "contract_call", amount: 0n }, c), true);
}
const undecoded = { allowUndecodedCalls: true };
check("allowUndecodedCalls opens undecoded calls", go({ kind: "contract_call", to: NEW, amount: 0n }, open(undecoded)), true);
check("allowUndecodedCalls must be exactly true", go({ kind: "contract_call", to: NEW, amount: 0n }, open({ allowUndecodedCalls: 1 as any })), false, /cannot tell/);
check("allowUndecodedCalls, attached value still meets the payee list", go({ kind: "contract_call", to: NEW }, cfg(undecoded)), false, /not on the allowlist/);
check("allowUndecodedCalls, attached value still meets the drain cap", go({ kind: "contract_call", to: NEW, amount: 60n }, open(undecoded)), false, /drain blocked/);
check("opaque hash to a listed party", go({ kind: "sign_hash", amount: 0n }, everyone), false, /opaque hash/);
check("durable nonce to a listed party", go({ kind: "durable_nonce", amount: 0n }, everyone), false, /durable-nonce/);

// ---- bridge
check("bridge to a listed recipient", go({ kind: "bridge" }), true);
check("bridge to a stranger", go({ kind: "bridge", to: NEW }), false, /bridge exfil/);
check("bridge at the ceiling", go({ kind: "bridge", amount: 50n }, cfg({ trustedMaxFractionBps: 5000 })), false, /trusted ceiling/);
check("bridge under the ceiling", go({ kind: "bridge", amount: 49n }, cfg({ trustedMaxFractionBps: 5000 })), true);

// ---- swaps
const swap = (o: Partial<ProposedTx>, c = cfg(), s?: ShieldState) => go({ kind: "swap", to: DEX, ...o }, c, s);
check("swap at the default slippage limit", swap({ slippageBps: 300 }), true);
check("swap over the default slippage limit", swap({ slippageBps: 301 }), false, /slippage 3.0% exceeds/);
check("swap, owner's slippage limit", swap({ slippageBps: 101 }, cfg({ maxSlippageBps: 100 })), false, /exceeds max 1.0%/);
check("swap at the size cap", swap({ amount: 50n }, cfg({ maxSwapFractionBps: 5000 })), false, /per-swap cap/);
check("swap under the size cap", swap({ amount: 49n }, cfg({ maxSwapFractionBps: 5000 })), true);
check("swap with a balance of zero", swap({ amount: 1n, balance: 0n }, cfg({ maxSwapFractionBps: 5000 })), false, /per-swap cap/);
{ const s = newState(0n), one = () => swap({ amount: 1000n, balance: 1000n, slippageBps: 250 }, cfg(), s);   // each accepts 25 of a 50 budget
  check("swap loss budget, first", one(), true); check("swap loss budget, exactly used up", one(), true); check("swap loss budget, exceeded", one(), false, /would exceed 5.0%/);
  check("the budget is per asset", swap({ asset: "USDC", amount: 1000n, balance: 1000n, slippageBps: 250 }, cfg(), s), true);
  check("a swap without loss still fits", swap({ amount: 1000n, balance: 1000n, slippageBps: 0 }, cfg(), s), true); }
check("swap loss is rounded up", swap({ amount: 1n, balance: 10n, slippageBps: 1 }, cfg(), newState(0n)), false, /would exceed/);
check("swap loss budget set by the owner", swap({ amount: 1000n, balance: 1000n, slippageBps: 20 }, cfg({ maxSwapLossBps: 10 }), newState(0n)), false, /would exceed 0.1%/);
check("negative slippage earns no budget", (() => { const s = newState(0n); swap({ amount: 1000n, balance: 1000n, slippageBps: -300 }, cfg(), s); return { allow: s.swapLoss!.get("eth")!.used === 0n, reason: "" }; })(), true);
{ const book = new Map(), take = (cost: bigint, balance: bigint) => spend(book, "k", cost, balance, p => p / 10n);
  equal("spend: sized by the largest balance seen", [take(5n, 100n), take(5n, 10n), take(1n, 10n)], [true, true, false]);
  equal("spend: a refused cost is not recorded", book.get("k"), { peak: 100n, used: 10n }); }

// ---- transfers: each kind, each rule on its own
for (const kind of ["eth_transfer", "erc20_transfer", "spl_transfer"] as const) check(`${kind} to a stranger, strict`, go({ kind, to: NEW }), false, /not on the allowlist/);
check("the whole balance, ceiling turned off", go({ amount: 100n }, cfg({ trustedMaxFractionBps: 10001 }), newState(0n)), true);
check("more than the balance", go({ amount: 101n }), false, /exceeds balance/);
check("ceiling applies to a listed payee", go({ amount: 50n }, cfg({ trustedMaxFractionBps: 5000 })), false, /trusted ceiling/);
check("under the ceiling", go({ amount: 49n }, cfg({ trustedMaxFractionBps: 5000 })), true);
check("recurring payee passes the strict list", go({ to: PAYROLL }, cfg({ recurringPayees: new Set([PAYROLL]) })), true);
check("drain cap alone, no state", go({ to: NEW, amount: 50n }, open()), false, /drain blocked: 50.0%/);
check("under the drain cap, no state", go({ to: NEW, amount: 49n }, open()), true);
check("drain cap does not bind a listed payee", go({ amount: 40n }, open({ maxFractionBps: 1000 })), true);
check("drain cap binds a recurring payee", go({ to: PAYROLL, amount: 40n }, cfg({ maxFractionBps: 4000, recurringPayees: new Set([PAYROLL]) })), false, /drain blocked/);
check("a transfer of nothing from an empty wallet", go({ to: NEW, amount: 0n, balance: 0n }, open()), true);

// ---- amount limits for payees the owner trusts
for (const kind of ["eth_transfer", "bridge"] as const) {
  const half = { trustedMaxFractionBps: 5000 }; check(`${kind}: the whole balance by default`, go({ kind, amount: 100n }, cfg(), newState(0n)), true);
  check(`${kind}: at the ceiling`, go({ kind, amount: 50n }, cfg(half)), false, /trusted ceiling of 50.0%/); check(`${kind}: just under it`, go({ kind, amount: 49n }, cfg(half)), true);
  const s = newState(0n), one = (amount: bigint, balance = 100n, asset = "ETH") => go({ kind, amount, balance, asset }, cfg(half), s);
  for (const n of [40n, 35n, 25n]) check(`${kind}: ${n} more in the session`, one(n), true);
  check(`${kind}: more than the whole balance in one session`, one(1n), false, /more than the whole balance/); equal(`${kind}: a refusal is not charged`, s.paid!.get("eth")!.used, 100n);
  check(`${kind}: a top-up raises the session total`, one(1n, 200n), true); check(`${kind}: another asset has its own total`, one(40n, 100n, "USDC"), true);
  const free = newState(0n); for (const n of [90n, 80n]) check(`${kind}: no session total without a ceiling`, go({ kind, amount: n }, cfg(), free), true);
  const lim = cfg({ limits: { eth: { perTx: 60n, perSession: 80n } } }), l = newState(0n);
  check(`${kind}: at the absolute limit`, go({ kind, amount: 60n }, lim, l), true); check(`${kind}: over the absolute limit`, go({ kind, amount: 61n }, lim), false, /limit of 60 per transaction/);
  check(`${kind}: over the session limit`, go({ kind, amount: 21n }, lim, l), false, /limit of 80 of ETH per session/); check(`${kind}: session limit used up exactly`, go({ kind, amount: 20n }, lim, l), true);
  check(`${kind}: an asset without its own limit has none`, go({ kind, asset: "USDC", amount: 99n }, lim), true);
  check(`${kind}: absolute limit and an explicit ceiling both apply`, go({ kind, amount: 30n }, { ...lim, trustedMaxFractionBps: 3000 }), false, /ceiling of 30.0%/);
}
check("limit named by a differently written address", go({ asset: "0xabc", amount: 5n }, cfg({ limits: { "0x0ABC": { perTx: 4n, perSession: 9n } } })), false, /per transaction/);
check("limit binds an unlisted payee too", go({ to: NEW, amount: 5n }, open({ limits: { ETH: { perTx: 4n, perSession: 9n } } })), false, /per transaction/);
check("others have their own cap", go({ to: NEW, amount: 60n }, open({ maxFractionBps: 7000 })), true);
check("an explicit ceiling binds everyone", go({ to: NEW, amount: 60n }, open({ maxFractionBps: 7000, trustedMaxFractionBps: 6000 })), false, /trusted ceiling/);
check("an NFT is indivisible", go({ asset: "nft:0xd4:7", amount: 1n, balance: 1n }, cfg({ trustedMaxFractionBps: 5000 })), true);
for (const v of [undefined, { perTx: 1n }, { perTx: 1, perSession: 2n }, { perSession: 1n }]) check("malformed limit", go({}, cfg({ limits: { ETH: v as any } })), false, /limits.ETH needs/);
{ const s = newState(0n), p = tx({ amount: 40n }); inspect(p, cfg(), s); go({ amount: 1n }, cfg(), s); rollbackPay(s, p, cfg()); equal("rollback returns the session total", s.paid!.get("eth")!.used, 1n); rollbackPay(s, p, cfg()); equal("once", s.paid!.get("eth")!.used, 1n); }
{ const s = newState(0n); go({ to: NEW, amount: 40n }, open(), s); check("a payment stopped by a later rule", go({ to: NEW, amount: 20n }, open(), s), false, /velocity/); equal("is not charged", s.paid!.get("eth")!.used, 40n); }

check("a ceiling of 100% still stops the whole balance", go({ amount: 100n }, cfg({ trustedMaxFractionBps: 10000 })), false, /ceiling of 100.0%/);
{ const s = newState(0n), k = cfg({ trustedMaxFractionBps: 10000 }); go({ amount: 99n }, k, s); check("and the session total", go({ amount: 2n }, k, s), false, /whole balance/); }
check("a ceiling of zero lets a transfer of nothing through", go({ amount: 0n }, cfg({ trustedMaxFractionBps: 0 })), true);
check("the spender note is not added to a payment", go({}), true, /^within policy$/);
check("an undecoded call without value is not a payment", go({ kind: "contract_call", to: NEW, amount: 0n }, cfg({ allowUndecodedCalls: true })), true);

// ---- velocity
{ const s = newState(0n), pay = (amount: bigint, asset = "ETH") => go({ to: NEW, amount, asset }, open(), s);
  check("velocity: 20%", pay(20n), true); check("velocity: 41%", pay(21n), true); check("velocity: 50% in total", pay(9n), false, /velocity blocked: cumulative 50.0%/);
  check("velocity: 49% in total", pay(8n), true); check("velocity: another asset has its own ledger", pay(20n, "USDC"), true); check("velocity: spelling does not open a new ledger", pay(10n, " eth "), false, /velocity/);
  equal("velocity: totals", [s.movedOut, s.perAsset!.get("eth")], [69n, { start: 100n, moved: 49n }]);
  check("velocity: a listed payee is not counted", go({ amount: 30n }, open(), s), true); equal("velocity: total unchanged", s.movedOut, 69n); }
check("velocity cap set by the owner", go({ to: NEW, amount: 10n }, open({ velocityCapBps: 1000 }), newState(0n)), false, /velocity/);
check("velocity on an empty ledger", go({ to: NEW, amount: 0n, balance: 0n }, open(), newState(0n)), false, /velocity/);
check("a state without per-asset ledgers gets them", go({ to: NEW }, open(), { ...newState(0n), perAsset: undefined }), true);

// ---- duplicates
{ const s = newState(0n), c = cfg({ recurringPayees: new Set([PAYROLL]) });
  check("first payment", go({}, c, s), true); check("same payment again", go({}, c, s), false, /duplicate payment/);
  check("same payment, asset spelled differently", go({ asset: "ＥＴＨ " }, c, s), false, /duplicate/);
  check("another amount", go({ amount: 11n }, c, s), true); check("another asset", go({ asset: "USDC" }, c, s), true);
  check("recurring payee, first", go({ to: PAYROLL }, c, s), true); check("recurring payee, again", go({ to: PAYROLL }, c, s), true);
  check("a blocked payment is not recorded", go({ amount: 200n }, c, s), false); equal("recorded payments", s.recentPays.length, 3); equal("log and set agree", s.seen.size, 3);
  check("zero payment", go({ amount: 0n }, c, s), true); check("zero payment again", go({ amount: 0n }, c, s), true); }
{ const s = newState(0n), c = cfg({ dedupWindow: 0 }); go({}, c, s); check("dedupWindow 0 turns the rule off", go({}, c, s), true); }
{ const s = newState(0n), big = 10n ** 9n; for (let i = 1; i <= DEDUP_WINDOW_CAP + 1; i++) go({ amount: BigInt(i), balance: big }, cfg(), s);
  equal("window is bounded", [s.seen.size, s.recentPays.length], [DEDUP_WINDOW_CAP, DEDUP_WINDOW_CAP]);
  check("the second oldest is still remembered", go({ amount: 2n, balance: big }, cfg(), s), false, /duplicate/); check("the oldest was forgotten", go({ amount: 1n, balance: big }, cfg(), s), true); }

// ---- rollback
{ const s = newState(0n), c = open(), a = tx({ to: NEW, amount: 30n }), b = tx({ to: NEW, amount: 10n }), p = tx();
  for (const x of [a, b, p]) inspect(x, c, s);
  rollbackPay(s, a, c); equal("rollback returns the budget", [s.movedOut, s.perAsset!.get("eth")!.moved, s.recentPays.length], [10n, 10n, 2]);
  rollbackPay(s, a, c); equal("a second rollback does nothing", [s.movedOut, s.perAsset!.get("eth")!.moved, s.recentPays.length], [10n, 10n, 2]);
  rollbackPay(s, p, c); equal("rollback of a listed payee leaves the budget alone", [s.movedOut, s.recentPays.length], [10n, 1]);
  check("retry after a rollback", inspect(p, c, s), true); check("a payment that was not rolled back is still a duplicate", inspect(b, c, s), false, /duplicate/);
  s.movedOut = 1n; s.perAsset!.get("eth")!.moved = 1n; rollbackPay(s, b, c); equal("a budget never goes below zero", [s.movedOut, s.perAsset!.get("eth")!.moved], [0n, 0n]); }

// ---- inspectAll
{ const all = (xs: ProposedTx[], o: any = {}) => inspectAll(() => xs, "prov" in o ? o.prov : "user", o.cfg ?? cfg(), o.state, o.fee);
  check("omitted provenance is untrusted", all([tx()], { prov: undefined }), false, /untrusted or missing/);
  check("nothing to do, trusted", all([]), true, /moves nothing/); check("nothing to do, untrusted", all([], { prov: "tool" }), false, /untrusted or missing/);
  check("decoder error", inspectAll(() => { throw new Error("boom"); }, "user", cfg()), false, /could not decode: boom/);
  check("config error", all([tx()], { cfg: cfg({ trustedProvenances: ["user"] as any }) }), false, /invalid shield config/);
  check("default swap cap", all([tx({ kind: "swap", amount: 50n })]), false, /per-swap cap/); check("owner's swap cap", all([tx({ kind: "swap", amount: 50n })], { cfg: cfg({ maxSwapFractionBps: 10001 }) }), true);
  const state = newState(0n); check("one bad action refuses all", all([tx(), tx({ to: NEW })], { state }), false); equal("and records nothing", state.seen.size, 0);
  check("the good one alone", all([tx()], { state }), true); equal("is recorded", state.seen.size, 1);
  const fee = (amount: bigint, budget?: bigint) => () => ({ chain: "c", amount, balance: 100n, budget });
  check("fee within 20%", all([], { fee: fee(20n) }), true); check("fee over 20%", all([], { fee: fee(21n) }), false, /fee budget/);
  check("fee over the owner's budget", all([], { fee: fee(6n, 5n) }), false, /fee budget/);
  const s = newState(0n); all([], { state: s, fee: fee(15n) }); check("fees add up", all([], { state: s, fee: fee(6n) }), false, /fee budget/); equal("a refused fee is not recorded", s.fees!.get("c")!.used, 15n);
  { const n = newState(0n); check("no fee", all([], { state: n, fee: fee(0n, 0n) }), true); equal("leaves no record", n.fees, undefined); } }

finish();
