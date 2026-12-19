// Replays real Starknet mainnet transactions from corpus/starknet-*.json.gz through the adapter, offline, and compares what it
// decodes with what the chain reports (Transfer / Approval events of the receipt). For every transaction:
//   - the hash computed from the transaction must be the hash mainnet gave it (what the integrator signs is what the chain runs);
// and for every transaction the adapter reads completely (no undecoded call, no account self-call):
//   - the wallet may not lose more of any token than the decoded actions name (the network fee aside);
//   - without a swap, nobody may receive more from the wallet than the actions name for that recipient (a deposit into the
//     wallet's own lending or staking position names the pool);
//   - every allowance the wallet grants must be named (or be consumed by a named transfer or swap);
//   - a swap must pay the wallet at least the minimum the adapter read.
// Run: npx tsx starknet-corpus-test.ts [--why]      (files are made by starknet-corpus-fetch.ts)
import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { checkInvoke, decodeOutsideExecution, decodeStarknet, entrypointName, ETH, outsideExecutionHash, STARKNET_ROUTERS, STRK, type StarknetCall, type StarknetSwap } from "./starknet-adapter.js";
import { CHAIN_IDS, hex, invokeHash, selector } from "./starknet-hash.js";
import type { StarknetRecord } from "./starknet-corpus-lib.js";
import type { ProposedTx } from "./shield.js";
import { poseidonHash, poseidonHashMany, Signature, verify } from "@scure/starknet";
import { decodeExecute, readBraavosRequest } from "./starknet-adapter.js";
import { argentMethodLeaf, argentSessionHashOf, braavosLimitHash, braavosMethodGuid, braavosSessionHashOf, selectorFelt } from "./starknet-snip12.js";
// a Stark ECDSA signature (r, s) by the key whose x coordinate is `key`, over `h`
const h64 = (x: bigint | string) => BigInt(x).toString(16).padStart(64, "0");
const signedBy = (h: bigint, key: string, r: string, s: string) => ["02", "03"].some(p => { try { return verify(new Signature(BigInt(r), BigInt(s)), h64(h), p + h64(key)); } catch { return false; } });

const TRANSFER = selector("Transfer"), APPROVAL = selector("Approval");
const SEQUENCER = "0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8", ZERO = "0x0";
// StarkGate L2 bridges and the token each burns (bridge class ABI checked on mainnet; tokens read from the withdrawals' burns)
export const STARKGATE: Record<string, string> = {
  "0x73314940630fd6dcda0d772d4c972c4e0a9946bef9dabf4ef84eda8ef542b82": ETH,
  "0x594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d": STRK,
  "0x5cd48fccbfd8aa2773fe22c217e808319ffcc1c5a6a463f7d8fa2da48218196": "0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8",
};
const MESSAGES = "starknet-messages.json.gz";
const HUGE = 10n ** 40n, n = (x: string) => hex(BigInt(x));
const load = (f: string) => JSON.parse(gunzipSync(readFileSync(new URL("./corpus/" + f, import.meta.url))).toString());
// lending and staking contracts the transactions call (read on mainnet, kept with the signed messages)
const PROTOCOLS: { stakingPools: Record<string, string>; vesuPools: string[] } = load(MESSAGES).protocols;
const bump = (o: Record<string, number>, k: string, by = 1) => { o[k] = (o[k] ?? 0) + by; };
const sum = (xs: ProposedTx[], f: (a: ProposedTx) => boolean) => xs.filter(f).reduce((s, a) => s + a.amount, 0n);

// Transfer / Approval in both layouts: Cairo 1 tokens index both addresses (keys), Cairo 0 tokens put them in the data.
function moves(r: StarknetRecord) {
  const out: { kind: "transfer" | "approval"; token: string; from: string; to: string; amount: bigint }[] = [];
  for (const [token, keys, data] of r.events) {
    const [a, b, lo, hi] = keys.length === 3 && data.length === 2 ? [keys[1], keys[2], data[0], data[1]] : keys.length === 1 && data.length === 4 ? data : [];
    if (a == null) continue;                                  // an NFT Transfer (token id in the keys) or another layout
    out.push({ kind: keys[0] === TRANSFER ? "transfer" : "approval", token: n(token), from: n(a), to: n(b), amount: BigInt(lo) + (BigInt(hi) << 128n) });
  }
  return out;
}

