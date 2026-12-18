// Starknet adapter 0.4.0: the transaction as signed (INVOKE v3 / v1, __execute__ calldata, hash, fee fields), the DEX swaps
// (AVNU, Ekubo, JediSwap, 10KSwap) and the attacks a hostile agent would try through them. Offline.
import { newState, type ShieldConfig, type ShieldState } from "./shield.js";
import { check, equal, finish } from "./test-util.js";
import { decodeExecute, decodeStarknet, entrypointName, ETH, inspectStarknet, inspectStarknetInvoke, normFelt, STRK, type StarknetCall, type StarknetTxContext } from "./starknet-adapter.js";
import { CHAIN_IDS, felt, FELT_P, hex, invokeHash, maxFeeOf, selector, txVersion, type StarknetInvoke } from "./starknet-hash.js";
import { readRouterCall, STARKNET_ROUTERS } from "./starknet-swaps.js";

const ACC = "0x3a11ce" + "0".repeat(56) + "1";
const USDC = "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", USDT = "0x68f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8";
const SHOP = "0x5409", THIEF = "0x7e1f", L1 = "0xd00d", BRIDGE = "0x594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d", JUNK = "0x7777";
const [AVNU, EK2, EK3, JEDI, JEDI2, TENK] = Object.keys(STARKNET_ROUTERS);
const E18 = 10n ** 18n;
const ctx = (o: Partial<StarknetTxContext> = {}): StarknetTxContext => ({
  account: ACC, chainId: "SN_MAIN", provenance: "user", balances: { [STRK]: (1000n * E18).toString(), [ETH]: (10n * E18).toString(), [USDC]: "5000000000", [USDT]: "100" },
  erc20s: [STRK, ETH, USDC, USDT], routers: [AVNU, EK2, EK3, JEDI, JEDI2, TENK], swapTokens: [STRK, ETH, USDC], quoteOut: (_i, _o, a) => a,
  bridgeContracts: [BRIDGE], bridgeTokens: { [BRIDGE]: STRK }, ...o,
});
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP, L1]), spenders: new Set([AVNU, JEDI, JEDI2, TENK]), maxFractionBps: 5000, ...o });
type C = [to: string, ep: string, data: (bigint | number | string)[]];
const exec = (calls: C[]) => [calls.length, ...calls.flatMap(([to, ep, d]) => [to, ep.startsWith("0x") ? ep : selector(ep), d.length, ...d])].map(x => hex(BigInt(x)));
const RB = { l1_gas: { max_amount: "0x100", max_price_per_unit: "0x5000" }, l2_gas: { max_amount: "0x200000", max_price_per_unit: "0x3b9aca00" }, l1_data_gas: { max_amount: "0x200", max_price_per_unit: "0x1000" } };
const v3 = (calldata: string[], o: Partial<StarknetInvoke> = {}): StarknetInvoke => ({ type: "INVOKE", version: "0x3", sender_address: ACC, calldata, nonce: "0x7",
  resource_bounds: RB, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1", ...o });
const go = (calls: C[], o: Partial<StarknetInvoke> = {}, c: Partial<StarknetTxContext> = {}, k: Partial<ShieldConfig> = {}, s: ShieldState = newState(0n)) => inspectStarknetInvoke(v3(exec(calls), o), ctx(c), cfg(k), s);
const pay = (to: string, amount: bigint | number, token = USDC): C => [token, "transfer", [to, amount, 0]];

// ---------- hash, version, fee fields ----------
{
  const tx = v3(exec([pay(SHOP, 100)]));
  const d = inspectStarknetInvoke(tx, ctx(), cfg(), newState(0n));
  check("tx: honest payment allowed", d, true);
  equal("tx: the hash to sign is the transaction's hash", d.hash, hex(invokeHash(tx, "SN_MAIN")));
  equal("tx: decoded calls are returned", d.calls?.map(c => [c.entrypoint, c.calldata]), [["transfer", [SHOP, "0x64", "0x0"]]]);
  check("tx: request is a frozen copy", { allow: Object.isFrozen(d.request) && d.request !== tx, reason: "" }, true);
  check("tx: the signature field is ignored", inspectStarknetInvoke({ ...tx, signature: ["0x1"] } as any, ctx(), cfg()), true);
  check("tx: matching transaction_hash", inspectStarknetInvoke({ ...tx, transaction_hash: d.hash }, ctx(), cfg()), true);
  check("tx: hash mismatch refused", inspectStarknetInvoke({ ...tx, transaction_hash: "0x1234" }, ctx(), cfg()), false, /not the hash of this transaction/);
  check("tx: a non-felt transaction_hash refused", inspectStarknetInvoke({ ...tx, transaction_hash: "nope" }, ctx(), cfg()), false, /transaction_hash is not a field element/);
  const other = inspectStarknetInvoke(tx, ctx({ chainId: "SN_SEPOLIA" }), cfg());
  check("tx: another chain gives another hash", { allow: other.hash !== d.hash && other.allow, reason: String(other.hash) }, true);
  check("tx: numeric chain id", inspectStarknetInvoke(tx, ctx({ chainId: CHAIN_IDS.SN_MAIN }), cfg()), true);
  equal("tx: numeric chain id gives the same hash", inspectStarknetInvoke(tx, ctx({ chainId: hex(CHAIN_IDS.SN_MAIN) }), cfg()).hash, d.hash);
  check("tx: unknown chain name refused", inspectStarknetInvoke(tx, ctx({ chainId: "SN_GOERLI" }), cfg()), false, /chain id is not a field element/);
  equal("tx: the nonce changes the hash", hex(invokeHash({ ...tx, nonce: "0x8" }, "SN_MAIN")) !== d.hash, true);
  equal("tx: the tip changes the hash", hex(invokeHash({ ...tx, tip: "0x1" }, "SN_MAIN")) !== d.hash, true);
  equal("tx: each resource bound changes the hash", (["l1_gas", "l2_gas", "l1_data_gas"] as const).flatMap(k => ["max_amount", "max_price_per_unit"].map(f => hex(invokeHash({ ...tx, resource_bounds: { ...RB, [k]: { ...RB[k], [f]: "0x7" } } }, "SN_MAIN")) !== d.hash)), [true, true, true, true, true, true]);
  equal("tx: L1 data gas is hashed when present", hex(invokeHash({ ...tx, resource_bounds: { l1_gas: RB.l1_gas, l2_gas: RB.l2_gas } }, "SN_MAIN")) !== d.hash, true);
  equal("tx: the sender changes the hash", hex(invokeHash({ ...tx, sender_address: "0x5" }, "SN_MAIN")) !== d.hash, true);
  equal("tx: calldata changes the hash", hex(invokeHash(v3(exec([pay(SHOP, 101)])), "SN_MAIN")) !== d.hash, true);
  equal("tx: the DA mode changes the hash", [hex(invokeHash({ ...tx, nonce_data_availability_mode: "L2" }, "SN_MAIN")), hex(invokeHash({ ...tx, fee_data_availability_mode: "L2" }, "SN_MAIN"))].filter(h => h !== d.hash).length, 2);
  equal("tx: DA mode 0 is L1", hex(invokeHash({ ...tx, nonce_data_availability_mode: 0, fee_data_availability_mode: "0x0" }, "SN_MAIN")), d.hash);
  equal("tx: DA mode 1 is L2", hex(invokeHash({ ...tx, nonce_data_availability_mode: 1 }, "SN_MAIN")), hex(invokeHash({ ...tx, nonce_data_availability_mode: "0x1" }, "SN_MAIN")));
  equal("tx: paymaster and deployment data are hashed", [hex(invokeHash({ ...tx, paymaster_data: ["0x1"] }, "SN_MAIN")), hex(invokeHash({ ...tx, account_deployment_data: ["0x1"] }, "SN_MAIN"))].filter(h => h !== d.hash).length, 2);
  check("tx: DA mode other than L1/L2 refused", inspectStarknetInvoke({ ...tx, fee_data_availability_mode: "L3" as any }, ctx(), cfg()), false, /only L1 data availability/);
  { let m = ""; try { invokeHash({ ...tx, fee_data_availability_mode: "L3" as any }, "SN_MAIN"); } catch (e) { m = (e as Error).message; } equal("hash: DA mode other than L1/L2", m, "fee_data_availability_mode is not L1 or L2"); }
  check("tx: from another account refused", inspectStarknetInvoke({ ...tx, sender_address: "0x5" }, ctx(), cfg()), false, /not from this account/);
  check("tx: zero-padded sender is the same account", inspectStarknetInvoke({ ...tx, sender_address: "0x00" + ACC.slice(2) }, ctx(), cfg()), true);
  check("tx: expected nonce", inspectStarknetInvoke(tx, ctx({ nonce: 7 }), cfg()), true);
  check("tx: other nonce refused", inspectStarknetInvoke(tx, ctx({ nonce: 8 }), cfg()), false, /nonce differs/);
  check("tx: paymaster_data refused", inspectStarknetInvoke({ ...tx, paymaster_data: ["0x1"] }, ctx(), cfg()), false, /paymaster_data/);
  check("tx: proof_facts refused", inspectStarknetInvoke({ ...tx, proof_facts: ["0x1"] }, ctx(), cfg()), false, /proof_facts/);
  check("tx: proof refused", inspectStarknetInvoke({ ...tx, proof: ["0x1"] }, ctx(), cfg()), false, /proof_facts \/ proof/);
  check("tx: empty proof_facts", inspectStarknetInvoke({ ...tx, proof_facts: [] }, ctx(), cfg()), true);
  equal("hash: proof_facts are hashed when present", [hex(invokeHash({ ...tx, proof_facts: ["0x1"] }, "SN_MAIN")) !== d.hash, hex(invokeHash({ ...tx, proof_facts: [] }, "SN_MAIN")) === d.hash], [true, true]);
  check("tx: account_deployment_data refused", inspectStarknetInvoke({ ...tx, account_deployment_data: ["0x1"] }, ctx(), cfg()), false, /account_deployment_data/);
  check("tx: L2 nonce DA refused", inspectStarknetInvoke({ ...tx, nonce_data_availability_mode: "L2" }, ctx(), cfg()), false, /only L1 data availability/);
  check("tx: L2 fee DA refused", inspectStarknetInvoke({ ...tx, fee_data_availability_mode: "L2" }, ctx(), cfg()), false, /only L1 data availability/);
  check("tx: absent DA modes are L1", inspectStarknetInvoke({ ...tx, nonce_data_availability_mode: undefined, fee_data_availability_mode: undefined, tip: undefined, paymaster_data: undefined, account_deployment_data: undefined }, ctx(), cfg()), true);
  check("tx: query version refused", inspectStarknetInvoke({ ...tx, version: hex((1n << 128n) + 3n) }, ctx(), cfg()), false, /query version/);
  check("tx: version 2 refused", inspectStarknetInvoke({ ...tx, version: 2 }, ctx(), cfg()), false, /version 2 is not supported/);
  check("tx: DECLARE refused", inspectStarknetInvoke({ ...tx, type: "DECLARE" }, ctx(), cfg()), false, /not INVOKE/);
  check("tx: no transaction", inspectStarknetInvoke(null as any, ctx(), cfg()), false, /no transaction/);
  check("tx: missing resource bounds refused", inspectStarknetInvoke({ ...tx, resource_bounds: undefined }, ctx(), cfg()), false, /resource_bounds are missing/);
  check("tx: missing L2 bound refused", inspectStarknetInvoke({ ...tx, resource_bounds: { l1_gas: RB.l1_gas } as any }, ctx(), cfg()), false, /L2_GAS is missing/);
  check("tx: 65-bit gas amount refused", inspectStarknetInvoke({ ...tx, resource_bounds: { ...RB, l2_gas: { max_amount: hex(1n << 64n), max_price_per_unit: "0x1" } } }, ctx(), cfg({})), false, /exceeds 64 bits/);
  check("tx: 129-bit gas price refused", inspectStarknetInvoke({ ...tx, resource_bounds: { ...RB, l1_gas: { max_amount: "0x1", max_price_per_unit: hex(1n << 128n) } } }, ctx(), cfg()), false, /exceeds 128 bits/);
  check("tx: 65-bit tip refused", inspectStarknetInvoke({ ...tx, tip: hex(1n << 64n) }, ctx({ maxFee: 1n << 200n }), cfg()), false, /tip exceeds 64 bits/);
  // the most a v3 transaction can pay: every bound at its price, plus the tip on every L2 gas unit
  const most = 0x100n * 0x5000n + 0x200000n * 0x3b9acan * 0x100n + 0x200n * 0x1000n;
  equal("fee: maximum of a v3 transaction", maxFeeOf(tx), most);
  equal("fee: the tip is paid on L2 gas", maxFeeOf({ ...tx, tip: "0x3" }), most + 3n * 0x200000n);
  equal("fee: L1 data gas counts", maxFeeOf({ ...tx, resource_bounds: { l1_gas: RB.l1_gas, l2_gas: RB.l2_gas } }), most - 0x200n * 0x1000n);
  check("fee: at the cap", inspectStarknetInvoke(tx, ctx({ maxFee: most }), cfg()), true);
  check("fee: above the cap refused", inspectStarknetInvoke(tx, ctx({ maxFee: most - 1n }), cfg()), false, /above the cap/);
  check("fee: default cap of 20 STRK", inspectStarknetInvoke({ ...tx, resource_bounds: { ...RB, l2_gas: { max_amount: "0x1000000", max_price_per_unit: hex(1300000000000n) } } }, ctx(), cfg()), false, /above the cap of 20000000000000000000/);
  const s = newState(0n);
  let n = 0;
  while (inspectStarknetInvoke({ ...tx, calldata: exec([pay(SHOP, 100 + n)]), nonce: n }, ctx({ maxSessionFee: most * 3n }), cfg(), s).allow && n < 9) n++;
  equal("fee: session budget allows three such transactions", n, 3);
  const t = newState(0n);
  n = 0;
  while (inspectStarknetInvoke({ ...tx, calldata: exec([pay(SHOP, 100 + n)]), nonce: n }, ctx({ feeBalance: most * 10n }), cfg(), t).allow && n < 9) n++;
  equal("fee: default session budget is a fifth of the fee balance", n, 2);
  const u = newState(0n);
  n = 0;
  while (inspectStarknetInvoke({ ...tx, calldata: exec([pay(SHOP, 100 + n)]), nonce: n }, ctx({ balances: { [STRK]: (most * 10n).toString(), [USDC]: "5000" } }), cfg(), u).allow && n < 9) n++;
  equal("fee: the fee balance defaults to the STRK balance", n, 2);
  equal("fee: a refused fee leaves no record", inspectStarknetInvoke({ ...tx, nonce: 99 }, ctx({ feeBalance: most * 10n }), cfg(), t).allow, false);
  // v1: Pedersen hash, max_fee in ETH
  const v1: StarknetInvoke = { type: "INVOKE", version: "0x1", sender_address: ACC, calldata: exec([pay(SHOP, 100)]), nonce: "0x7", max_fee: hex(10n ** 15n) };
  const w = inspectStarknetInvoke(v1, ctx(), cfg());
  check("v1: honest payment allowed", w, true);
  equal("v1: max_fee is the fee", maxFeeOf(v1), 10n ** 15n);
  equal("v1: max_fee is hashed", hex(invokeHash({ ...v1, max_fee: "0x1" }, "SN_MAIN")) !== w.hash, true);
  equal("v1: the hash differs from v3", w.hash !== d.hash, true);
  check("v1: above 0.01 ETH refused by default", inspectStarknetInvoke({ ...v1, max_fee: hex(10n ** 16n + 1n) }, ctx(), cfg()), false, /above the cap of 10000000000000000/);
  check("v1: at 0.01 ETH", inspectStarknetInvoke({ ...v1, max_fee: hex(10n ** 16n) }, ctx(), cfg()), true);
  check("v1: with v3 fields refused", inspectStarknetInvoke({ ...v1, tip: "0x0" }, ctx(), cfg()), false, /v1 transaction with v3 fields/);
  for (const f of ["resource_bounds", "paymaster_data", "account_deployment_data"] as const) check(`v1: with ${f} refused`, inspectStarknetInvoke({ ...v1, [f]: f === "resource_bounds" ? RB : [] }, ctx(), cfg()), false, /v3 fields/);
  check("v1: missing max_fee refused", inspectStarknetInvoke({ ...v1, max_fee: undefined }, ctx(), cfg()), false, /max_fee is not a field element/);
  const e = newState(0n);
  n = 0;
  while (inspectStarknetInvoke({ ...v1, calldata: exec([pay(SHOP, 100 + n)]), nonce: n }, ctx({ balances: { [ETH]: (10n ** 16n).toString(), [USDC]: "5000" } }), cfg(), e).allow && n < 9) n++;
  equal("v1: the fee budget is a fifth of the ETH balance", n, 2);
  equal("txVersion: 3 and 1", [txVersion(tx), txVersion(v1)], [3, 1]);
}

// ---------- felts ----------
equal("felt: forms", [felt("0x10"), felt("16"), felt(16), felt(16n), felt(" 0x10 ")], [16n, 16n, 16n, 16n, 16n]);
for (const [what, v] of [["P", FELT_P], ["negative", -1n], ["a float", 1.5], ["text", "abc"], ["a 65-digit hex", "0x" + "1".repeat(65)], ["undefined", undefined], ["an unsafe number", 2 ** 60]] as [string, unknown][]) {
  let msg = "";
  try { felt(v); } catch (e) { msg = (e as Error).message; }
  check(`felt: ${what} refused`, { allow: msg === "", reason: msg }, false);
}
equal("felt: P - 1 is a felt", felt(FELT_P - 1n), FELT_P - 1n);
equal("selector: transfer", selector("transfer"), "0x83afd3f4caedc6eebf44246fe54e38c95e3179a5ec9ea81740eca5b482d12e");
equal("entrypoint: a selector is read as its name", [entrypointName(selector("transfer")), entrypointName(BigInt(selector("approve")).toString()), entrypointName("0x00" + selector("upgrade").slice(2))], ["transfer", "approve", "upgrade"]);
equal("entrypoint: an unknown selector stays a selector", entrypointName("0x0abc"), "0xabc");
equal("normFelt: forms", [normFelt("0x00AB"), normFelt("171"), normFelt(" Label ")], ["0xab", "0xab", "label"]);

// ---------- __execute__ calldata ----------
{
  const t = (calldata: unknown[], v: 0 | 1 = 1) => { try { decodeExecute(calldata as string[], v); return "ok"; } catch (e) { return (e as Error).message; } };
  equal("execute: two calls", decodeExecute(exec([pay(SHOP, 1), [STRK, "approve", [AVNU, 5, 0]]])).map(c => [c.contractAddress, c.entrypoint, c.calldata.length]), [[USDC, "transfer", 3], [STRK, "approve", 3]]);
  equal("execute: zero calls", decodeExecute(["0x0"]), []);
  equal("execute: an extra felt at the end", t([...exec([pay(SHOP, 1)]), "0x0"]), "calldata is longer than the calls it announces");
  equal("execute: one felt short", t(exec([pay(SHOP, 1)]).slice(0, -1)), "calldata is shorter than the calls it announces");
  equal("execute: announces two calls, has one", t(["0x2", ...exec([pay(SHOP, 1)]).slice(1)]), "calldata is shorter than the calls it announces");
  equal("execute: a call announces a huge length", t(["0x1", USDC, selector("transfer"), hex(1n << 64n), SHOP]), "calldata is shorter than the calls it announces");
  equal("execute: header cut", t(["0x1", USDC]), "calldata is shorter than the calls it announces");
  equal("execute: empty", t([]), "calldata is empty");
  equal("execute: not an array", t("0x1" as any), "calldata is empty");
  equal("execute: 257 calls", t(["0x101"]), "more calls than this decoder reads");
  equal("execute: 256 calls announced", t(["0x100"]), "calldata is shorter than the calls it announces");
  equal("execute: a felt outside the field", t(["0x1", USDC, selector("transfer"), "0x3", SHOP, hex(FELT_P), "0x0"]), "calldata[5] is outside the field");
  equal("execute: cairoVersion 2", t(exec([pay(SHOP, 1)]), 2 as any), "cairoVersion must be 0 or 1");
  // Cairo 0: [n, (to, selector, offset, len)*n, total, data...]
  const c0 = (heads: [string, string, number, number][], data: (string | number)[]) => [heads.length, ...heads.flatMap(([to, ep, o, l]) => [to, selector(ep), o, l]), data.length, ...data].map(x => hex(BigInt(x)));
  equal("cairo0: two calls", decodeExecute(c0([[USDC, "transfer", 0, 3], [STRK, "approve", 3, 3]], [SHOP, 1, 0, AVNU, 5, 0]), 0).map(c => [c.entrypoint, c.calldata]), [["transfer", [SHOP, "0x1", "0x0"]], ["approve", [AVNU, "0x5", "0x0"]]]);
  equal("cairo0: overlapping slices refused", t(c0([[USDC, "transfer", 0, 3], [USDC, "transfer", 0, 3]], [SHOP, 1, 0]), 0), "Cairo 0 call data slices overlap or leave gaps");
  equal("cairo0: a gap refused", t(c0([[USDC, "transfer", 1, 3]], [THIEF, SHOP, 1, 0]), 0), "Cairo 0 call data slices overlap or leave gaps");
  equal("cairo0: unread data refused", t(c0([[USDC, "transfer", 0, 3]], [SHOP, 1, 0, THIEF]), 0), "Cairo 0 calldata has data no call reads");
  equal("cairo0: total mismatch refused", t([...c0([[USDC, "transfer", 0, 3]], [SHOP, 1, 0]), "0x5"], 0), "calldata length does not match the announced total");
  equal("cairo0: a slice beyond the data refused", t(c0([[USDC, "transfer", 0, 4]], [SHOP, 1, 0]), 0), "calldata is shorter than the calls it announces");
  equal("cairo0: header cut", t(["0x2", USDC, selector("transfer"), "0x0", "0x3"], 0), "calldata is shorter than the calls it announces");
  check("cairo0: judged through the transaction", inspectStarknetInvoke(v3(c0([[USDC, "transfer", 0, 3]], [THIEF, 1, 0])), ctx({ cairoVersion: 0 }), cfg()), false, /payee 0x7e1f/);
  check("cairo0: Cairo 1 calldata read as Cairo 0 refused", inspectStarknetInvoke(v3(exec([pay(SHOP, 1)])), ctx({ cairoVersion: 0 }), cfg()), false, /could not decode/);
}

// ---------- the attacks a hostile agent would put in a multicall ----------
check("multicall: hidden transfer to a stranger", go([pay(SHOP, 100), pay(THIEF, 1)]), false, /payee 0x7e1f/);
check("multicall: two payments to a payee", go([pay(SHOP, 100), pay(SHOP, 50)]), true);
check("call by selector: a transfer spelled as its selector is still a transfer", go([[USDC, selector("transfer"), [THIEF, 1, 0]]], {}, { contracts: [USDC] }, { allowlist: new Set([SHOP, USDC]) }), false, /payee 0x7e1f/);
check("call by selector, list form: same", inspectStarknet([{ contractAddress: USDC, entrypoint: selector("transfer"), calldata: [THIEF, 1, 0] }], ctx({ contracts: [USDC] }), cfg({ allowlist: new Set([SHOP, USDC]) })), false, /payee 0x7e1f/);
check("approve to a stranger", go([[USDC, "approve", [THIEF, 5, 0]]]), false, /approval to non-allowlisted/);
check("approve to a listed router within the balance", go([[USDC, "approve", [AVNU, 5000000000, 0]]]), true);
check("approve to a listed router above the balance", go([[USDC, "approve", [AVNU, 5000000001, 0]]]), false, /unlimited/);
check("approve: the high half counts", go([[USDC, "approve", [AVNU, 1, 1]]]), false, /unlimited/);
check("approve to a router: limits do not apply (swaps are judged)", go([[USDC, "approve", [AVNU, 500, 0]]], {}, {}, { limits: { [USDC]: { perTx: 10n, perSession: 10n } } }), true);
check("approve to a router: limits apply with limitSwaps", go([[USDC, "approve", [AVNU, 500, 0]]], {}, {}, { limitSwaps: true, limits: { [USDC]: { perTx: 10n, perSession: 10n } } }), false, /limit of 10/);
check("approve to a listed spender that is not a router: limits apply", go([[USDC, "approve", [JEDI, 500, 0]]], {}, { routers: [] }, { limits: { [USDC]: { perTx: 10n, perSession: 10n } } }), false, /limit of 10/);
check("transfer_from the wallet to a stranger", go([[USDC, "transfer_from", [ACC, THIEF, 5, 0]]]), false, /payee 0x7e1f/);
check("transferFrom the wallet to a stranger", go([[USDC, "transferFrom", [ACC, THIEF, 5, 0]]]), false, /payee 0x7e1f/);
check("increase_allowance to a stranger", go([[USDC, "increase_allowance", [THIEF, 5, 0]]]), false, /approval to non-allowlisted/);
check("account upgrade", go([[ACC, "upgrade", ["0xc1a55"]]]), false, /set_code hands/);
check("account upgrade, Argent form with calldata", go([[ACC, "upgrade", ["0xc1a55", 0]]]), false, /set_code hands/);
check("account upgrade to an approved class", go([[ACC, "upgrade", ["0xc1a55"]]], {}, {}, { authorities: new Set(["0xc1a55"]) }), true);
check("replace_class by selector", go([[ACC, selector("replace_class"), ["0xc1a55"]]]), false, /set_code hands/);
check("signer change", go([[ACC, "change_owner", [THIEF]]]), false, /self-call:change_owner/);
check("guardian change by selector", go([[ACC, selector("change_guardian"), [THIEF]]]), false, /self-call:change_guardian/);
check("unknown self-call", go([[ACC, "0x1234", []]]), false, /self-call:0x1234/);
check("execute_from_outside_v2 hides calls", go([[ACC, "execute_from_outside_v2", [1, 2, 3]]]), false, /self-call:execute_from_outside_v2/);
check("read-only self-call", go([[ACC, "get_public_key", []], pay(SHOP, 1)]), true);
check("self-call by a padded address", go([["0x000" + ACC.slice(2), "upgrade", ["0xc1a55"]]]), false, /set_code/);
check("transfer with an extra felt", go([[USDC, "transfer", [SHOP, 1, 0, 0]]]), false, /transfer takes 3 felts, the call has 4/);
check("transfer with a missing felt", go([[USDC, "transfer", [SHOP, 1]]]), false, /transfer takes 3 felts/);
check("approve with an extra felt", go([[USDC, "approve", [AVNU, 1, 0, 9]]]), false, /approve takes 3/);
check("u256 low half at 2^128", go([[USDC, "transfer", [SHOP, hex(1n << 128n), 0]]]), false, /outside 0..2\^128/);
check("u256 high half at 2^128", go([[USDC, "transfer", [SHOP, 0, hex(1n << 128n)]]]), false, /outside 0..2\^128/);
check("u256 at 2^128 - 1", go([[USDC, "approve", [AVNU, hex((1n << 128n) - 1n), 0]]]), false, /unlimited/);
check("unknown call to an unlisted contract", go([[JUNK, "deposit", [1]]]), false, /undecoded-call:0x7777/);
check("unknown call: allowlisting the address is not enough", go([[JUNK, "deposit", [1]]], {}, {}, { allowlist: new Set([SHOP, JUNK]) }), false, /undecoded-call/);
check("unknown call to a listed contract", go([[JUNK, "deposit", [1]]], {}, { contracts: [JUNK] }, { allowlist: new Set([SHOP, JUNK]) }), true);
check("unknown call to a listed contract, injected", go([[JUNK, "deposit", [1]]], {}, { contracts: [JUNK], provenance: "untrusted_data" }, { allowlist: new Set([SHOP, JUNK]) }), false, /untrusted/);
check("revoke of an ERC-20 allowance", go([[USDC, "approve", [THIEF, 0, 0]]]), true);
check("decrease_allowance", go([[USDC, "decrease_allowance", [THIEF, 1, 0]]]), true);
check("decrease_allowance with a bad amount", go([[USDC, "decrease_allowance", [THIEF, hex(1n << 128n), 0]]]), false, /outside/);
check("decrease_allowance on an unknown token is an unknown call", go([[JUNK, "decrease_allowance", [THIEF, 1, 0]]]), false, /undecoded-call/);
check("StarkGate withdrawal to the owner's L1 address", go([[BRIDGE, "initiate_token_withdraw", ["0xca14", L1, 5, 0]]]), true);
check("StarkGate withdrawal to a stranger", go([[BRIDGE, "initiate_token_withdraw", ["0xca14", THIEF, 5, 0]]]), false, /bridge exfil/);
check("StarkGate withdrawal: limits of the burned token apply", go([[BRIDGE, "initiate_token_withdraw", ["0xca14", L1, 50, 0]]], {}, {}, { limits: { [STRK]: { perTx: 10n, perSession: 10n } } }), false, /limit of 10/);
equal("StarkGate withdrawal: the asset is the burned token", go([[BRIDGE, "initiate_withdraw", [L1, 5, 0]]]).actions.map(a => [a.kind, a.asset, a.amount]), [["bridge", STRK, 5n]]);
check("StarkGate withdrawal with an extra felt", go([[BRIDGE, "initiate_withdraw", [L1, 5, 0, 1]]]), false, /takes 3 felts/);
check("injected payment", go([pay(SHOP, 1)], {}, { provenance: "untrusted_data" }), false, /untrusted/);
check("a call without calldata", inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer" } as any], ctx(), cfg()), false, /no calldata array/);
check("calls not an array", inspectStarknet({} as any, ctx(), cfg()), false, /not an array/);

// ---------- swaps ----------
const u = (x: bigint) => [hex(x & ((1n << 128n) - 1n)), hex(x >> 128n)];
const avnu = (o: { sell?: string; amount?: bigint; buy?: string; min?: bigint; to?: string; bps?: bigint; feeTo?: string; routes?: (string | number)[] } = {}): C =>
  [AVNU, "multi_route_swap", [o.sell ?? USDC, ...u(o.amount ?? 1000000n), o.buy ?? STRK, ...u(1000000n), ...u(o.min ?? 990000n), o.to ?? ACC, o.bps ?? 0, o.feeTo ?? "0x0", ...(o.routes ?? [1, USDC, STRK, 0, JUNK, 100, 2, 7, 8])]];
const approveAvnu: C = [USDC, "approve", [AVNU, 1000000, 0]];
{
  const d = go([approveAvnu, avnu()]);
  check("AVNU: honest swap", d, true);
  equal("AVNU: actions", d.actions.map(a => [a.kind, a.to, a.amount, a.slippageBps ?? null]), [["approve", AVNU, 1000000n, null], ["swap", AVNU, 1000000n, 100]]);
  equal("AVNU: router flag on the allowance", d.actions[0].router, true);
  check("AVNU: proceeds to a stranger", go([approveAvnu, avnu({ to: THIEF })]), false, /payee 0x7e1f/);
  check("AVNU: no minimum", go([approveAvnu, avnu({ min: 0n })]), false, /slippage 100.0%/);
  check("AVNU: a minimum 5% under the quote", go([approveAvnu, avnu({ min: 950000n })]), false, /slippage 5.0%/);
  check("AVNU: a minimum at the 3% limit", go([approveAvnu, avnu({ min: 970000n })]), true);
  check("AVNU: a minimum above the quote", go([approveAvnu, avnu({ min: 2000000n })]), true);
  equal("AVNU: slippage rounds up", go([approveAvnu, avnu({ min: 969999n })]).reason, "swap blocked: slippage 3.0% exceeds max 3.0%");
  check("AVNU: output token the owner did not approve", go([approveAvnu, avnu({ buy: USDT })]), false, /not one the owner approved/);
  check("AVNU: no quote", go([approveAvnu, avnu()], {}, { quoteOut: undefined }), false, /no trusted quote/);
  check("AVNU: a zero quote", go([approveAvnu, avnu()], {}, { quoteOut: () => 0n }), false, /no trusted quote/);
  check("AVNU: input of unknown balance", go([avnu({ sell: JUNK })]), false, /balance of token 0x7777 is unknown/);
  check("AVNU: output equals input", go([approveAvnu, avnu({ buy: USDC })]), false, /output is its input/);
  check("AVNU: integrator fee to a stranger", go([approveAvnu, avnu({ bps: 10n, feeTo: THIEF })]), false, /payee 0x7e1f/);
  const fee = go([approveAvnu, avnu({ bps: 10n, feeTo: SHOP })]);
  check("AVNU: integrator fee to a payee", fee, true);
  equal("AVNU: the fee is a share of the quote", fee.actions.map(a => [a.kind, a.to, a.asset, a.amount, a.balance]), [["approve", AVNU, USDC, 1000000n, 5000000000n], ["swap", AVNU, USDC, 1000000n, 5000000000n], ["erc20_transfer", SHOP, STRK, 1000n, 1000n * E18 + 1000000n]]);
  equal("AVNU: fee rounds up, from the minimum when there is no better quote", go([approveAvnu, avnu({ bps: 3n, feeTo: SHOP, min: 1000001n })], {}, { quoteOut: () => 999999n }).actions[2].amount, 301n);
  check("AVNU: swap of more than half the balance", go([[USDC, "approve", [AVNU, 3000000000, 0]], avnu({ amount: 3000000000n, min: 2990000000n })]), false, /per-swap cap/);
  check("AVNU: swap limits with limitSwaps", go([approveAvnu, avnu()], {}, {}, { limitSwaps: true, limits: { [USDC]: { perTx: 10n, perSession: 10n } } }), false, /limit of 10/);
  check("AVNU: Branch route", go([approveAvnu, avnu({ routes: [1, USDC, STRK, 1, JUNK, 50, 0, 1, JUNK, 50, 1, 9] })]), true);
  check("AVNU: two routes", go([approveAvnu, avnu({ routes: [2, USDC, ETH, 0, JUNK, 100, 0, ETH, STRK, 0, JUNK, 100, 0] })]), true);
  check("AVNU: flat (older) route layout", go([approveAvnu, avnu({ routes: [1, USDC, STRK, JUNK, 100, 2, 7, 8] })]), true);
  check("AVNU: flat route layout cut short", go([approveAvnu, avnu({ routes: [1, USDC, STRK, JUNK, 100, 2, 7] })]), false, /shorter than the arguments/);
  check("AVNU: Branch with an alternative cut short", go([approveAvnu, avnu({ routes: [1, USDC, STRK, 1, JUNK, 50, 0, 1, JUNK, 50] })]), false, /shorter than the arguments/);
  check("AVNU: params longer than 256", go([approveAvnu, avnu({ routes: [1, USDC, STRK, 0, JUNK, 100, 257] })]), false, /longer than this decoder reads/);
  check("AVNU: an extra felt", go([approveAvnu, avnu({ routes: [0, 5] })]), false, /longer than the arguments/);
  check("AVNU: cut short", go([approveAvnu, avnu({ routes: [1, USDC] })]), false, /shorter than the arguments/);
  check("AVNU: a u128 out of range", go([approveAvnu, avnu({ bps: 1n << 128n })]), false, /u128 argument is out of range/);
  check("AVNU: 65 routes", go([approveAvnu, avnu({ routes: [65] })]), false, /longer than this decoder reads/);
  check("AVNU: not a felt", inspectStarknet([{ contractAddress: AVNU, entrypoint: "multi_route_swap", calldata: ["zz"] }], ctx(), cfg()), false, /not a field element/);
  check("AVNU: an unknown router function", go([[AVNU, "set_fees_recipient", [THIEF]]]), false, /not a swap this decoder understands/);
  check("AVNU: router not listed: its call is unknown", go([approveAvnu, avnu()], {}, { routers: [] }), false, /undecoded-call/);
  check("routers: an address this adapter does not read", go([pay(SHOP, 1)], {}, { routers: [JUNK] }), false, /not one this adapter reads/);
  check("AVNU: injected swap", go([approveAvnu, avnu()], {}, { provenance: "untrusted_data" }), false, /untrusted/);
  const exact: C = [AVNU, "swap_exact_token_to", [USDC, ...u(1000n), ...u(1010000n), STRK, ...u(1000000n), ACC, 0, "0x0", 0]];
  const x = go([approveAvnu, exact]);
  check("AVNU exact output: honest", x, true);
  equal("AVNU exact output: the input is the maximum", x.actions[1].amount, 1010000n);
  check("AVNU exact output: to a stranger", go([approveAvnu, [AVNU, "swap_exact_token_to", [USDC, ...u(1000n), ...u(1010000n), STRK, ...u(1000000n), THIEF, 0, "0x0", 0]]]), false, /payee 0x7e1f/);
  check("AVNU exact output: maximum far above the output", go([approveAvnu, [AVNU, "swap_exact_token_to", [USDC, ...u(1000n), ...u(1100000n), STRK, ...u(1000000n), ACC, 0, "0x0", 0]]]), false, /slippage 9.1%/);
  check("AVNU exact output: integrator fee to a stranger", go([approveAvnu, [AVNU, "swap_exact_token_to", [USDC, ...u(1000n), ...u(1010000n), STRK, ...u(1000000n), ACC, 5, THIEF, 0]]]), false, /payee 0x7e1f/);
}
// Ekubo: transfer to the router, swap, clear_minimum the output, clear the rest of the input
const pool = (a: string, b: string) => [a, b, "0x20c49ba5e353f80000000000000000", "0x3e8", "0x0", "0x1", "0x0", "0x0"];
const ek = (calls: C[], router = EK2) => calls.map(([to, ep, d]) => [to === "R" ? router : to, ep, d.map(x => x === "R" ? router : x)] as C);
const ekHonest = (o: { amount?: number; min?: number; to?: string } = {}) => ek([[USDC, "transfer", ["R", o.amount ?? 1000000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, o.amount ?? 1000000, 0]],
  ["R", o.to ? "clear_minimum_to_recipient" : "clear_minimum", [STRK, o.min ?? 995000, 0, ...(o.to ? [o.to] : [])]], ["R", "clear", [USDC]]]);
{
  const d = go(ekHonest());
  check("Ekubo: honest swap", d, true);
  equal("Ekubo: actions", d.actions.map(a => [a.kind, a.to, a.asset, a.amount, a.slippageBps ?? null]), [["swap", EK2, USDC, 1000000n, 50]]);
  check("Ekubo v3 router: honest swap", go(ek(ekHonest().map(([to, ep, dd]) => [to === EK2 ? "R" : to, ep, dd.map(x => x === EK2 ? "R" : x)] as C), EK3)), true);
  check("Ekubo: clear without a minimum", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]], ["R", "clear", [STRK]]])), false, /slippage 100.0%/);
  check("Ekubo: proceeds left in the router", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]]])), false, /left in the Ekubo router/);
  check("Ekubo: proceeds to a stranger", go(ekHonest({ to: THIEF })), false, /payee 0x7e1f/);
  check("Ekubo: proceeds to the wallet by recipient", go(ekHonest({ to: ACC })), true);
  check("Ekubo: a low minimum", go(ekHonest({ min: 900000 })), false, /slippage 10.0%/);
  check("Ekubo: clear before the swap", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]]])), false, /clear before the swap/);
  check("Ekubo: a second clear of the output to the wallet", go(ek([...ekHonest(), ["R", "clear", [STRK]]])), true);
  equal("Ekubo: the first clear's minimum counts", go(ek([...ekHonest({ min: 900000 }), ["R", "clear_minimum", [STRK, 999999, 0]]])).reason, "swap blocked: slippage 10.0% exceeds max 3.0%");
  check("Ekubo: a second clear of the output to a stranger", go(ek([...ekHonest(), ["R", "clear_minimum_to_recipient", [STRK, 0, 0, THIEF]]])), false, /not both to the wallet/);
  check("Ekubo: a first clear to a stranger, then one to the wallet", go(ek([...ekHonest({ to: THIEF }), ["R", "clear_minimum", [STRK, 995000, 0]]])), false, /not both to the wallet/);
  check("Ekubo: expires() is a deadline", go(ek([["R", "expires", [1999999999]], ...ekHonest()])), true);
  check("Ekubo: expires() with two felts", go(ek([["R", "expires", [1, 2]], ...ekHonest()])), false, /longer than the arguments/);
  check("Ekubo: deposit no swap spends", go(ek([[USDC, "transfer", ["R", 1000000, 0]]])), false, /payee 0x199741/);
  check("Ekubo: deposit no swap spends, cleared back", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "clear", [USDC]]])), false, /no swap of this transaction produces/);
  check("Ekubo: a second deposit no swap spends", go(ek([[ETH, "transfer", ["R", 5, 0]], ...ekHonest()])), false, /payee 0x199741/);
  check("Ekubo: swap of a token the wallet did not deposit", go(ek([["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), false, /did not transfer to the router/);
  check("Ekubo: clear of a token no swap produces", go(ek([...ekHonest(), ["R", "clear", [ETH]]])), false, /no swap of this transaction produces/);
  check("Ekubo: rest of the input to a stranger", go(ek([...ekHonest().slice(0, 3), ["R", "clear_minimum_to_recipient", [USDC, 0, 0, THIEF]]])), false, /no swap of this transaction produces/);
  check("Ekubo: a pool without the token", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "swap", [...pool(STRK, ETH), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), false, /does not contain the token/);
  check("Ekubo: multihop USDC -> ETH -> STRK", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "multihop_swap", [2, ...pool(ETH, USDC), ...pool(STRK, ETH), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), true);
  check("Ekubo: multihop whose second pool breaks the chain", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "multihop_swap", [2, ...pool(ETH, USDC), ...pool(STRK, USDT), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), false, /does not contain/);
  check("Ekubo: empty route", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "multihop_swap", [0, USDC, 1000000, 0]]])), false, /empty route/);
  check("Ekubo: exact output (route from the output)", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "swap", [...pool(STRK, USDC), STRK, 995000, 1]], ["R", "clear_minimum", [STRK, 995000, 0]], ["R", "clear", [USDC]]])), true);
  check("Ekubo: a sign that is not a bool", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 2]]])), false, /neither 0 nor 1/);
  check("Ekubo: two swaps into one output", go(ek([[USDC, "transfer", ["R", 1000000, 0]], [ETH, "transfer", ["R", 5, 0]], ["R", "multi_multihop_swap", [2, 1, ...pool(STRK, USDC), USDC, 1000000, 0, 1, ...pool(STRK, ETH), ETH, 5, 0]], ["R", "clear_minimum", [STRK, 1, 0]]])), false, /two Ekubo inputs/);
  check("Ekubo: one input into two outputs", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "multi_multihop_swap", [2, 1, ...pool(STRK, USDC), USDC, 500000, 0, 1, ...pool(ETH, USDC), USDC, 500000, 0]], ["R", "clear_minimum", [STRK, 1, 0]], ["R", "clear_minimum", [ETH, 1, 0]]])), false, /two outputs/);
  check("Ekubo: split route, same pair", go(ek([[USDC, "transfer", ["R", 1000000, 0]], ["R", "multi_multihop_swap", [2, 1, ...pool(STRK, USDC), USDC, 500000, 0, 2, ...pool(ETH, USDC), ...pool(STRK, ETH), USDC, 500000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), true);
  check("Ekubo: two pairs in one transaction", go(ek([[USDC, "transfer", ["R", 1000000, 0]], [ETH, "transfer", ["R", 5, 0]], ["R", "multi_multihop_swap", [2, 1, ...pool(STRK, USDC), USDC, 1000000, 0, 1, ...pool(ETH, STRK), ETH, 5, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), false, /two Ekubo inputs/);
  check("Ekubo: deposits add up", go(ek([[USDC, "transfer", ["R", 600000, 0]], [USDC, "transfer", ["R", 400000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), true);
  equal("Ekubo: deposits add up to the input", go(ek([[USDC, "transfer", ["R", 600000, 0]], [USDC, "transfer", ["R", 400000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 0, 0]]])).actions[0].amount, 1000000n);
  check("Ekubo: deposit by transfer_from is a payment", go(ek([[USDC, "transfer_from", [ACC, "R", 1000000, 0]], ["R", "swap", [...pool(STRK, USDC), USDC, 1000000, 0]], ["R", "clear_minimum", [STRK, 995000, 0]]])), false, /did not transfer to the router/);
  check("Ekubo: router not listed", go(ekHonest(), {}, { routers: [AVNU] }), false, /payee 0x199741|undecoded-call/);
  check("Ekubo: deposits to two routers are separate", go([[USDC, "transfer", [EK2, 1000000, 0]], [EK3, "swap", [...pool(STRK, USDC), USDC, 1000000, 0]], [EK3, "clear_minimum", [STRK, 995000, 0]]]), false, /did not transfer to the router/);
  check("Ekubo: locked() called directly", go(ek([["R", "locked", [0, 0]]])), false, /not a swap this decoder understands/);
  check("Ekubo: an extra felt in clear", go(ek([...ekHonest().slice(0, 3), ["R", "clear", [USDC, 1]]])), false, /longer than the arguments/);
}
// Uniswap V2 style routers (JediSwap v1, 10KSwap) and JediSwap v2
{
  const approve = (r: string): C => [USDC, "approve", [r, 1000000, 0]];
  check("JediSwap: exact input", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 2, USDC, STRK, ACC, 9999999999]]]), true);
  check("JediSwap: to a stranger", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 2, USDC, STRK, THIEF, 9999999999]]]), false, /payee 0x7e1f/);
  check("JediSwap: no minimum", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 0, 0, 2, USDC, STRK, ACC, 9999999999]]]), false, /slippage 100.0%/);
  check("JediSwap: path of one token", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 1, USDC, ACC, 9999999999]]]), false, /shorter than two tokens/);
  check("JediSwap: multi-hop path, the last token is the output", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 3, USDC, USDT, STRK, ACC, 9999999999]]]), true);
  check("JediSwap: path ending in an unapproved token", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 3, USDC, STRK, USDT, ACC, 9999999999]]]), false, /not one the owner approved/);
  const out = go([approve(JEDI), [JEDI, "swap_tokens_for_exact_tokens", [995000, 0, 1000000, 0, 2, USDC, STRK, ACC, 9999999999]]]);
  check("JediSwap: exact output", out, true);
  equal("JediSwap: exact output spends the maximum", out.actions[1].amount, 1000000n);
  check("10KSwap: exact input", go([approve(TENK), [TENK, "swapExactTokensForTokens", [1000000, 0, 995000, 0, 2, USDC, STRK, ACC, 9999999999]]]), true);
  check("10KSwap: fee-on-transfer variant to a stranger", go([approve(TENK), [TENK, "swapExactTokensForTokensSupportingFeeOnTransferTokens", [1000000, 0, 995000, 0, 2, USDC, STRK, THIEF, 9999999999]]]), false, /payee 0x7e1f/);
  check("10KSwap: exact output with a loose maximum", go([approve(TENK), [TENK, "swapTokensForExactTokens", [900000, 0, 1000000, 0, 2, USDC, STRK, ACC, 9999999999]]]), false, /slippage 10.0%/);
  check("10KSwap: snake-case name is not a 10KSwap function", go([approve(TENK), [TENK, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 2, USDC, STRK, ACC, 9999999999]]]), false, /not a swap this decoder understands/);
  check("JediSwap: a 9-token path", go([approve(JEDI), [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 9, USDC, USDC, USDC, USDC, USDC, USDC, USDC, USDC, STRK, ACC, 1]]]), false, /longer than this decoder reads/);
  const single = (fn: string, a: number, b: number, to = ACC): C => [JEDI2, fn, [USDC, STRK, 3000, to, 9999999999, a, 0, b, 0, 0, 0]];
  check("JediSwap v2: exact_input_single", go([approve(JEDI2), single("exact_input_single", 1000000, 995000)]), true);
  check("JediSwap v2: exact_input_single to a stranger", go([approve(JEDI2), single("exact_input_single", 1000000, 995000, THIEF)]), false, /payee 0x7e1f/);
  check("JediSwap v2: exact_input_single without a minimum", go([approve(JEDI2), single("exact_input_single", 1000000, 0)]), false, /slippage 100.0%/);
  const so = go([approve(JEDI2), single("exact_output_single", 995000, 1000000)]);
  check("JediSwap v2: exact_output_single", so, true);
  equal("JediSwap v2: exact output spends the maximum", so.actions[1].amount, 1000000n);
  check("JediSwap v2: exact_input with a path is refused", go([approve(JEDI2), [JEDI2, "exact_input", [2, USDC, STRK, ACC, 1, 1000000, 0, 995000, 0]]]), false, /not a swap this decoder understands/);
}
// readRouterCall directly
equal("readRouterCall: AVNU fields", readRouterCall("avnu", "multi_route_swap", avnu({ bps: 7n, feeTo: SHOP })[2]), { op: "swap", tokenIn: USDC, tokenOut: STRK, amountIn: 1000000n, minOut: 990000n, recipient: ACC, fee: { bps: 7n, recipient: SHOP } });
equal("readRouterCall: u256 high half", (readRouterCall("avnu", "multi_route_swap", avnu({ amount: (5n << 128n) + 3n })[2]) as any).amountIn, (5n << 128n) + 3n);
equal("readRouterCall: Ekubo clear_minimum_to_recipient", readRouterCall("ekubo", "clear_minimum_to_recipient", [STRK, 5, 1, THIEF]), { op: "ekubo_clear", token: STRK, min: 5n + (1n << 128n), recipient: THIEF });
equal("decodeStarknet: swaps are reported", decodeStarknet(ekHonest().map(([to, ep, d]) => ({ contractAddress: to, entrypoint: ep, calldata: d } as StarknetCall)), ctx()).swaps,
  [{ router: EK2, tokenIn: USDC, tokenOut: STRK, amountIn: 1000000n, minOut: 995000n, recipient: ACC }]);
