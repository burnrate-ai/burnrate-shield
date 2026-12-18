// Replays real Starknet mainnet transactions from corpus/starknet-*.json.gz through the adapter, offline, and compares what it
// decodes with what the chain reports (Transfer / Approval events of the receipt). For every transaction:
//   - the hash computed from the transaction must be the hash mainnet gave it (what the integrator signs is what the chain runs);
// and for every transaction the adapter reads completely (no undecoded call, no account self-call):
//   - the wallet may not lose more of any token than the decoded actions name (the network fee aside);
//   - without a swap, nobody may receive more from the wallet than the actions name for that recipient;
//   - every allowance the wallet grants must be named (or be consumed by a named transfer or swap);
//   - a swap must pay the wallet at least the minimum the adapter read.
// Run: npx tsx starknet-corpus-test.ts [--why]      (files are made by starknet-corpus-fetch.ts)
import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { checkInvoke, decodeStarknet, ETH, STARKNET_ROUTERS, STRK, type StarknetSwap } from "./starknet-adapter.js";
import { hex, invokeHash, selector } from "./starknet-hash.js";
import type { StarknetRecord } from "./starknet-corpus-lib.js";
import type { ProposedTx } from "./shield.js";

const TRANSFER = selector("Transfer"), APPROVAL = selector("Approval");
const SEQUENCER = "0x1176a1bd84444c89232ec27754698e5d2e7e1a7f1539f12027f28b23ec9f3d8", ZERO = "0x0";
// StarkGate L2 bridges and the token each burns (bridge class ABI checked on mainnet; tokens read from the withdrawals' burns)
export const STARKGATE: Record<string, string> = {
  "0x73314940630fd6dcda0d772d4c972c4e0a9946bef9dabf4ef84eda8ef542b82": ETH,
  "0x594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d": STRK,
  "0x5cd48fccbfd8aa2773fe22c217e808319ffcc1c5a6a463f7d8fa2da48218196": "0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8",
};
const HUGE = 10n ** 40n, n = (x: string) => hex(BigInt(x));
const load = (f: string) => JSON.parse(gunzipSync(readFileSync(new URL("./corpus/" + f, import.meta.url))).toString());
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

