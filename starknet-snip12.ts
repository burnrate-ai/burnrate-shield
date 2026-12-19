// Off-chain messages a Starknet account signs (SNIP-12) that hand power to someone else: outside executions (SNIP-9 v1 and
// v2, used by paymasters, AVNU gasless and relayers) and session-key grants (Argent, Braavos). Each hash is computed here
// from the message, so the integrator signs exactly what the Shield judged.
// Sources (read 2026-12-19, not from memory): SNIP-9 and SNIP-12 (github.com/starknet-io/SNIPs); argentlabs/argent-contracts-
// starknet src/outside_execution/outside_execution_hash.cairo, src/session/session_hash.cairo, lib/session/session.ts;
// myBraavos/braavos-account-cairo src/sessions/hash.cairo, src/utils/snip12.cairo. Checked against mainnet: the hashes of
// the outside executions in corpus/ verify their owners' signatures (starknet-corpus-test.ts), and starknet-test.ts pins
// the type hashes the specs print.
import { computeHashOnElements, keccak, poseidonHash, poseidonHashMany } from "@scure/starknet";
import { felt, hex, StarknetRefuse, type Num } from "./starknet-hash.js";

const enc = (s: string) => new TextEncoder().encode(s);
export const starknetKeccak = (s: string): bigint => keccak(enc(s));
export const shortString = (s: string): bigint => {
  if (s.length > 31 || !/^[\x20-\x7e]*$/.test(s)) throw new StarknetRefuse("not a short string");
  return BigInt("0x" + ([...enc(s)].map(b => b.toString(16).padStart(2, "0")).join("") || "0"));
};
const pedersenArray = (xs: bigint[]): bigint => BigInt(computeHashOnElements(xs) as string);
const MESSAGE = shortString("StarkNet Message");
// SNIP-12 `selector`: a function name is hashed (starknet_keccak); a felt is taken as the selector itself
export const selectorFelt = (v: unknown): bigint => typeof v === "string" && !/^(0x[0-9a-fA-F]+|\d+)$/.test(v.trim()) ? starknetKeccak(v.trim()) : felt(v, "selector");
const U64 = 1n << 64n, U128 = 1n << 128n;

// ---- type hashes (each string is the encode_type the contracts hash; starknet-test.ts checks the values SNIP-9 prints)
export const TYPE = {
  domainRev0: starknetKeccak("StarkNetDomain(name:felt,version:felt,chainId:felt)"),
  domainRev1: starknetKeccak('"StarknetDomain"("name":"shortstring","version":"shortstring","chainId":"shortstring","revision":"shortstring")'),
  outsideRev0: starknetKeccak("OutsideExecution(caller:felt,nonce:felt,execute_after:felt,execute_before:felt,calls_len:felt,calls:OutsideCall*)OutsideCall(to:felt,selector:felt,calldata_len:felt,calldata:felt*)"),
  outsideCallRev0: starknetKeccak("OutsideCall(to:felt,selector:felt,calldata_len:felt,calldata:felt*)"),
  outsideRev1: starknetKeccak('"OutsideExecution"("Caller":"ContractAddress","Nonce":"felt","Execute After":"u128","Execute Before":"u128","Calls":"Call*")"Call"("To":"ContractAddress","Selector":"selector","Calldata":"felt*")'),
  callRev1: starknetKeccak('"Call"("To":"ContractAddress","Selector":"selector","Calldata":"felt*")'),
  argentSession: starknetKeccak('"Session"("Expires At":"timestamp","Allowed Methods":"merkletree","Metadata":"string","Session Key":"felt")'),
  argentAllowedMethod: starknetKeccak('"Allowed Method"("Contract Address":"ContractAddress","selector":"selector")'),
  braavosU256: starknetKeccak('"u256"("low":"u128","high":"u128")'),
  braavosValidation: starknetKeccak('"CalldataValidation"("Offset":"u128","Value":"felt","Validation Type":"u128")'),
  braavosMethodV1: starknetKeccak('"AllowedMethod"("Contract Address":"ContractAddress","Selector":"selector")'),
  braavosMethodV2: starknetKeccak('"AllowedMethod"("Contract Address":"ContractAddress","Selector":"selector","Calldata Validations":"CalldataValidation*")"CalldataValidation"("Offset":"u128","Value":"felt","Validation Type":"u128")'),
  braavosTokenAmount: starknetKeccak('"TokenAmount"("token_address":"ContractAddress","amount":"u256")"u256"("low":"u128","high":"u128")'),
  braavosSessionV1: starknetKeccak('"SessionExecution"("Owner Public Key":"felt","Execute After":"timestamp","Execute Before":"timestamp","STRK Gas Limit":"u128","Allowed Methods":"AllowedMethod*","Spending Limits":"TokenAmount*")"AllowedMethod"("Contract Address":"ContractAddress","Selector":"selector")"TokenAmount"("token_address":"ContractAddress","amount":"u256")"u256"("low":"u128","high":"u128")'),
  braavosSessionV2: starknetKeccak('"SessionExecution"("Owner Public Key":"felt","Execute After":"timestamp","Execute Before":"timestamp","STRK Gas Limit":"u128","Allowed Methods":"AllowedMethod*","Spending Limits":"TokenAmount*")"AllowedMethod"("Contract Address":"ContractAddress","Selector":"selector","Calldata Validations":"CalldataValidation*")"CalldataValidation"("Offset":"u128","Value":"felt","Validation Type":"u128")"TokenAmount"("token_address":"ContractAddress","amount":"u256")"u256"("low":"u128","high":"u128")'),
};

