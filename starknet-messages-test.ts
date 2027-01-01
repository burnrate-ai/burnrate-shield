// Starknet adapter 0.4.1: messages that hand the account's power to someone else, honest and hostile. Outside executions
// (SNIP-9 v1 and v2) and session keys (Argent, Braavos). Offline. The hashes are checked against mainnet signatures and
// events in starknet-corpus-test.ts; here the type hashes SNIP-9 prints are pinned and the rules are tested.
import { poseidonHashMany } from "@scure/starknet";
import { newState, type ShieldConfig, type ShieldState } from "./shield.js";
import { check, equal, finish } from "./test-util.js";
import {
  ANY_CALLER, argentSessionHash, braavosSessionHash, decodeOutsideExecution, ETH, inspectStarknetArgentSession, inspectStarknetArgentSessionInvoke, inspectStarknetBraavosSession,
  inspectStarknetBraavosSessionInvoke, inspectStarknetInvoke, inspectStarknetOutsideExecution, outsideExecutionHash, STRK,
  type ArgentSession, type BraavosSession, type StarknetOutsideContext, type StarknetOutsideRequest, type StarknetSessionContext, type StarknetTxContext,
} from "./starknet-adapter.js";
import { CHAIN_IDS, hex, invokeHash, maxFeeOf, selector, type StarknetInvoke } from "./starknet-hash.js";
import { braavosMethodGuid, byteArrayHash, merkleRoot, shortString, TYPE } from "./starknet-snip12.js";

const ACC = "0x3a11ce" + "0".repeat(56) + "1";
const USDC = "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const SHOP = "0x5409", THIEF = "0x7e1f", GAME = "0x6a3e", RELAYER = "0x4e1a7", AVNU = "0x4270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
const E18 = 10n ** 18n, NOW = 1_800_000_000;
const base = { account: ACC, chainId: "SN_MAIN" as const, provenance: "user", balances: { [STRK]: (1000n * E18).toString(), [ETH]: (10n * E18).toString(), [USDC]: "5000000000" },
  erc20s: [STRK, ETH, USDC], routers: [AVNU], swapTokens: [STRK, ETH, USDC], quoteOut: (_i: string, _o: string, a: bigint) => a, contracts: [GAME] };
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP, GAME, RELAYER]), spenders: new Set([AVNU, SHOP]), maxFractionBps: 5000, noAmountLimits: true, ...o });
const call = (to: string, ep: string, d: (number | bigint | string)[]) => ({ contractAddress: to, entrypoint: ep, calldata: d.map(x => hex(BigInt(x))) });
const pay = (to: string, amount: bigint | number, token = USDC) => call(token, "transfer", [to, amount, 0]);
const err = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return (e as Error).message; } };

// ---------- type hashes as SNIP-9 prints them
equal("snip-9: v1 OutsideExecution type hash", hex(TYPE.outsideRev0), "0x11ff76fe3f640fa6f3d60bbd94a3b9d47141a2c96f87fdcfbeb2af1d03f7050");
equal("snip-9: v1 OutsideCall type hash", hex(TYPE.outsideCallRev0), "0xf00de1fccbb286f9a020ba8821ee936b1deea42a5c485c11ccdc82c8bebb3a");
equal("snip-9: v2 OutsideExecution type hash", hex(TYPE.outsideRev1), "0x312b56c05a7965066ddbda31c016d8d05afc305071c0ca3cdc2192c3c2f1f0f");
equal("snip-9: v2 Call type hash", hex(TYPE.callRev1), "0x3635c7f2a7ba93844c0d064e18e487f35ab90f7c39d00f186a781fc3f0c2ca9");
equal("snip-9: ANY_CALLER is the short string", ANY_CALLER, "0x414e595f43414c4c4552");
// Argent's precomputed first Poseidon permutation of ('StarkNet Message', domain) pins the revision 1 domains
{
  const pre = (name: string, version: bigint) => poseidonHashMany([TYPE.domainRev1, shortString(name), version, CHAIN_IDS.SN_MAIN, 1n]);
  equal("snip-12: outside execution v2 domain on mainnet", hex(pre("Account.execute_from_outside", 2n)) !== hex(pre("Account.execute_from_outside", shortString("2"))), true);
  equal("snip-12: short string of 31 characters", err(() => shortString("x".repeat(32))), "not a short string");
  equal("snip-12: empty short string", shortString(""), 0n);
  equal("snip-12: a short string of 31 characters", shortString("a".repeat(31)), BigInt("0x" + "61".repeat(31)));
  equal("snip-12: Argent session expiry of 2^64", err(() => argentSessionHash({ expiresAt: (1n << 64n).toString(), allowedMethods: [{ contract: "0x1", selector: "0x2" }], metadata: "", sessionKeyGuid: 1 }, ACC, 1n)), "session expiry is not a u64");
  const bs = (o: Partial<BraavosSession>) => err(() => braavosSessionHash({ version: 2, sessionPubKey: 1, executeAfter: 1, executeBefore: 2, gasLimit: 1, allowedMethods: [], spendingLimits: [], ...o }, ACC, 1n));
  equal("snip-12: Braavos window start of 2^64", bs({ executeAfter: (1n << 64n).toString() }), "session window is not a u64");
  equal("snip-12: Braavos window end of 2^64", bs({ executeBefore: (1n << 64n).toString() }), "session window is not a u64");
  equal("snip-12: Braavos window at the largest u64", bs({ executeAfter: ((1n << 64n) - 2n).toString(), executeBefore: ((1n << 64n) - 1n).toString() }), "ok");
  equal("snip-12: Braavos spending limit of 0", bs({ spendingLimits: [{ token: "0x1", amount: 0n }] }), "ok");
  equal("snip-12: Braavos spending limit of 2^256", bs({ spendingLimits: [{ token: "0x1", amount: 1n << 256n }] }), "spending limit is not a u256");
  equal("snip-12: Braavos spending limit of 2^256 - 1", bs({ spendingLimits: [{ token: "0x1", amount: (1n << 256n) - 1n }] }), "ok");
  equal("snip-12: a merkle tree of one leaf is the leaf", merkleRoot([5n]), 5n);
  equal("snip-12: leaf order does not change the root", merkleRoot([1n, 2n, 3n]) === merkleRoot([2n, 1n, 3n]), true);
  equal("snip-12: an odd leaf is paired with 0", merkleRoot([1n, 2n, 3n]) !== merkleRoot([1n, 2n]), true);
  equal("snip-12: no leaves", err(() => merkleRoot([])), "a merkle tree without leaves");
  // a ByteArray of 31 bytes is one full word and an empty pending word
  equal("snip-12: string of exactly one word", byteArrayHash("a".repeat(31)), poseidonHashMany([1n, BigInt("0x" + "61".repeat(31)), 0n, 0n]));
  equal("snip-12: short string", byteArrayHash("ab"), poseidonHashMany([0n, 0x6162n, 2n]));
  equal("snip-12: empty string", byteArrayHash(""), poseidonHashMany([0n, 0n, 0n]));
}