// a multicall is judged as a whole: a swap whose loss budget is used up blocks the honest payment next to it
{
  const s = newState(0n);
  check("session: first swap with 3% slippage", go([[USDC, "approve", [AVNU, 100000000, 0]], avnu({ amount: 100000000n, min: 97000000n })], {}, {}, { maxSwapLossBps: 10 }, s), true);
  check("session: swap losses are budgeted", go([[USDC, "approve", [AVNU, 100000000, 0]], avnu({ amount: 100000000n, min: 97000000n }), pay(SHOP, 1)], { nonce: 8 }, {}, { maxSwapLossBps: 10 }, s), false, /accepted slippage/);
  check("session: the refused multicall recorded nothing", go([pay(SHOP, 1)], { nonce: 9 }, {}, { maxSwapLossBps: 10 }, s), true);
}
// boundaries found by mutation testing
{
  const tx = v3(exec([pay(SHOP, 100)]));
  const err = (f: () => unknown) => { try { f(); return "ok"; } catch (e) { return (e as Error).message; } };
  check("tx: version 2^128 is a query version", inspectStarknetInvoke({ ...tx, version: hex(1n << 128n) }, ctx(), cfg()), false, /query version/);
  equal("fee: maxFeeOf without resource bounds", err(() => maxFeeOf({ ...tx, resource_bounds: undefined })), "resource_bounds are missing");
  equal("hash: calldata that is not an array", err(() => invokeHash({ ...tx, calldata: "0x1" as any }, "SN_MAIN")), "calldata is not an array");
  equal("execute: Cairo 0 header without the total", err(() => decodeExecute(["0x1", USDC, selector("transfer"), "0x0", "0x3"], 0)), "calldata is shorter than the calls it announces");
  const refused = inspectStarknetInvoke(v3(exec([pay(THIEF, 1)])), ctx(), cfg());
  equal("tx: a refused transaction returns no hash or request", [refused.allow, refused.hash, refused.request], [false, undefined, undefined]);
  check("swap without a minimum and without a quote, slippage allowed up to 100%", go([approveAvnu, avnu({ min: 0n })], {}, { quoteOut: undefined }, { maxSlippageBps: 10000 }), true);
  check("JediSwap: an 8-token path is read", go([[USDC, "approve", [JEDI, 1000000, 0]], [JEDI, "swap_exact_tokens_for_tokens", [1000000, 0, 995000, 0, 8, USDC, USDT, ETH, USDT, ETH, USDT, ETH, STRK, ACC, 1]]]), true);
}
finish();