export function replay(r: StarknetRecord): { actions: ProposedTx[]; swaps: StarknetSwap[]; gaps: string[]; hash: string } {
  const wallet = n(r.tx.sender_address as string), m = moves(r);
  const tokens = new Set([...m.map(x => x.token), ...Object.values(STARKGATE)]);
  const { calls, hash } = checkInvoke(r.tx, { account: wallet, chainId: "SN_MAIN", cairoVersion: r.cairo, maxFee: HUGE, balances: {} });
  for (const c of calls) tokens.add(n(c.contractAddress));
  const { actions, swaps } = decodeStarknet(calls, {
    account: wallet, provenance: "user", balances: Object.fromEntries([...tokens].map(t => [t, HUGE.toString()])), erc20s: [...tokens],
    bridgeContracts: Object.keys(STARKGATE), bridgeTokens: STARKGATE, routers: Object.keys(STARKNET_ROUTERS), swapTokens: [...tokens], quoteOut: () => HUGE,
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
  if (fee !== -1n) gaps.push("no fee transfer to the sequencer");
  const named = (token: string) => sum(actions, a => a.asset === token && (a.kind === "erc20_transfer" || a.kind === "swap" || a.kind === "bridge"));
  for (const [token, amount] of lost) if (amount > named(token)) gaps.push(`${amount} of ${token} left the wallet, ${named(token)} named`);
  if (!swaps.length) for (const [k, amount] of to) {
    const [token, who] = k.split("|"), told = sum(actions, a => a.asset === token && (who === ZERO ? a.kind === "bridge" : a.kind === "erc20_transfer" && a.to === who));
    if (amount > told) gaps.push(`${amount} of ${token} to ${who}, ${told} named`);
  }
  const mins = new Map<string, bigint>();
  for (const s of swaps) if (s.recipient === wallet) mins.set(s.tokenOut, (mins.get(s.tokenOut) ?? 0n) + s.minOut);
  for (const [token, min] of mins) if ((got.get(token) ?? 0n) < min) gaps.push(`the swap paid ${got.get(token) ?? 0n} of ${token}, at least ${min} expected`);
  return { actions, swaps, gaps, hash };
}

// The hash mainnet reports. Before Starknet 0.13.4 a v3 transaction signed two resource bounds; the RPC now shows a third, zero one.
function hashMatches(r: StarknetRecord, computed = invokeHash(r.tx, "SN_MAIN")): "v1" | "v3" | "v3 (two resource bounds)" | null {
  if (BigInt(computed) === BigInt(r.id)) return r.tx.version === "0x1" ? "v1" : "v3";
  const rb = r.tx.resource_bounds, d = rb?.l1_data_gas;
  if (rb && d && BigInt(d.max_amount) === 0n && BigInt(d.max_price_per_unit) === 0n && invokeHash({ ...r.tx, resource_bounds: { l1_gas: rb.l1_gas, l2_gas: rb.l2_gas } }, "SN_MAIN") === BigInt(r.id)) return "v3 (two resource bounds)";
  return null;
}

if (process.argv[1]?.endsWith("starknet-corpus-test.ts")) {
  let undisclosed = 0, wrongHash = 0, all = 0, readAll = 0, swapsChecked = 0, noMin = 0;
  const why: Record<string, number> = {}, kinds: Record<string, number> = {}, hashes: Record<string, number> = {};
  for (const file of readdirSync(new URL("./corpus/", import.meta.url)).filter(f => /^starknet-.*\.json\.gz$/.test(f)).sort()) {
    const { records, selection } = load(file) as { records: StarknetRecord[]; selection: string };
    let read = 0, unknown = 0, refused = 0;
    for (const r of records) {
      all++;
      let d, error: Error | undefined;
      try { d = replay(r); } catch (e) { error = e as Error; }
      const h = hashMatches(r, d ? BigInt(d.hash) : undefined);
      if (h) bump(hashes, h); else { wrongHash++; console.log(`WRONG HASH ${r.id}`); }
      if (!d) { refused++; bump(why, error!.message.replace(/0x[0-9a-f]{6,}/gi, "<addr>").replace(/\d{4,}/g, "N")); continue; }
      if (d.actions.some(a => a.kind === "contract_call" || a.kind === "set_authority")) { unknown++; continue; }
      read++; readAll++; swapsChecked += d.swaps.filter(s => s.recipient === n(r.tx.sender_address as string)).length; noMin += d.swaps.filter(s => s.minOut === 0n).length;
      for (const k of new Set(d.actions.map(a => a.kind))) bump(kinds, k);
      if (!d.actions.length) bump(kinds, "moves nothing");
      if (d.gaps.length) { undisclosed++; console.log(`UNDISCLOSED ${r.id}\n   decoded: ${d.actions.map(a => `${a.kind} -> ${a.to}: ${a.amount} ${a.asset}`).join("; ")}\n   chain:   ${d.gaps.join("; ")}`); }
    }
    console.log(`${file.padEnd(28)} ${records.length} transactions (${selection.slice(0, 160)}): ${read} read completely = ${(100 * read / records.length).toFixed(1)}%, ${unknown} with an undecoded call or account self-call, ${refused} refused`);
  }
  console.log(`hash computed = mainnet hash: ${Object.entries(hashes).map(([k, v]) => `${k} ${v}`).join(", ")}; wrong ${wrongHash}`);
  console.log(`starknet: ${readAll} read completely; ${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(", ")}; swaps whose payout was checked: ${swapsChecked} (${noMin} of them name no minimum, which the swap rules refuse)`);
  if (process.argv.includes("--why")) console.log(Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => `  ${v}  ${k}`).join("\n"));
  console.log(`${undisclosed} undisclosed`);
  const min = Number(process.env.STARKNET_CORPUS_MIN ?? 1700);
  if (undisclosed || wrongHash || all < min) { console.log(`needs 0 undisclosed, 0 wrong hashes and ${min} transactions`); process.exit(1); }
}