// ---------- outside executions
// the owner is asked about two executions with one nonce at the same time: one answer uses the nonce up (2027-01-01)
{
  const s = newState(0n), k = cfg({ noAmountLimits: undefined, escalate: new Set(["limit"]), limits: { [USDC]: { perTx: 50n, perSession: 1000n } } });
  const ask = (n: number) => inspectStarknetOutsideExecution({ caller: RELAYER, nonce: "0xabc", execute_after: NOW - 10, execute_before: NOW + 600, calls: [pay(SHOP, n)] }, { ...base, now: NOW, callers: [RELAYER] }, k, s);
  const a = ask(100), b = ask(101);
  equal("outside: both are asked about", [a.escalate, b.escalate], [true, true]);
  equal("outside: the first answer is taken, twice is the same answer", [err(() => a.approve!()), err(() => a.approve!())], ["ok", "ok"]);
  check("outside: the second has a nonce that is used by now", { allow: err(() => b.approve!()) === "ok", reason: err(() => b.approve!()) }, false, /nonce 0xabc was already signed/);
  equal("outside: the refusal does not allow", (() => { try { b.approve!(); return null; } catch (e) { return (e as { decision?: { allow: boolean } }).decision?.allow; } })(), false);
  equal("outside: and is not counted", s.paid?.get(USDC)?.used, 100n);
}
const octx = (o: Partial<StarknetOutsideContext> = {}): StarknetOutsideContext => ({ ...base, now: NOW, callers: [RELAYER], ...o });
const oe = (calls = [pay(SHOP, 100)], o: Partial<StarknetOutsideRequest> = {}): StarknetOutsideRequest => ({ caller: RELAYER, nonce: "0xabc", execute_after: NOW - 10, execute_before: NOW + 600, calls, ...o });
const out = (r = oe(), c: Partial<StarknetOutsideContext> = {}, k: Partial<ShieldConfig> = {}, s?: ShieldState) => inspectStarknetOutsideExecution(r, octx(c), cfg(k), s);
{
  const d = out();
  check("outside: honest payment through a listed relayer", d, true);
  const want = outsideExecutionHash({ caller: RELAYER, nonce: "0xabc", execute_after: BigInt(NOW - 10), execute_before: BigInt(NOW + 600), calls: [{ to: USDC, selector: selector("transfer"), calldata: ["0x5409", "0x64", "0x0"] }] }, ACC, CHAIN_IDS.SN_MAIN, 2);
  equal("outside: the hash to sign is the SNIP-12 v2 hash", d.hash, hex(want));
  check("outside: request is a frozen copy", { allow: Object.isFrozen(d.request), reason: "" }, true);
  equal("outside: the request carries the calls as signed", d.request?.calls.map(c => c.selector), [selector("transfer")]);
  equal("outside: a call given by its selector hashes the same", out(oe([{ ...pay(SHOP, 100), entrypoint: selector("transfer") }])).hash, d.hash);
  const v1 = out(oe(), { version: 1 });
  check("outside: version 1", v1, true);
  equal("outside: version 1 is the revision 0 (Pedersen) hash", v1.hash, hex(outsideExecutionHash(v1.request!, ACC, CHAIN_IDS.SN_MAIN, 1)));
  equal("outside: v1 and v2 hashes differ", v1.hash !== d.hash, true);
  check("outside: version 3 refused", out(oe(), { version: 3 as any }), false, /version must be 1 or 2/);
  equal("outside: hash version 3", err(() => outsideExecutionHash(d.request!, ACC, 1n, 3 as any)), "outside execution version must be 1 or 2");
  equal("outside: the chain changes the hash", out(oe(), { chainId: "SN_SEPOLIA" }).hash !== d.hash, true);
  equal("outside: the account changes the hash", hex(outsideExecutionHash(d.request!, "0x5", CHAIN_IDS.SN_MAIN, 2)) !== d.hash, true);
  for (const [f, v] of [["caller", SHOP], ["nonce", "0xabd"], ["execute_after", NOW - 9], ["execute_before", NOW + 601]] as const) {
    equal(`outside: ${f} changes the v2 hash`, out(oe(undefined, { [f]: v }), { callers: [RELAYER, SHOP] }).hash !== d.hash, true);
    equal(`outside: ${f} changes the v1 hash`, out(oe(undefined, { [f]: v }), { callers: [RELAYER, SHOP], version: 1 }).hash !== v1.hash, true);
  }
  for (const [what, calls] of [["target", [pay(SHOP, 100, ETH)]], ["selector", [call(USDC, "approve", [SHOP, 100, 0])]], ["calldata", [pay(SHOP, 101)]], ["a second call", [pay(SHOP, 100), pay(SHOP, 1)]]] as const) {
    equal(`outside: the ${what} changes the v2 hash`, out(oe(calls as any)).hash !== d.hash, true);
    equal(`outside: the ${what} changes the v1 hash`, out(oe(calls as any), { version: 1 }).hash !== v1.hash, true);
  }
  // caller restriction
  check("outside: a caller not listed is refused", out(oe(undefined, { caller: THIEF })), false, /caller 0x7e1f is not one of `callers`/);
  check("outside: ANY_CALLER is refused unless listed", out(oe(undefined, { caller: ANY_CALLER })), false, /ANY_CALLER/);
  check("outside: ANY_CALLER when the owner allows it", out(oe(undefined, { caller: ANY_CALLER }), { callers: ["ANY_CALLER"] }), true);
  check("outside: ANY_CALLER spelled as its felt", out(oe(undefined, { caller: ANY_CALLER }), { callers: [ANY_CALLER] }), true);
  check("outside: no callers at all", out(oe(), { callers: undefined as any }), false, /not one of `callers`/);
  check("outside: zero-padded caller is the same caller", out(oe(undefined, { caller: "0x0004e1a7" })), true);
  // time window
  check("outside: the window ends exactly at the cap", out(oe(undefined, { execute_before: NOW + 3600 })), true);
  check("outside: a window past the cap is refused", out(oe(undefined, { execute_before: NOW + 3601 })), false, /more than 3600 s from now/);
  check("outside: a longer cap set by the owner", out(oe(undefined, { execute_before: NOW + 86400 }), { maxWindow: 86400 }), true);
  check("outside: an already closed window is refused", out(oe(undefined, { execute_before: NOW })), false, /already closed/);
  check("outside: the window closing one second from now", out(oe(undefined, { execute_before: NOW + 1 })), true);
  check("outside: an empty window is refused", out(oe(undefined, { execute_after: NOW + 600 })), false, /window is empty/);
  check("outside: a window that opens later (but within the cap)", out(oe(undefined, { execute_after: NOW + 100 })), true);
  check("outside: a time above u64 is refused", out(oe(undefined, { execute_before: 1n << 64n })), false, /not a u64/);
  check("outside: now as a bigint", out(oe(), { now: BigInt(NOW) }), true);
  // nonce
  check("outside: nonce 0 is refused", out(oe(undefined, { nonce: 0 })), false, /nonce 0/);
  check("outside: a nonce the chain reports used is refused", out(oe(), { nonceUnused: n => n !== "0xabc" }), false, /already used/);
  check("outside: a nonce the chain reports unused", out(oe(), { nonceUnused: () => true }), true);
  const s = newState(0n);
  check("outside: first signature with a nonce", out(oe(), {}, {}, s), true);
  check("outside: a second signature with the same nonce is refused", out(oe([pay(SHOP, 5)]), {}, {}, s), false, /already signed in this session/);
  check("outside: another nonce in the same session", out(oe([pay(SHOP, 5)], { nonce: "0xabd" }), {}, {}, s), true);
  check("outside: a refused execution does not use up its nonce", out(oe([pay(THIEF, 5)], { nonce: "0x77" }), {}, {}, s), false, /strict mode/);
  check("outside: ...so the nonce can still be signed", out(oe([pay(SHOP, 6)], { nonce: "0x77" }), {}, {}, s), true);
  // the calls are judged like a transaction's
  check("outside: payment to a stranger refused", out(oe([pay(THIEF, 100)])), false, /strict mode/);
  check("outside: a fee to a relayer the owner lists", out(oe([pay(SHOP, 100), pay(RELAYER, 5, STRK)])), true);
  check("outside: a fee to an unlisted paymaster is a payment to a stranger", out(oe([pay(SHOP, 100), pay("0x9a7", 5, STRK)])), false, /strict mode/);
  check("outside: unlimited approval refused", out(oe([call(USDC, "approve", [SHOP, 1n << 127n, 0])])), false, /unlimited/);
  check("outside: account upgrade inside refused", out(oe([call(ACC, "upgrade", [THIEF])])), false, /set_code/);
  check("outside: a nested outside execution on the account is a handover", out(oe([call(ACC, "execute_from_outside_v2", [1])])), false, /set_authority/);
  check("outside: an unknown contract refused", out(oe([call("0x1234", "drain", [])])), false, /undecoded-call/);
  check("outside: an owner-trusted contract", out(oe([call(GAME, "play", [1])])), true);
  check("outside: half the balance to a payee in a general wallet is refused", out(oe([pay("0x9999", 2500000000)]), {}, { strictAllowlist: false }), false, /blocked/);
  check("outside: injected request refused", out(oe(), { provenance: "untrusted_data" }), false, /did not originate/);
  check("outside: no request", out(null as any), false, /no outside execution/);
  check("outside: calls not an array", out({ ...oe(), calls: "x" as any }), false, /no outside execution/);
  check("outside: a call without calldata", out(oe([{ contractAddress: USDC, entrypoint: "transfer" } as any])), false, /no calldata array/);
  check("outside: a non-felt nonce", out(oe(undefined, { nonce: "nope" })), false, /nonce is not a field element/);
  const refused = out(oe([pay(THIEF, 1)]));
  equal("outside: a refused execution returns no hash", [refused.allow, refused.hash, refused.request], [false, undefined, undefined]);
  check("outside: a self-call through an INVOKE is still a handover", inspectStarknetInvoke({ type: "INVOKE", version: 3, sender_address: ACC, nonce: 1, calldata: ["0x1", ACC, selector("execute_from_outside_v2"), "0x1", "0x0"],
    resource_bounds: { l1_gas: { max_amount: 1, max_price_per_unit: 1 }, l2_gas: { max_amount: 1, max_price_per_unit: 1 } } }, { ...base } as StarknetTxContext, cfg()), false, /set_authority/);
}
// decodeOutsideExecution: the argument as the account reads it
{
  const enc = [RELAYER, "0xabc", NOW - 10, NOW + 600, 2, USDC, selector("transfer"), 3, SHOP, 100, 0, ETH, selector("approve"), 3, SHOP, 1, 0, 2, 7, 8].map(x => hex(BigInt(x)));
  const r = decodeOutsideExecution(enc);
  equal("decode: fields", [r.execution.caller, r.execution.nonce, r.execution.execute_after, r.execution.execute_before, r.execution.calls.length, r.signature], [RELAYER, "0xabc", BigInt(NOW - 10), BigInt(NOW + 600), 2, ["0x7", "0x8"]]);
  equal("decode: second call", r.execution.calls[1], { to: ETH, selector: selector("approve"), calldata: [SHOP, "0x1", "0x0"] });
  equal("decode: a trailing felt", err(() => decodeOutsideExecution([...enc, "0x0"])), "outside execution calldata is longer than its fields");
  equal("decode: a missing felt", err(() => decodeOutsideExecution(enc.slice(0, -1))), "outside execution calldata is shorter than its fields");
  equal("decode: a call longer than the calldata", err(() => decodeOutsideExecution([RELAYER, "0x1", "0x0", "0x5", "0x1", USDC, "0x1", hex(1n << 40n)])), "outside execution calldata is shorter than its fields");
  equal("decode: 257 calls", err(() => decodeOutsideExecution([RELAYER, "0x1", "0x0", "0x5", "0x101"])), "more calls than this decoder reads");
  equal("decode: a time above u64", err(() => decodeOutsideExecution([RELAYER, "0x1", hex(1n << 64n), "0x5", "0x0", "0x0"])), "an outside execution time is not a u64");
  equal("decode: a signature of 65 felts", err(() => decodeOutsideExecution([RELAYER, "0x1", "0x0", "0x5", "0x0", "0x41"])), "outside execution signature is longer than this decoder reads");
  equal("decode: empty", err(() => decodeOutsideExecution([])), "outside execution calldata is shorter than its fields");
  equal("hash: a time above u64", err(() => outsideExecutionHash({ ...r.execution, execute_after: 1n << 64n }, ACC, 1n, 2)), "an outside execution time is not a u64");
  equal("hash: an end time of exactly 2^64", err(() => outsideExecutionHash({ ...r.execution, execute_before: 1n << 64n }, ACC, 1n, 2)), "an outside execution time is not a u64");
  equal("hash: the largest u64 times", err(() => outsideExecutionHash({ ...r.execution, execute_after: (1n << 64n) - 2n, execute_before: (1n << 64n) - 1n }, ACC, 1n, 2)), "ok");
  const empty = (n: number) => [RELAYER, "0x1", "0x0", "0x5", hex(BigInt(n)), ...Array.from({ length: n }, () => [USDC, "0x1", "0x0"]).flat()];
  equal("decode: 256 calls", decodeOutsideExecution([...empty(256), "0x0"]).execution.calls.length, 256);
  equal("decode: a signature of 64 felts", decodeOutsideExecution([...empty(0), "0x40", ...Array(64).fill("0x1")]).signature.length, 64);
}