// SNIP-12 revision 1 domain. Argent and Braavos pass version and revision as plain numbers where the type says shortstring
// (a Braavos quirk both kept), so `version` here is the felt the contract hashes.
const domainRev1 = (name: string, version: bigint, chain: bigint) => poseidonHashMany([TYPE.domainRev1, shortString(name), version, chain, 1n]);
const messageRev1 = (domain: bigint, account: bigint, struct: bigint) => poseidonHashMany([MESSAGE, domain, account, struct]);

// ---- SNIP-9 outside execution
export interface OutsideCall { to: string; selector: string; calldata: string[] }
export interface OutsideExecution { caller: string; nonce: string; execute_after: bigint; execute_before: bigint; calls: OutsideCall[] }
export const ANY_CALLER = hex(shortString("ANY_CALLER"));

// The `outside_execution` argument as the account reads it from calldata (Serde: caller, nonce, execute_after: u64,
// execute_before: u64, calls: Span<Call>), then the signature (a felt array). Nothing may follow.
export function decodeOutsideExecution(calldata: Num[]): { execution: OutsideExecution; signature: string[] } {
  const d = calldata.map((x, i) => felt(x, `outside execution calldata[${i}]`));
  let i = 0;
  const take = () => { if (i >= d.length) throw new StarknetRefuse("outside execution calldata is shorter than its fields"); return d[i++]; };
  const u64 = () => { const x = take(); if (x >= U64) throw new StarknetRefuse("an outside execution time is not a u64"); return x; };
  const caller = hex(take()), nonce = hex(take()), execute_after = u64(), execute_before = u64();
  const n = take();
  if (n > 256n) throw new StarknetRefuse("more calls than this decoder reads");
  const calls: OutsideCall[] = [];
  for (let k = 0n; k < n; k++) {
    const to = hex(take()), sel = hex(take()), len = take();
    const data: string[] = [];
    for (let m = 0n; m < len; m++) data.push(hex(take()));
    calls.push({ to, selector: sel, calldata: data });
  }
  const sigLen = take();
  if (sigLen > 64n) throw new StarknetRefuse("outside execution signature is longer than this decoder reads");
  const signature: string[] = [];
  for (let m = 0n; m < sigLen; m++) signature.push(hex(take()));
  if (i !== d.length) throw new StarknetRefuse("outside execution calldata is longer than its fields");
  return { execution: { caller, nonce, execute_after, execute_before, calls }, signature };
}

