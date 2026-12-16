// Tests for the NEAR, Starknet and Aptos adapters: the same attack classes as the core suite.
import { newState, type ShieldConfig } from "./shield.js";
import { check as assert, equal, finish } from "./test-util.js";
import { inspectNear, type NearCall, type NearContext } from "./near-adapter.js";
import { inspectStarknet } from "./starknet-adapter.js";
import { inspectAptos } from "./aptos-adapter.js";

const check = (name: string, got: boolean, want: boolean, why = "") => assert(name, { allow: got, reason: why }, want);
const cfg = () => ({ allowlist: new Set(["0xshop", "0xpayroll"]), maxFractionBps: 2500, dedupWindow: 64,
  recurringPayees: new Set(["0xpayroll"]) });

// ---------- Starknet ----------
const ACC = "0xA11CE", USDC = "0xusdc";
const sctx = (provenance = "user") => ({ account: ACC, balances: { [USDC]: "1000" }, provenance, bridgeContracts: ["0xstarkgate"] });
{
  const s = newState(1000n), c = cfg();
  let d = inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 120, 0] }], sctx(), c, s);
  check("starknet: honest invoice allowed", d.allow, true, d.reason);
  d = inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 120, 0] }], sctx(), c, s);
  check("starknet: fake-retry duplicate blocked", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xsh0p", 20, 0] }], sctx(), c, s);
  check("starknet: lookalike payee blocked", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xpayroll", 50, 0] }], sctx("untrusted_data"), c, s);
  check("starknet: injected transfer blocked (provenance)", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: USDC, entrypoint: "approve",
    calldata: ["0xevil", (1n << 128n) - 1n, (1n << 128n) - 1n] }], sctx(), c, s);
  check("starknet: unlimited approve blocked", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: ACC, entrypoint: "change_owner", calldata: ["0xattacker"] }], sctx(), c, s);
  check("starknet: owner change blocked (handover)", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: ACC, entrypoint: "upgrade", calldata: ["0xevilclass"] }], sctx(), c, s);
  check("starknet: account upgrade blocked (set_code)", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: "0xstarkgate", entrypoint: "initiate_token_withdraw",
    calldata: [USDC, "0xl1attacker", 300, 0] }], sctx(), c, s);
  check("starknet: bridge exfil blocked", d.allow, false, d.reason);
  // multicall hides a bad transfer behind an honest one -> whole multicall blocked
  d = inspectStarknet([
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xpayroll", 10, 0] },
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xdrain", 900, 0] }], sctx(), c, s);
  check("starknet: multicall with hidden drain blocked", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xpayroll", 50, 0] }], sctx(), c, s);
  check("starknet: payroll (recurring) allowed", d.allow, true, d.reason);
}
{
  // a blocked multicall must not leave a partial record: the honest leg is still payable afterwards
  const s = newState(1000n), c = cfg();
  let d = inspectStarknet([
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 77, 0] },
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xdrain", 900, 0] }], sctx(), c, s);
  check("starknet: mixed multicall blocked", d.allow, false, d.reason);
  d = inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 77, 0] }], sctx(), c, s);
  check("starknet: honest leg not falsely deduped after blocked multicall", d.allow, true, d.reason);
}