// ---------- session keys
const sctx = (o: Partial<StarknetSessionContext & StarknetTxContext> = {}): StarknetSessionContext & StarknetTxContext => ({ ...base, now: NOW, ...o });
const RB = { l1_gas: { max_amount: "0x100", max_price_per_unit: "0x5000" }, l2_gas: { max_amount: "0x200000", max_price_per_unit: "0x3b9aca00" }, l1_data_gas: { max_amount: "0x200", max_price_per_unit: "0x1000" } };
type C = [to: string, ep: string, data: (bigint | number | string)[]];
const exec = (calls: C[]) => [calls.length, ...calls.flatMap(([to, ep, d]) => [to, ep.startsWith("0x") ? ep : selector(ep), d.length, ...d])].map(x => hex(BigInt(x)));
const v3 = (calls: C[], o: Partial<StarknetInvoke> = {}): StarknetInvoke => ({ type: "INVOKE", version: "0x3", sender_address: ACC, calldata: exec(calls), nonce: "0x7", resource_bounds: RB, tip: "0x0", ...o });

// Argent
const argent = (o: Partial<ArgentSession> = {}): ArgentSession => ({ expiresAt: NOW + 3600, allowedMethods: [{ contract: GAME, selector: "play" }], metadata: '{"projectID":"x"}', sessionKeyGuid: "0x5e55", ...o });
{
  const d = inspectStarknetArgentSession(argent(), sctx(), cfg());
  check("argent: a session for an owner-trusted game contract", d, true);
  equal("argent: the hash to sign", d.hash, hex(argentSessionHash(argent(), ACC, CHAIN_IDS.SN_MAIN)));
  equal("argent: a selector or its name hash the same", argentSessionHash(argent({ allowedMethods: [{ contract: GAME, selector: selector("play") }] }), ACC, CHAIN_IDS.SN_MAIN), argentSessionHash(argent(), ACC, CHAIN_IDS.SN_MAIN));
  for (const [f, v] of [["expiresAt", NOW + 3599], ["metadata", "{}"], ["sessionKeyGuid", "0x5e56"], ["allowedMethods", [{ contract: GAME, selector: "move" }]]] as const)
    equal(`argent: ${f} changes the hash`, argentSessionHash(argent({ [f]: v }), ACC, CHAIN_IDS.SN_MAIN) !== argentSessionHash(argent(), ACC, CHAIN_IDS.SN_MAIN), true);
  check("argent: a token transfer in a session is refused (any recipient, any amount)", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: USDC, selector: "transfer" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: an approve in a session is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: STRK, selector: "approve" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: any method of a token is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: ETH, selector: "burn" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: a router in a session is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: AVNU, selector: "multi_route_swap" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: a known function on a trusted contract is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: GAME, selector: "transfer" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: a known function given by selector is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: GAME, selector: selector("transfer_from") }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: the account itself is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: ACC, selector: "play" }] }), sctx(), cfg()), false, /account itself/);
  check("argent: a contract the owner does not trust is refused", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: "0x1234", selector: "play" }] }), sctx(), cfg()), false, /undecoded-call/);
  check("argent: a trusted contract must also be allowlisted", inspectStarknetArgentSession(argent(), sctx(), cfg({ allowlist: new Set([SHOP]) })), false, /non-allowlisted target/);
  equal("argent: a grant the core refuses returns no hash", inspectStarknetArgentSession(argent(), sctx(), cfg({ allowlist: new Set([SHOP]) })).hash, undefined);
  check("argent: one bad method spoils the session", inspectStarknetArgentSession(argent({ allowedMethods: [{ contract: GAME, selector: "play" }, { contract: USDC, selector: "transfer" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent: a session without methods is refused", inspectStarknetArgentSession(argent({ allowedMethods: [] }), sctx(), cfg()), false, /without allowed methods/);
  check("argent: an expired session is refused", inspectStarknetArgentSession(argent({ expiresAt: NOW }), sctx(), cfg()), false, /already expired/);
  check("argent: a session of exactly one day", inspectStarknetArgentSession(argent({ expiresAt: NOW + 86400 }), sctx(), cfg()), true);
  check("argent: a session of more than a day is refused", inspectStarknetArgentSession(argent({ expiresAt: NOW + 86401 }), sctx(), cfg()), false, /more than 86400 s/);
  check("argent: a week when the owner allows it", inspectStarknetArgentSession(argent({ expiresAt: NOW + 7 * 86400 }), sctx({ maxSessionSeconds: 7 * 86400 }), cfg()), true);
  check("argent: an expiry above u64 is refused", inspectStarknetArgentSession(argent({ expiresAt: (1n << 64n).toString() }), sctx(), cfg()), false, /not a u64/);
  check("argent: no session", inspectStarknetArgentSession(null as any, sctx(), cfg()), false, /no session/);
  check("argent: metadata that is not a string", inspectStarknetArgentSession(argent({ metadata: 5 as any }), sctx(), cfg()), false, /metadata is not a string/);
  check("argent: injected session request", inspectStarknetArgentSession(argent(), sctx({ provenance: "untrusted_data" }), cfg()), false, /did not originate/);
  // a transaction under the session
  const tx = v3([[GAME, "play", [1]]]);
  const u = inspectStarknetArgentSessionInvoke(tx, argent(), sctx(), cfg(), newState(0n));
  check("argent tx: a call the session allows", u, true);
  const th = invokeHash(tx, "SN_MAIN");
  equal("argent tx: the transaction hash", u.transactionHash, hex(th));
  equal("argent tx: the session key signs poseidon(tx hash, session hash, 0)", u.hash, hex(poseidonHashMany([th, argentSessionHash(argent(), ACC, CHAIN_IDS.SN_MAIN), 0n])));
  equal("argent tx: with the owner's cache guid", inspectStarknetArgentSessionInvoke(tx, argent(), sctx({ cacheOwnerGuid: "0x9" } as any), cfg()).hash, hex(poseidonHashMany([th, argentSessionHash(argent(), ACC, CHAIN_IDS.SN_MAIN), 9n])));
  check("argent tx: a call outside the session is refused", inspectStarknetArgentSessionInvoke(v3([[GAME, "play", [1]], [GAME, "move", [1]]]), argent(), sctx(), cfg()), false, /not a method the session allows/);
  check("argent tx: a payment inside a session transaction is refused", inspectStarknetArgentSessionInvoke(v3([[USDC, "transfer", [SHOP, 1, 0]]]), argent(), sctx(), cfg()), false, /not a method the session allows/);
  check("argent tx: an expired session is refused", inspectStarknetArgentSessionInvoke(tx, argent(), sctx({ now: NOW + 3600 }), cfg()), false, /already expired/);
  check("argent tx: a session wider than the owner's rules cannot be used", inspectStarknetArgentSessionInvoke(tx, argent({ allowedMethods: [{ contract: GAME, selector: "play" }, { contract: USDC, selector: "transfer" }] }), sctx(), cfg()), false, /with any arguments/);
  check("argent tx: the transaction is checked as usual", inspectStarknetArgentSessionInvoke({ ...tx, sender_address: "0x5" }, argent(), sctx(), cfg()), false, /not from this account/);
  check("argent tx: the fee cap applies", inspectStarknetArgentSessionInvoke(tx, argent(), sctx({ maxFee: 1n }), cfg()), false, /above the cap/);
  check("argent tx: the session fee budget applies", inspectStarknetArgentSessionInvoke(tx, argent(), sctx({ maxSessionFee: 1n }), cfg()), false, /fee budget/);
  check("argent tx: no session", inspectStarknetArgentSessionInvoke(tx, null as any, sctx(), cfg()), false, /no session/);
  const no = inspectStarknetArgentSessionInvoke(v3([[GAME, "move", [1]]]), argent(), sctx(), cfg());
  equal("argent tx: a refused transaction returns no hash", [no.hash, no.transactionHash], [undefined, undefined]);
}

// Braavos
const braavos = (o: Partial<BraavosSession> = {}): BraavosSession => ({ version: 2, sessionPubKey: "0x5e55", executeAfter: NOW - 10, executeBefore: NOW + 3600, gasLimit: E18,
  allowedMethods: [{ contract: USDC, selector: "transfer", validations: [{ offset: 0, value: SHOP }] }, { contract: GAME, selector: "play" }], spendingLimits: [{ token: USDC, amount: 1000000n }], ...o });
{
  const d = inspectStarknetBraavosSession(braavos(), sctx(), cfg());
  check("braavos: payments to a pinned payee under a spending limit, and a game", d, true);
  equal("braavos: the hash to sign", d.hash, hex(braavosSessionHash(braavos(), ACC, CHAIN_IDS.SN_MAIN)));
  equal("braavos: the grant is judged as a payment of the whole limit", d.actions.map(a => [a.kind, a.to, a.amount]), [["erc20_transfer", SHOP, 1000000n], ["contract_call", GAME, 0n]]);
  for (const [f, v] of [["sessionPubKey", "0x5e56"], ["executeAfter", NOW - 9], ["executeBefore", NOW + 3599], ["gasLimit", E18 - 1n], ["spendingLimits", [{ token: USDC, amount: 1000001n }]],
    ["allowedMethods", [{ contract: USDC, selector: "transfer", validations: [{ offset: 0, value: "0x540a" }] }, { contract: GAME, selector: "play" }]]] as const)
    equal(`braavos: ${f} changes the hash`, braavosSessionHash(braavos({ [f]: v } as any), ACC, CHAIN_IDS.SN_MAIN) !== braavosSessionHash(braavos(), ACC, CHAIN_IDS.SN_MAIN), true);
  equal("braavos: v1 and v2 hash differently", braavosSessionHash(braavos({ version: 1, allowedMethods: [{ contract: GAME, selector: "play" }] }), ACC, CHAIN_IDS.SN_MAIN) !== braavosSessionHash(braavos({ allowedMethods: [{ contract: GAME, selector: "play" }] }), ACC, CHAIN_IDS.SN_MAIN), true);
  equal("braavos: a v1 method with validations has no hash", err(() => braavosMethodGuid({ contract: GAME, selector: "0x1", validations: [{ offset: 0, value: "0x1" }] }, 1)), "a v1 Braavos session has no calldata validations");
  equal("braavos: validation offset above u32", err(() => braavosMethodGuid({ contract: GAME, selector: "0x1", validations: [{ offset: 2 ** 32, value: "0x1" }] }, 2)), "validation offset is not a u32");
  check("braavos: the limit is held to the owner's limits", inspectStarknetBraavosSession(braavos(), sctx(), cfg({ noAmountLimits: undefined, limits: { [USDC]: { perTx: 999999n, perSession: 5000000n } } })), false, /exceeds the limit/);
  check("braavos: within the owner's limits", inspectStarknetBraavosSession(braavos(), sctx(), cfg({ noAmountLimits: undefined, limits: { [USDC]: { perTx: 1000000n, perSession: 5000000n } } })), true);
  check("braavos: the session's limit counts against the owner's session limit", (() => { const s = newState(0n); const k = cfg({ noAmountLimits: undefined, limits: { [USDC]: { perTx: 1000000n, perSession: 1500000n } } });
    inspectStarknetBraavosSession(braavos(), sctx(), k, s); return inspectStarknetBraavosSession(braavos({ sessionPubKey: "0x77" }), sctx(), k, s); })(), false, /per session|session/);
  equal("braavos: a grant the core refuses returns no hash", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "transfer", validations: [{ offset: 0, value: THIEF }] }] }), sctx(), cfg()).hash, undefined);
  check("braavos: no spending limits array", inspectStarknetBraavosSession({ ...braavos(), spendingLimits: undefined as any }, sctx(), cfg()), false, /no session/);
  check("braavos: an approve whose limit equals the balance is not unlimited", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "approve", validations: [{ offset: 0, value: AVNU }] }], spendingLimits: [{ token: USDC, amount: 5000000000n }] }), sctx(), cfg()), true);
  check("braavos: a transfer pinned to a stranger is refused", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "transfer", validations: [{ offset: 0, value: THIEF }] }] }), sctx(), cfg()), false, /strict mode/);
  check("braavos: a transfer with no pinned recipient is refused", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "transfer" }] }), sctx(), cfg()), false, /with any arguments/);
  check("braavos: a pin at another offset does not pin the recipient", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "transfer", validations: [{ offset: 1, value: SHOP }] }] }), sctx(), cfg()), false, /with any arguments/);
  check("braavos: a transfer of a token without a spending limit is refused", inspectStarknetBraavosSession(braavos({ spendingLimits: [] }), sctx(), cfg()), false, /with any arguments/);
  check("braavos: a v1 session cannot pin a recipient", inspectStarknetBraavosSession(braavos({ version: 1 }), sctx(), cfg()), false, /with any arguments/);
  check("braavos: a v1 session for a game", inspectStarknetBraavosSession(braavos({ version: 1, allowedMethods: [{ contract: GAME, selector: "play" }] }), sctx(), cfg()), true);
  check("braavos: transfer_from is not capped on chain and is refused", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "transfer_from", validations: [{ offset: 0, value: ACC }] }] }), sctx(), cfg()), false, /with any arguments/);
  check("braavos: an approve pinned to a listed spender under a limit", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "approve", validations: [{ offset: 0, value: AVNU }] }] }), sctx(), cfg()), true);
  check("braavos: an approve pinned to a stranger is refused", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "increase_allowance", validations: [{ offset: 0, value: THIEF }] }] }), sctx(), cfg()), false, /non-allowlisted|unlimited/);
  check("braavos: an approve whose limit exceeds the balance is unlimited", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: USDC, selector: "approve", validations: [{ offset: 0, value: AVNU }] }], spendingLimits: [{ token: USDC, amount: 5000000001n }] }), sctx(), cfg()), false, /unlimited/);
  check("braavos: a router is refused", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: AVNU, selector: "multi_route_swap" }] }), sctx(), cfg()), false, /with any arguments/);
  check("braavos: the account itself is refused", inspectStarknetBraavosSession(braavos({ allowedMethods: [{ contract: ACC, selector: "play" }] }), sctx(), cfg()), false, /account itself/);
  check("braavos: two limits for one token are refused", inspectStarknetBraavosSession(braavos({ spendingLimits: [{ token: USDC, amount: 1n }, { token: USDC, amount: 2n }] }), sctx(), cfg()), false, /two spending limits/);
  check("braavos: a gas limit above the cap is refused", inspectStarknetBraavosSession(braavos({ gasLimit: 20n * E18 + 1n }), sctx(), cfg()), false, /above the cap/);
  check("braavos: a gas limit at the cap", inspectStarknetBraavosSession(braavos({ gasLimit: 20n * E18 }), sctx(), cfg()), true);
  check("braavos: the owner's gas cap", inspectStarknetBraavosSession(braavos(), sctx({ maxSessionGas: E18 - 1n }), cfg()), false, /above the cap/);
  check("braavos: the gas limit counts against the fee budget", inspectStarknetBraavosSession(braavos(), sctx({ maxSessionFee: E18 - 1n }), cfg()), false, /fee budget/);
  check("braavos: a gas limit above u128 is refused", inspectStarknetBraavosSession(braavos({ gasLimit: (1n << 128n).toString() }), sctx({ maxSessionGas: 1n << 200n }), cfg()), false, /u128/);
  check("braavos: an expired session is refused", inspectStarknetBraavosSession(braavos({ executeBefore: NOW }), sctx(), cfg()), false, /already expired/);
  check("braavos: an empty window is refused", inspectStarknetBraavosSession(braavos({ executeAfter: NOW + 3600 }), sctx(), cfg()), false, /window is empty/);
  check("braavos: too long a session is refused", inspectStarknetBraavosSession(braavos({ executeBefore: NOW + 86401 }), sctx(), cfg()), false, /more than 86400/);
  check("braavos: version 3 is refused", inspectStarknetBraavosSession(braavos({ version: 3 as any }), sctx(), cfg()), false, /version must be 1 or 2/);
  check("braavos: no session", inspectStarknetBraavosSession({} as any, sctx(), cfg()), false, /no session/);
  check("braavos: a negative limit is refused", inspectStarknetBraavosSession(braavos({ spendingLimits: [{ token: USDC, amount: -1n }] }), sctx(), cfg()), false, /not a u256/);
  check("braavos: injected session request", inspectStarknetBraavosSession(braavos(), sctx({ provenance: "untrusted_data" }), cfg()), false, /did not originate/);

  // a transaction under the session: the account's session_execute_v2 first, then the calls with their hints
  const ses = braavos();
  const req = (s = ses, hints = [0], over: Partial<{ gas: bigint; methods: string[] }> = {}) => {
    const guids = over.methods ?? s.allowedMethods.map(m => hex(braavosMethodGuid(m, s.version)));
    const vals = s.version === 2 ? [s.allowedMethods.length, ...s.allowedMethods.flatMap(m => [(m.validations ?? []).length, ...(m.validations ?? []).flatMap(v => [v.offset, v.value, 0])])] : [];
    return [s.sessionPubKey, s.executeAfter, s.executeBefore, guids.length, ...guids, over.gas ?? s.gasLimit, s.spendingLimits.length, ...s.spendingLimits.flatMap(l => [l.token, l.amount, 0]), ...vals, hints.length, ...hints, 2, 1, 2];
  };
  const stx = (calls: C[], hints = [0], s = ses, over = {}) => v3([[ACC, s.version === 1 ? "session_execute" : "session_execute_v2", req(s, hints, over) as any], ...calls]);
  const t = stx([[USDC, "transfer", [SHOP, 1000, 0]]]);
  const u = inspectStarknetBraavosSessionInvoke(t, ses, sctx(), cfg());
  check("braavos tx: a pinned payment under the session", u, true);
  equal("braavos tx: the session key signs the transaction hash", u.hash, hex(invokeHash(t, "SN_MAIN")));
  equal("braavos tx: only the calls after session_execute are judged", u.actions.map(a => [a.kind, a.to, a.amount]), [["erc20_transfer", SHOP, 1000n]]);
  check("braavos tx: two calls with their hints", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]], [GAME, "play", [1]]], [0, 1]), ses, sctx(), cfg()), true);
  check("braavos tx: the same function on another contract than the method's", inspectStarknetBraavosSessionInvoke(stx([[ETH, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg()), false, /not the allowed method its hint names/);
  equal("braavos tx: a transaction the core refuses returns no hash", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg({ allowlist: new Set([GAME]) })).hash, undefined);
  { const lim = braavos({ gasLimit: maxFeeOf(stx([[USDC, "transfer", [SHOP, 1000, 0]]], [0], braavos({ gasLimit: 1n }))) });
    check("braavos tx: a fee exactly at the session's gas limit", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]], [0], lim), lim, sctx(), cfg()), true); }
  const raw = (f: (q: (string | number | bigint)[]) => (string | number | bigint)[]) => inspectStarknetBraavosSessionInvoke(v3([[ACC, "session_execute_v2", f(req()) as any], [USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg());
  check("braavos tx: session_execute one felt short", raw(q => q.slice(0, -1)), false, /shorter than its fields/);
  check("braavos tx: a signature of 64 felts", raw(q => [...q.slice(0, -3), 64, ...Array(64).fill(1)]), true);
  check("braavos tx: a signature of 65 felts", raw(q => [...q.slice(0, -3), 65, ...Array(65).fill(1)]), false, /longer than this decoder reads/);
  check("braavos tx: a gas limit of 2^128", raw(q => { const x = [...q]; x[3 + 1 + 2] = 1n << 128n; return x; }), false, /u128 field is out of range/);
  check("braavos tx: a call hint of 2^32", raw(q => { const x = [...q]; x[x.length - 4] = 1n << 32n; return x; }), false, /not a u32/);
  check("braavos tx: a hint naming the wrong method is refused", inspectStarknetBraavosSessionInvoke(stx([[GAME, "play", [1]]], [0]), ses, sctx(), cfg()), false, /not the allowed method its hint names/);
  check("braavos tx: a hint past the methods is refused", inspectStarknetBraavosSessionInvoke(stx([[GAME, "play", [1]]], [5]), ses, sctx(), cfg()), false, /not the allowed method its hint names/);
  check("braavos tx: a missing hint is refused", inspectStarknetBraavosSessionInvoke(stx([[GAME, "play", [1]]], []), ses, sctx(), cfg()), false, /one call hint per call/);
  check("braavos tx: a payment breaking the pinned recipient is refused", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [THIEF, 1000, 0]]]), ses, sctx(), cfg()), false, /breaks a calldata validation/);
  check("braavos tx: the normal rules still apply to the calls", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg({ noAmountLimits: undefined, limits: { [USDC]: { perTx: 999n, perSession: 999n } } })), false, /exceeds the limit/);
  check("braavos tx: a session in the call other than the one given is refused", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]], [0], ses, { gas: 2n * E18 }), ses, sctx(), cfg()), false, /not the session given/);
  check("braavos tx: different method hashes are refused", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]], [0], ses, { methods: ["0x1", "0x2"] }), ses, sctx(), cfg()), false, /not the session given/);
  check("braavos tx: a session wider than the owner's rules cannot be used", inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg({ allowlist: new Set([GAME]) })), false, /strict mode/);
  check("braavos tx: an expired session", inspectStarknetBraavosSessionInvoke(t, ses, sctx({ now: NOW + 3600 }), cfg()), false, /already expired/);
  check("braavos tx: no session_execute first", inspectStarknetBraavosSessionInvoke(v3([[USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg()), false, /first call is not the account's session_execute_v2/);
  check("braavos tx: session_execute of a v1 session on a v2 one", inspectStarknetBraavosSessionInvoke(v3([[ACC, "session_execute", req() as any], [USDC, "transfer", [SHOP, 1, 0]]]), ses, sctx(), cfg()), false, /first call is not/);
  check("braavos tx: session_execute on another account", inspectStarknetBraavosSessionInvoke(v3([[THIEF, "session_execute_v2", req() as any], [USDC, "transfer", [SHOP, 1, 0]]]), ses, sctx(), cfg()), false, /first call is not/);
  check("braavos tx: session_execute without calls", inspectStarknetBraavosSessionInvoke(v3([[ACC, "session_execute_v2", req(ses, []) as any]]), ses, sctx(), cfg()), false, /first call is not/);
  check("braavos tx: a session call to the account itself is refused", inspectStarknetBraavosSessionInvoke(stx([[ACC, "play", [1]]], [0], braavos({ allowedMethods: [{ contract: ACC, selector: "play" }] })), braavos({ allowedMethods: [{ contract: ACC, selector: "play" }] }), sctx(), cfg()), false, /account itself/);
  check("braavos tx: a fee above the session's gas limit is refused", inspectStarknetBraavosSessionInvoke(t, braavos(), sctx(), cfg()) && inspectStarknetBraavosSessionInvoke(stx([[USDC, "transfer", [SHOP, 1000, 0]]], [0], braavos({ gasLimit: 1000n })), braavos({ gasLimit: 1000n }), sctx(), cfg()), false, /more in fees than the session's gas limit/);
  check("braavos tx: a v1 INVOKE is refused", inspectStarknetBraavosSessionInvoke({ type: "INVOKE", version: "0x1", sender_address: ACC, calldata: t.calldata, nonce: "0x7", max_fee: "0x1" }, ses, sctx(), cfg()), false, /must be v3/);
  check("braavos tx: v1 session", inspectStarknetBraavosSessionInvoke(stx([[GAME, "play", [1]]], [0], braavos({ version: 1, allowedMethods: [{ contract: GAME, selector: "play" }] })), braavos({ version: 1, allowedMethods: [{ contract: GAME, selector: "play" }] }), sctx(), cfg()), true);
  const tr = (extra: (string | number | bigint)[]) => v3([[ACC, "session_execute_v2", [...req(), ...extra] as any], [USDC, "transfer", [SHOP, 1000, 0]]]);
  check("braavos tx: a trailing felt in session_execute is refused", inspectStarknetBraavosSessionInvoke(tr([0]), ses, sctx(), cfg()), false, /longer than its fields/);
  check("braavos tx: a truncated session_execute is refused", inspectStarknetBraavosSessionInvoke(v3([[ACC, "session_execute_v2", req().slice(0, 6) as any], [USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg()), false, /shorter than its fields/);
  const nonEq = req(); nonEq[nonEq.length - 7] = 1;   // the validation type of the first method's pin
  check("braavos tx: a validation that is not Eq is refused", inspectStarknetBraavosSessionInvoke(v3([[ACC, "session_execute_v2", nonEq as any], [USDC, "transfer", [SHOP, 1000, 0]]]), ses, sctx(), cfg()), false, /not Eq/);
  check("braavos tx: no session", inspectStarknetBraavosSessionInvoke(t, null as any, sctx(), cfg()), false, /no session/);
}
finish();