// The message hash the account checks the signature against. v1 = SNIP-12 revision 0 (Pedersen), v2 = revision 1 (Poseidon).
export function outsideExecutionHash(e: OutsideExecution, account: Num, chain: bigint, version: 1 | 2): bigint {
  const acct = felt(account, "account"), caller = felt(e.caller, "caller"), nonce = felt(e.nonce, "nonce");
  const after = felt(e.execute_after, "execute_after"), before = felt(e.execute_before, "execute_before");
  if (after >= U64 || before >= U64) throw new StarknetRefuse("an outside execution time is not a u64");
  const calls = e.calls.map((c, k) => ({ to: felt(c.to, `calls[${k}].to`), sel: felt(c.selector, `calls[${k}].selector`), data: c.calldata.map((x, m) => felt(x, `calls[${k}].calldata[${m}]`)) }));
  if (version === 1) {
    const callHashes = calls.map(c => pedersenArray([TYPE.outsideCallRev0, c.to, c.sel, BigInt(c.data.length), pedersenArray(c.data)]));
    const struct = pedersenArray([TYPE.outsideRev0, caller, nonce, after, before, BigInt(calls.length), pedersenArray(callHashes)]);
    const domain = pedersenArray([TYPE.domainRev0, shortString("Account.execute_from_outside"), 1n, chain]);
    return pedersenArray([MESSAGE, domain, acct, struct]);
  }
  if (version !== 2) throw new StarknetRefuse("outside execution version must be 1 or 2");
  const callHashes = calls.map(c => poseidonHashMany([TYPE.callRev1, c.to, c.sel, poseidonHashMany(c.data)]));
  const struct = poseidonHashMany([TYPE.outsideRev1, caller, nonce, after, before, poseidonHashMany(callHashes)]);
  return messageRev1(domainRev1("Account.execute_from_outside", 2n, chain), acct, struct);
}

// ---- SNIP-12 helpers for the session messages
// merkletree: leaves hashed pairwise (smaller first) with the two-input Poseidon hash, an odd leaf paired with 0 (starknet.js MerkleTree, which
// Argent's own session library uses to build the root its accounts check proofs against).
export function merkleRoot(leaves: bigint[]): bigint {
  if (!leaves.length) throw new StarknetRefuse("a merkle tree without leaves");
  let level = leaves;
  while (level.length > 1) {
    const next: bigint[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const a = level[i], b = i + 1 < level.length ? level[i + 1] : 0n;
      next.push(a < b ? poseidonHash(a, b) : poseidonHash(b, a));
    }
    level = next;
  }
  return level[0];
}
// string (revision 1): the Cairo ByteArray serialization (full 31-byte words, pending word, its length), hashed.
export function byteArrayHash(s: string): bigint {
  const b = enc(s), words: bigint[] = [];
  const word = (x: Uint8Array) => x.length ? BigInt("0x" + [...x].map(v => v.toString(16).padStart(2, "0")).join("")) : 0n;
  let i = 0;
  for (; i + 31 <= b.length; i += 31) words.push(word(b.subarray(i, i + 31)));
  const pending = b.subarray(i);
  return poseidonHashMany([BigInt(words.length), ...words, word(pending), BigInt(pending.length)]);
}

// ---- Argent session (account 0.4 / 0.5): signed by an owner and a guardian. On chain the account checks only the
// contract and selector of each call (merkle proof), the expiry and the signatures; the metadata (token limits, max fee) is
// checked off chain by Argent's guardian, not by the account.
export interface ArgentSession { expiresAt: Num; allowedMethods: { contract: string; selector: string }[]; metadata: string; sessionKeyGuid: Num }
export const argentMethodLeaf = (contract: Num, selector: Num) => poseidonHashMany([TYPE.argentAllowedMethod, felt(contract, "contract"), selectorFelt(selector)]);
export function argentSessionHash(s: ArgentSession, account: Num, chain: bigint): bigint {
  const expires = felt(s.expiresAt, "expiresAt");
  if (expires >= U64) throw new StarknetRefuse("session expiry is not a u64");
  if (typeof s.metadata !== "string") throw new StarknetRefuse("session metadata is not a string");
  const root = merkleRoot(s.allowedMethods.map(m => argentMethodLeaf(m.contract, m.selector)));
  return argentSessionHashOf(expires, root, byteArrayHash(s.metadata), felt(s.sessionKeyGuid, "sessionKeyGuid"), account, chain);
}
// the same from the fields the account stores (the transaction's session token carries these, not the method list)
export const argentSessionHashOf = (expires: bigint, root: bigint, metadataHash: bigint, guid: bigint, account: Num, chain: bigint): bigint =>
  messageRev1(domainRev1("SessionAccount.session", shortString("1"), chain), felt(account, "account"), poseidonHashMany([TYPE.argentSession, expires, root, metadataHash, guid]));