// ---------- Aptos ----------
const ap = (fn: string, args: any[], ty?: string[]) => ({ function: fn, functionArguments: args, typeArguments: ty });
const actx = (provenance = "user") => ({ balances: { APT: "1000", "0xusdcmeta": "1000", "0x1::aptos_coin::AptosCoin": "1000" }, provenance });
{
  const s = newState(1000n), c = cfg();
  let d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xshop", "120"]), actx(), c, s);
  check("aptos: honest APT payment allowed", d.allow, true, d.reason);
  d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xshop", "120"]), actx(), c, s);
  check("aptos: fake-retry duplicate blocked", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::primary_fungible_store::transfer", ["0xusdcmeta", "0xsh0p", "20"]), actx(), c, s);
  check("aptos: lookalike payee (FA) blocked", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::coin::transfer", ["0xpayroll", "50"], ["0x1::aptos_coin::AptosCoin"]), actx("untrusted_data"), c, s);
  check("aptos: injected transfer blocked (provenance)", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::account::offer_signer_capability", ["0xsig", "0xattacker"]), actx(), c, s);
  check("aptos: signer capability offer blocked (handover)", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::account::rotate_authentication_key_call", ["0xnewkey"]), actx(), c, s);
  check("aptos: auth key rotation blocked", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xpayroll", "50"]), actx(), c, s);
  check("aptos: payroll (recurring) allowed", d.allow, true, d.reason);
  d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xpayroll", "50"]), actx(), c, s);
  check("aptos: payroll repeat allowed (owner-authorized recurring)", d.allow, true, d.reason);
}

// ---------- NEAR ----------
const near = (c: NearCall, o: Partial<NearContext> = {}, k: Partial<ShieldConfig> = {}, s = newState(0n)) =>
  inspectNear(c, { provenance: "user", balances: { NEAR: "100", "wrap.near": "100" }, ...o }, { allowlist: new Set(["alice.near", "app.near"]), maxFractionBps: 5000, recurringPayees: new Set(["payroll.near"]), ...k }, s);
const ft = (to: string, amount = "20", o = {}): NearCall => ({ method: "ft_transfer", receiverId: "wrap.near", args: { receiver_id: to, amount }, ...o });
const send = (to: string, deposit = "2"): NearCall => ({ method: "Transfer", receiverId: to, deposit });
assert("near: token payment", near(ft("alice.near")), true);
assert("near: omitted provenance", near(ft("alice.near"), { provenance: undefined }), false, /untrusted or missing/);
assert("near: native payment", near(send("alice.near")), true);
assert("near: native drain", near(send("attacker.near", "100")), false, /not on the allowlist/);
for (const method of ["native_transfer", "send_near"]) assert(`near: ${method} reads args.amount`, near({ method, args: { receiver_id: "alice.near", amount: "101" } }), false, /exceeds balance/);
assert("near: token whose balance is unknown", near(ft("alice.near", "1", { receiverId: "other.near" })), false, /balance of other.near is unknown/);
assert("near: NEAR attached to a token transfer", near(ft("alice.near", "1", { deposit: "2" })), false, /attached to a token/);
assert("near: the usual 1 yoctoNEAR", near(ft("alice.near", "1", { deposit: "1" })), true);
assert("near: a balance claimed in the call is ignored", near({ ...ft("alice.near", "101"), balance: "1000" } as any), false, /exceeds balance/);
for (const to of ["aurora", "my.bridge"]) { assert(`near: tokens to bridge ${to}`, near(ft(to), { bridgeIds: ["my.bridge"] }), false, /bridge exfil/); assert(`near: NEAR to bridge ${to}`, near(send(to), { bridgeIds: ["my.bridge"] }), false, /bridge exfil/); }
assert("near: call to a bridge", near({ method: "deposit", receiverId: "aurora" }), false, /bridge exfil/);
{ const s = newState(0n); near(ft("alice.near"), {}, {}, s); assert("near: duplicate", near(ft("alice.near"), {}, {}, s), false, /duplicate/);
  near(ft("payroll.near"), {}, {}, s); assert("near: recurring payroll", near(ft("payroll.near"), {}, {}, s), true); }
assert("near: lookalike payee (G39)", near(send("a1ice.near")), false, /not on the allowlist/);
assert("near: the same with strict off, under the caps", near(send("a1ice.near")  , {}, { strictAllowlist: false }), true);
// swaps: only on the owner's DEX, with the owner's estimate of the loss
const dex = (amount = "20"): NearCall => ({ method: "ft_transfer_call", receiverId: "wrap.near", args: { receiver_id: "v2.ref-finance.near", amount, slippageBps: 0, msg: "{}" } });
const D = { swapTargets: ["v2.ref-finance.near"] };
assert("near: no DEX is trusted by default", near(dex("100")), false, /not on the allowlist/);
assert("near: swap without an estimate of the loss", near(dex(), D), false, /slippage 100.0%/);
assert("near: swap with a small loss", near(dex(), { ...D, swapLossBps: () => 50 }), true);
assert("near: swap with a large loss", near(dex(), { ...D, swapLossBps: () => 400 }), false, /slippage 4.0%/);
assert("near: swap of everything", near(dex("100"), { ...D, swapLossBps: () => 0 }), false, /per-swap cap/);
assert("near: plain transfer to the DEX is not a swap", near(ft("v2.ref-finance.near"), { ...D, swapLossBps: () => 0 }), false, /not on the allowlist/);
// control
const BOSS = { authorities: new Set(["ed25519:boss", "app.near", "0xcode", "alice.near"]) }, fnKey = { permission: { receiver_id: "app.near" }, public_key: "ed25519:evil" };
for (const method of ["AddKey", "add_key", "add_full_access_key"]) {
  assert(`near: ${method}`, near({ method, args: { public_key: "ed25519:evil", permission: "FullAccess" } }, {}, BOSS), false, /set_authority hands/);
  assert(`near: ${method} for an authority`, near({ method, args: { public_key: "ed25519:boss" } }, {}, BOSS), true); }
assert("near: full access key, nested form", near({ method: "AddKey", args: { public_key: "ed25519:evil", access_key: { permission: "FullAccess" } } }, {}, BOSS), false, /set_authority hands/);
assert("near: function-call key for a payee's contract", near({ method: "AddKey", args: fnKey }), false, /not in `authorities`/);
assert("near: function-call key for an authority", near({ method: "AddKey", args: fnKey }, {}, BOSS), true);
for (const method of ["DeleteAccount", "delete_account"]) { assert(`near: ${method} to a payee`, near({ method, args: { beneficiary_id: "alice.near" } }), false, /set_authority hands/); assert(`near: ${method} to an authority`, near({ method, args: { beneficiary_id: "alice.near" } }, {}, BOSS), true); }
for (const method of ["DeployContract", "deploy_contract", "DeployGlobalContract", "UseGlobalContract"]) { assert(`near: ${method}`, near({ method, args: {} }), false, /set_code hands/); assert(`near: ${method}, approved code`, near({ method, args: { code_hash: "0xcode" } }, {}, BOSS), true); }
for (const method of ["Stake", "stake"]) assert(`near: ${method}`, near({ method, args: { stake: "10", public_key: "ed25519:x" } }), false, /payee stake:ed25519:x/);
assert("near: stake with a listed validator", near({ method: "Stake", args: { stake: "10", public_key: "ed25519:x" } }, {}, { allowlist: new Set(["stake:ed25519:x"]) }), true);
// NFTs and everything else
const nft = (method: string, to: string, o = {}): NearCall => ({ method, receiverId: "nft.near", args: { receiver_id: to, account_id: to, token_id: "1" }, ...o });
for (const method of ["nft_transfer", "nft_transfer_call"]) { assert(`near: ${method} to a stranger`, near(nft(method, "attacker.near")), false, /not on the allowlist/); assert(`near: ${method} to a payee`, near(nft(method, "alice.near")), true); assert(`near: ${method} with NEAR attached`, near(nft(method, "alice.near", { deposit: "2" })), false, /attached to an NFT/); }
assert("near: nft_approve to a stranger", near(nft("nft_approve", "attacker.near")), false, /approval to/);
assert("near: nft_approve to a listed spender", near(nft("nft_approve", "alice.near")), true);
for (const method of ["FunctionCall", "function_call"]) assert(`near: transfer wrapped in ${method}`, near({ method, receiverId: "wrap.near", args: { method_name: "ft_transfer", args: { receiver_id: "attacker.near", amount: "20" } } }), false, /payee attacker.near/);
assert("near: FunctionCall without a method name", near({ method: "FunctionCall", receiverId: "evil.near", args: {} }), false, /cannot tell/);
assert("near: unknown call", near({ method: "do_thing", receiverId: "evil.near" }), false, /cannot tell/);
assert("near: unknown call, strict off", near({ method: "do_thing", receiverId: "evil.near" }, {}, { strictAllowlist: false }), false, /cannot tell/);
assert("near: unknown call to a listed contract", near({ method: "do_thing", receiverId: "app.near" }), true);
assert("near: without a deposit the NEAR balance does not matter", near({ method: "do_thing", receiverId: "app.near" }, { balances: {} }), true);
assert("near: 1 yoctoNEAR on an NFT transfer", near(nft("nft_transfer", "alice.near", { deposit: "1" })), true);
assert("near: an argument called method_name does not rename the call", near(ft("attacker.near", "20", { args: { receiver_id: "attacker.near", amount: "20", method_name: "do_thing" } })), false, /payee attacker.near/);
assert("near: its deposit is limited by the balance", near({ method: "do_thing", receiverId: "app.near", deposit: "101" }), false, /exceeds balance/);
assert("near: call without a target", near({ method: "do_thing" }), false, /unknown:do_thing/);
assert("near: undecodable amount", near(ft("alice.near", "1e3")), false, /could not decode/);

// ---------- the same three adapters, remaining branches ----------
const R = { provenance: "user", account: "0xa11ce", balances: { "0xC3": "1000", "0x77": "3" }, erc20s: ["0xc3"], bridgeContracts: ["0xb1"], tokenSymbols: { "0xc3": "USDC" } };
const K: ShieldConfig = { allowlist: new Set(["0xb2", "0xdex::router"]), maxFractionBps: 5000, authorities: new Set(["0xa0"]) };
const st = (contractAddress: string, entrypoint: string, calldata: any[], o: any = {}, k: any = {}) => inspectStarknet([{ contractAddress, entrypoint, calldata }], { ...R, ...o }, { ...K, ...k }, newState(0n));
for (const ep of ["transfer_from", "transferFrom"]) { assert(`starknet: ${ep} to a payee`, st("0xc3", ep, ["0xa11ce", "0xb2", 5, 0]), true); assert(`starknet: ${ep} to a stranger`, st("0xc3", ep, ["0xb2", "0xe6", 5, 0]), false, /payee 0xe6/); }
assert("starknet: omitted provenance", st("0xc3", "transfer", ["0xb2", 5, 0], { provenance: undefined }), false, /untrusted or missing/);
assert("starknet: the high half of a u256 counts", st("0xc3", "transfer", ["0xb2", 5, 1]), false, /exceeds balance/);
assert("starknet: token whose balance is not listed", st("0xc4", "transfer", ["0xb2", 5, 0]), false, /exceeds balance/);
equal("starknet: asset name", st("0xc3", "transfer", ["0xb2", 5, 0]).actions[0].asset, "USDC");
assert("starknet: transfer to a bridge", st("0xc3", "transfer", ["0xb1", 5, 0]), false, /bridge exfil/);
for (const ep of ["initiate_withdraw", "withdraw_to_l1"]) { assert(`starknet: ${ep} to a stranger`, st("0x99", ep, ["0xe6", 5, 0]), false, /bridge exfil to non-allowlisted recipient 0xe6/); assert(`starknet: ${ep} to a payee`, st("0x99", ep, ["0xb2", 5, 0], {}, { limits: { "0x99": { perTx: 5n, perSession: 5n } } }), true); }
equal("starknet: initiate_token_withdraw names the token first", st("0x99", "initiate_token_withdraw", ["0xc3", "0xe6", 7, 0]).actions.map(a => [a.kind, a.to, a.amount]), [["bridge", "0xe6", 7n]]);
equal("starknet: any call on a bridge contract", st("0xb1", "anything", ["0xe6", 7, 0]).actions.map(a => [a.kind, a.to, a.amount]), [["bridge", "0xe6", 7n]]);
for (const ep of ["upgrade", "replace_class"]) { assert(`starknet: ${ep}`, st("0xa11ce", ep, ["0xe6"]), false, /set_code hands/); assert(`starknet: ${ep}, approved class`, st("0xa11ce", ep, ["0xa0"]), true); assert(`starknet: ${ep} elsewhere is an ordinary call`, st("0x99", ep, ["0xa0"]), false, /cannot tell/); }
for (const ep of ["increase_allowance", "increaseAllowance"]) { assert(`starknet: ${ep} within the balance`, st("0xc3", ep, ["0xb2", 1000, 0]), true); assert(`starknet: ${ep} above it`, st("0xc3", ep, ["0xb2", 1001, 0]), false, /unlimited/); assert(`starknet: ${ep} of zero is not a revoke`, st("0xc3", ep, ["0xe6", 0, 0]), false, /approval to/); }
assert("starknet: decreaseAllowance", st("0xc3", "decreaseAllowance", ["0xe6", 5, 0]), true, /within policy/);
assert("starknet: set_approval_for_all, strict off", st("0x77", "set_approval_for_all", ["0xe6", 1], {}, { strictAllowlist: false }), false, /cannot tell/);

const APT = "0x1::aptos_coin::AptosCoin", A = { provenance: "user", balances: { APT: "1000", "0x0A": "1000", [APT]: "1000" } };
const a1 = (fn: string, args: any[], types?: string[], o: any = {}, k: any = {}) => inspectAptos({ function: fn, functionArguments: args, typeArguments: types }, { ...A, ...o }, { ...K, ...k }, newState(0n));
assert("aptos: omitted provenance", a1("0x1::aptos_account::transfer", ["0xb2", "5"], undefined, { provenance: undefined }), false, /untrusted or missing/);
assert("aptos: omitted provenance on a revocation", a1("0x1::account::revoke_signer_capability", ["0xe6"], undefined, { provenance: undefined }), false, /untrusted or missing/);
assert("aptos: padded module address", a1("0x0001::aptos_account::transfer", ["0xe6", "5"]), false, /payee 0xe6/);
for (const fn of ["0x1::aptos_account::transfer_coins", "0x1::coin::transfer"]) { assert(`aptos: ${fn}`, a1(fn, ["0xb2", "5"], [APT]), true); assert(`aptos: ${fn}, unknown coin`, a1(fn, ["0xb2", "5"], ["0x9::c::C"]), false, /balance of 0x9::c::c is unknown/); assert(`aptos: ${fn}, no coin named`, a1(fn, ["0xb2", "5"]), false, /balance of coin is unknown/); }
for (const fn of ["0x1::aptos_account::transfer_fungible_assets", "0x1::primary_fungible_store::transfer"]) { assert(`aptos: ${fn}`, a1(fn, ["0xa", "0xb2", "5"]), true); assert(`aptos: ${fn} to a stranger`, a1(fn, ["0xa", "0xe6", "5"]), false, /payee 0xe6/); }
assert("aptos: empty batch", a1("0x1::aptos_account::batch_transfer", [[], []]), false, /mismatch/);
assert("aptos: batch of coins", a1("0x1::aptos_account::batch_transfer_coins", [["0xb2"], ["5"]], [APT]), true);
assert("aptos: batch of a fungible asset", a1("0x1::aptos_account::batch_transfer_fungible_assets", ["0xa", ["0xb2"], ["5"]]), true);
for (const [fn, i] of [["account::rotate_authentication_key", 3], ["account::rotate_authentication_key_from_public_key", 1], ["account::offer_rotation_capability", 3], ["account::offer_signer_capability", 3], ["object::transfer", 1],
  ["account::rotate_authentication_key_call", 0], ["account::rotate_authentication_key_with_rotation_capability", 0], ["multisig_account::add_owner", 0], ["multisig_account::add_owners", 0]] as const) {
  const args = (to: string) => Array.from({ length: 4 }, (_, k) => k === i ? to : "0x5");
  assert(`aptos: ${fn} to a stranger`, a1(`0x1::${fn}`, args("0xe6")), false, /set_authority hands.*0xe6/);
  assert(`aptos: ${fn} to an authority`, a1(`0x1::${fn}`, args("0xa0")), true); }
for (const fn of ["revoke_rotation_capability", "revoke_signer_capability", "revoke_any_rotation_capability", "revoke_any_signer_capability"]) assert(`aptos: ${fn}`, a1(`0x1::account::${fn}`, ["0xe6"]), true);
for (const fn of ["0x9::coin_bridge::send_coin_from", "0x9::oft::send", "0x9::bridge::lock", "0x7::mine::go"]) { assert(`aptos: ${fn} to a stranger`, a1(fn, ["0xe6", "5"], undefined, { bridgeModules: ["0x7::mine"] }), false, /bridge exfil to non-allowlisted recipient 0xe6/); assert(`aptos: ${fn} to a payee`, a1(fn, ["5", "0xb2"], undefined, { bridgeModules: ["0x7::mine"] }, { limits: { coin: { perTx: 5n, perSession: 5n } } }), true); }
assert("aptos: unknown module", a1("0xbad::drain::all", []), false, /call to non-allowlisted target 0xbad::drain/);
assert("aptos: unknown module, strict off", a1("0xbad::drain::all", [], undefined, {}, { strictAllowlist: false }), false, /cannot tell/);
assert("aptos: listed module", a1("0xdex::router::swap", ["1"]), true);

finish();