// An outside execution (SNIP-9) submitted by a relayer: the transaction's only call is execute_from_outside(_v2) on another
// account. Its calls run as that account, so they are replayed with that account as the wallet; the relayer pays the fee.
export function outsideOf(calls: StarknetCall[], sender: string): { account: string; version: 1 | 2; hash: bigint; signature: string[]; calls: StarknetCall[] } | null {
  if (calls.length !== 1 || n(calls[0].contractAddress) === sender) return null;
  const version = calls[0].entrypoint === "execute_from_outside_v2" ? 2 : calls[0].entrypoint === "execute_from_outside" ? 1 : 0;
  if (!version) return null;
  let decoded;
  try { decoded = decodeOutsideExecution(calls[0].calldata as string[]); } catch { return null; }   // a contract with the same function name and another layout
  const account = n(calls[0].contractAddress);
  return { account, version, hash: outsideExecutionHash(decoded.execution, account, CHAIN_IDS.SN_MAIN, version), signature: decoded.signature,
    calls: decoded.execution.calls.map(c => ({ contractAddress: c.to, entrypoint: entrypointName(c.selector), calldata: c.calldata })) };
}

export function replay(r: StarknetRecord): { actions: ProposedTx[]; swaps: StarknetSwap[]; gaps: string[]; hash: string; outside: ReturnType<typeof outsideOf> } {
  const sender = n(r.tx.sender_address as string);
  const { calls: signed, hash } = checkInvoke(r.tx, { account: sender, chainId: "SN_MAIN", cairoVersion: r.cairo, maxFee: HUGE, balances: {} });
  const outside = outsideOf(signed, sender), wallet = outside?.account ?? sender, calls = outside?.calls ?? signed, m = moves(r);
  const tokens = new Set([...m.map(x => x.token), ...Object.values(STARKGATE)]);
  for (const c of calls) tokens.add(n(c.contractAddress));
  const { actions, swaps } = decodeStarknet(calls, {
    account: wallet, provenance: "user", balances: Object.fromEntries([...tokens].map(t => [t, HUGE.toString()])), erc20s: [...tokens],
    bridgeContracts: Object.keys(STARKGATE), bridgeTokens: STARKGATE, routers: Object.keys(STARKNET_ROUTERS), swapTokens: [...tokens], quoteOut: () => HUGE,
    ...PROTOCOLS, allowBorrow: true,
  });
  const gaps: string[] = [], feeToken = r.fee[1] === "FRI" ? STRK : ETH;
  let fee = BigInt(r.fee[0]);
  const lost = new Map<string, bigint>(), to = new Map<string, bigint>(), got = new Map<string, bigint>();
  for (const x of m) {
    if (x.kind === "transfer" && x.from === wallet && x.token === feeToken && x.to === SEQUENCER && x.amount === fee) { fee = -1n; continue; }
    if (x.kind === "transfer" && x.from === wallet && x.to !== wallet) { lost.set(x.token, (lost.get(x.token) ?? 0n) + x.amount); to.set(`${x.token}|${x.to}`, (to.get(`${x.token}|${x.to}`) ?? 0n) + x.amount); }
    if (x.kind === "transfer" && x.to === wallet && x.from !== wallet) got.set(x.token, (got.get(x.token) ?? 0n) + x.amount);
    if (x.kind === "approval" && x.from === wallet && x.amount > 0n && !actions.some(a => a.asset === x.token && ((a.kind === "approve" && a.to === x.to) || a.kind === "erc20_transfer" || a.kind === "swap"))) gaps.push(`allowance of ${x.token} to ${x.to}`);
  }
  if (fee !== -1n && !outside) gaps.push("no fee transfer to the sequencer");
  const named = (token: string) => sum(actions, a => a.asset === token && (a.kind === "erc20_transfer" || a.kind === "swap" || a.kind === "bridge"));
  for (const [token, amount] of lost) if (amount > named(token)) gaps.push(`${amount} of ${token} left the wallet, ${named(token)} named`);
  if (!swaps.length) for (const [k, amount] of to) {
    const [token, who] = k.split("|"), told = sum(actions, a => a.asset === token && (who === ZERO ? a.kind === "bridge" : (a.kind === "erc20_transfer" || a.kind === "swap") && a.to === who));
    if (amount > told) gaps.push(`${amount} of ${token} to ${who}, ${told} named`);
  }
  const mins = new Map<string, bigint>();
  for (const s of swaps) if (s.recipient === wallet) mins.set(s.tokenOut, (mins.get(s.tokenOut) ?? 0n) + s.minOut);
  for (const [token, min] of mins) if ((got.get(token) ?? 0n) < min) gaps.push(`the swap paid ${got.get(token) ?? 0n} of ${token}, at least ${min} expected`);
  return { actions, swaps, gaps, hash, outside };
}