// ---- Braavos session (SessionExecute v1 = `session_execute`, v2 = `session_execute_v2` with calldata validations): signed
// by the owner; the account checks the window, each call against the allowed methods (by hash), and caps transfer /
// approve / increase_allowance amounts of the tokens in `spendingLimits` and the fee by `gasLimit`.
export interface BraavosMethod { contract: string; selector: string; validations?: { offset: number; value: string }[] }
export interface BraavosSession {
  version: 1 | 2; sessionPubKey: Num; executeAfter: Num; executeBefore: Num; gasLimit: Num;
  allowedMethods: BraavosMethod[]; spendingLimits: { token: string; amount: bigint }[];
}
export function braavosMethodGuid(m: BraavosMethod, version: 1 | 2): bigint {
  const base = [version === 1 ? TYPE.braavosMethodV1 : TYPE.braavosMethodV2, felt(m.contract, "contract"), selectorFelt(m.selector)];
  if (version === 1) { if (m.validations?.length) throw new StarknetRefuse("a v1 Braavos session has no calldata validations"); return poseidonHashMany(base); }
  const v = (m.validations ?? []).map(x => { const off = felt(x.offset, "offset"); if (off >= 1n << 32n) throw new StarknetRefuse("validation offset is not a u32"); return poseidonHashMany([TYPE.braavosValidation, off, felt(x.value, "value"), 0n]); });
  return poseidonHashMany([...base, poseidonHashMany(v)]);
}
export const braavosLimitHash = (token: bigint, amount: bigint): bigint => {
  if (typeof amount !== "bigint" || amount < 0n || amount >= 1n << 256n) throw new StarknetRefuse("spending limit is not a u256");
  return poseidonHashMany([TYPE.braavosTokenAmount, token, poseidonHashMany([TYPE.braavosU256, amount % U128, amount / U128])]);
};
export function braavosSessionHash(s: BraavosSession, account: Num, chain: bigint): bigint {
  const after = felt(s.executeAfter, "executeAfter"), before = felt(s.executeBefore, "executeBefore"), gas = felt(s.gasLimit, "gasLimit");
  if (after >= U64 || before >= U64) throw new StarknetRefuse("session window is not a u64");
  if (gas >= U128) throw new StarknetRefuse("session gas limit is not a u128");
  const limits = s.spendingLimits.map(l => braavosLimitHash(felt(l.token, "token"), l.amount));
  return braavosSessionHashOf(s.version, felt(s.sessionPubKey, "sessionPubKey"), after, before, gas, s.allowedMethods.map(m => braavosMethodGuid(m, s.version)), limits, account, chain);
}
// the same from the method hashes the account receives in session_execute (`limits` already hashed as TokenAmounts)
export function braavosSessionHashOf(version: 1 | 2, pubKey: bigint, after: bigint, before: bigint, gas: bigint, guids: bigint[], limits: bigint[], account: Num, chain: bigint): bigint {
  const struct = poseidonHashMany([version === 1 ? TYPE.braavosSessionV1 : TYPE.braavosSessionV2, pubKey, after, before, gas, poseidonHashMany(guids), poseidonHashMany(limits)]);
  return messageRev1(domainRev1("Account.execute_session", version === 1 ? 2n : 3n, chain), felt(account, "account"), struct);
}