// The hash mainnet reports. Before Starknet 0.13.4 a v3 transaction signed two resource bounds; the RPC now shows a third, zero one.
function hashMatches(r: StarknetRecord, computed = invokeHash(r.tx, "SN_MAIN")): "v1" | "v3" | "v3 (two resource bounds)" | null {
  if (BigInt(computed) === BigInt(r.id)) return r.tx.version === "0x1" ? "v1" : "v3";
  const rb = r.tx.resource_bounds, d = rb?.l1_data_gas;
  if (rb && d && BigInt(d.max_amount) === 0n && BigInt(d.max_price_per_unit) === 0n && invokeHash({ ...r.tx, resource_bounds: { l1_gas: rb.l1_gas, l2_gas: rb.l2_gas } }, "SN_MAIN") === BigInt(r.id)) return "v3 (two resource bounds)";
  return null;
}

if (process.argv[1]?.endsWith("starknet-corpus-test.ts")) {
  const messages = load(MESSAGES) as { outsideKeys: Record<string, string>; braavos: { id: string; sender: string; calldata: string[]; sessionHash: string }[];
    argent: { id: string; sender: string; signature: string[]; tx: StarknetRecord["tx"] }[] };
  let undisclosed = 0, wrongHash = 0, all = 0, readAll = 0, swapsChecked = 0, noMin = 0, outside = 0, outsideSigned = 0, badSig = 0;
  const why: Record<string, number> = {}, kinds: Record<string, number> = {}, hashes: Record<string, number> = {};
  for (const file of readdirSync(new URL("./corpus/", import.meta.url)).filter(f => /^starknet-.*\.json\.gz$/.test(f) && f !== MESSAGES).sort()) {
    const { records, selection } = load(file) as { records: StarknetRecord[]; selection: string };
    let read = 0, unknown = 0, refused = 0;
    for (const r of records) {
      all++;
      let d, error: Error | undefined;
      try { d = replay(r); } catch (e) { error = e as Error; }
      const h = hashMatches(r, d ? BigInt(d.hash) : undefined);
      if (h) bump(hashes, h); else { wrongHash++; console.log(`WRONG HASH ${r.id}`); }
      if (d?.outside) {
        outside++;
        const key = messages.outsideKeys[d.outside.account], [rr, ss] = d.outside.signature;
        if (key && d.outside.signature.length === 2) { if (signedBy(d.outside.hash, key, rr, ss)) outsideSigned++; else { badSig++; console.log(`OUTSIDE EXECUTION HASH NOT SIGNED ${r.id}`); } }
      }
      if (!d) { refused++; bump(why, error!.message.replace(/0x[0-9a-f]{6,}/gi, "<addr>").replace(/\d{4,}/g, "N")); continue; }
      if (d.actions.some(a => a.kind === "contract_call" || a.kind === "set_authority")) { unknown++; continue; }
      read++; readAll++; swapsChecked += d.swaps.filter(s => s.recipient === (d.outside?.account ?? n(r.tx.sender_address as string))).length; noMin += d.swaps.filter(s => s.minOut === 0n).length;
      for (const k of new Set(d.actions.map(a => a.kind))) bump(kinds, k);
      if (!d.actions.length) bump(kinds, "moves nothing");
      if (d.gaps.length) { undisclosed++; console.log(`UNDISCLOSED ${r.id}\n   decoded: ${d.actions.map(a => `${a.kind} -> ${a.to}: ${a.amount} ${a.asset}`).join("; ")}\n   chain:   ${d.gaps.join("; ")}`); }
    }
    console.log(`${file.padEnd(28)} ${records.length} transactions (${selection.slice(0, 160)}): ${read} read completely = ${(100 * read / records.length).toFixed(1)}%, ${unknown} with an undecoded call or account self-call, ${refused} refused`);
  }
  console.log(`hash computed = mainnet hash: ${Object.entries(hashes).map(([k, v]) => `${k} ${v}`).join(", ")}; wrong ${wrongHash}`);
  console.log(`starknet: ${readAll} read completely; ${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")}; swaps whose payout was checked: ${swapsChecked} (${noMin} of them name no minimum, which the swap rules refuse)`);
  if (process.argv.includes("--why")) console.log(Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => `  ${v}  ${k}`).join("\n"));
  console.log(`outside executions replayed as their account: ${outside}; hash verified by the account owner's signature: ${outsideSigned} (the rest are signed by schemes this test does not check); signature mismatches: ${badSig}`);
  // Braavos sessions: the hash computed from session_execute(_v2) must be the one the account's SessionStarted event reports
  let sessionsOk = 0;
  for (const b of messages.braavos) {
    const [head, ...rest] = decodeExecute(b.calldata, 1), version = head.entrypoint === "session_execute" ? 1 : 2;
    const q = readBraavosRequest(head.calldata as string[], version);
    const h = braavosSessionHashOf(version, q.owner, q.after, q.before, q.gas, q.guids, q.limits.map(([t, a]) => braavosLimitHash(t, a)), b.sender, CHAIN_IDS.SN_MAIN);
    // each call's allowed-method hash, from its contract, selector and the validations of the method its hint names
    const guidsOk = rest.every((c, k) => braavosMethodGuid({ contract: c.contractAddress, selector: c.entrypoint, validations: (q.validations[q.hints[k]] ?? []).map(([o, v]) => ({ offset: Number(o), value: hex(BigInt(v)) })) }, version) === q.guids[q.hints[k]]);
    if (h === BigInt(b.sessionHash) && guidsOk) sessionsOk++; else console.log(`BRAAVOS SESSION HASH ${b.id}`);
  }
  // Argent sessions: the owner and guardian signed the session hash; the session key and guardian signed poseidon(tx hash,
  // session hash, cache guid); each call's merkle proof leads to the session's root
  for (const a of messages.argent) {
    const sig = a.signature.map(x => BigInt(x));
    let i = 1;
    const [expires, root, metadata, guid, cache] = sig.slice(i, i += 5), authLen = Number(sig[i++]), auth = sig.slice(i, i += authLen);
    const key = sig.slice(i, i += 4), guardian = sig.slice(i, i += 4), proofs: bigint[][] = [];
    for (let k = Number(sig[i++]); k > 0; k--) { const l = Number(sig[i++]); proofs.push(sig.slice(i, i += l)); }
    const txHash = invokeHash(a.tx, "SN_MAIN"), h = argentSessionHashOf(expires, root, metadata, guid, a.sender, CHAIN_IDS.SN_MAIN), inner = poseidonHashMany([txHash, h, cache]);
    const owners = [1, 5].filter(k => auth[k] === 0n && signedBy(h, hex(auth[k + 1]), hex(auth[k + 2]), hex(auth[k + 3]))).length;
    const merkle = decodeExecute(a.tx.calldata, 1).every((c, k) => proofs[k].reduce((x, p) => x < p ? poseidonHash(x, p) : poseidonHash(p, x), argentMethodLeaf(c.contractAddress, selectorFelt(c.entrypoint))) === root);
    if (txHash === BigInt(a.id) && owners === 2 && signedBy(inner, hex(key[1]), hex(key[2]), hex(key[3])) && signedBy(inner, hex(guardian[1]), hex(guardian[2]), hex(guardian[3])) && merkle) sessionsOk++;
    else console.log(`ARGENT SESSION ${a.id}`);
  }
  console.log(`session messages from mainnet: ${sessionsOk} of ${messages.braavos.length + messages.argent.length} hashes verified (${messages.braavos.length} Braavos, ${messages.argent.length} Argent)`);
  console.log(`${undisclosed} undisclosed`);
  const min = Number(process.env.STARKNET_CORPUS_MIN ?? 1700);
  if (undisclosed || wrongHash || badSig || all < min || sessionsOk !== messages.braavos.length + messages.argent.length || outsideSigned < 600) { console.log(`needs 0 undisclosed, 0 wrong hashes and ${min} transactions`); process.exit(1); }
}
