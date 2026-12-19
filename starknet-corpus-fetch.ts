// Builds the pinned corpus of real Starknet mainnet transactions that starknet-corpus-test.ts replays offline. Public RPC,
// read-only, no API key (STARKNET_RPC overrides the endpoint).
//   npx tsx starknet-corpus-fetch.ts sample <firstBlock> <blocks>              every successful INVOKE of those blocks
//   npx tsx starknet-corpus-fetch.ts targeted <fromBlock> <toBlock> <per kind>  transactions that emitted the events below
//   npx tsx starknet-corpus-fetch.ts v1 <firstBlock> <blocks>                  INVOKE v1 (Pedersen hash) from before Starknet 0.14
//   npx tsx starknet-corpus-fetch.ts wide <first:count,first:count,...>         every successful INVOKE of several block ranges
// Each record keeps the transaction as the sender signed it (without the signature), the Cairo version of the sender's
// account class, and the Transfer / Approval events of its receipt: what the chain says happened.
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { keccak } from "@scure/starknet";
import { decodeExecute } from "./starknet-adapter.js";
import type { StarknetRecord } from "./starknet-corpus-lib.js";

const URL_ = process.env.STARKNET_RPC ?? "https://starknet-rpc.publicnode.com";
const sel = (name: string) => "0x" + keccak(new TextEncoder().encode(name)).toString(16);
const TRANSFER = sel("Transfer"), APPROVAL = sel("Approval");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function rpc(method: string, params: unknown): Promise<any> {
  for (let i = 0; ; i++) {
    try {
      const r: any = await (await fetch(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      if (r.error) throw new Error(JSON.stringify(r.error));
      return r.result;
    } catch (e) { if (i >= 6) throw e; await sleep(1500 * 2 ** i); }
  }
}
const save = (name: string, about: object, records: StarknetRecord[]) => {
  mkdirSync("corpus", { recursive: true });
  const z = gzipSync(JSON.stringify({ chain: "starknet", ...about, fetched: new Date().toISOString().slice(0, 10), records }), { level: 9 });
  writeFileSync(`corpus/${name}.json.gz`, z); console.log(`corpus/${name}.json.gz: ${records.length} transactions, ${(z.length / 1e6).toFixed(2)} MB`);
};

const cairo = new Map<string, 0 | 1>();
async function cairoOf(account: string, block: number): Promise<0 | 1> {
  // the class before the block: a transaction that upgrades a Cairo 0 account to Cairo 1 was still sent in the Cairo 0 layout
  const h = await rpc("starknet_getClassHashAt", [{ block_number: block - 1 }, account]);
  if (!cairo.has(h)) cairo.set(h, (await rpc("starknet_getClass", [{ block_number: block - 1 }, h])).sierra_program ? 1 : 0);
  return cairo.get(h)!;
}
async function record(tx: any, receipt: any, block: number): Promise<StarknetRecord | null> {
  if (tx.type !== "INVOKE" || receipt.execution_status !== "SUCCEEDED" || !["0x1", "0x3"].includes(tx.version)) return null;
  const { signature, ...signed } = tx;
  void signature;
  return {
    id: receipt.transaction_hash, block, cairo: await cairoOf(tx.sender_address, block), tx: signed,
    fee: [receipt.actual_fee.amount, receipt.actual_fee.unit],
    events: receipt.events.filter((e: any) => e.keys[0] === TRANSFER || e.keys[0] === APPROVAL).map((e: any) => [e.from_address, e.keys, e.data]),
  };
}
async function blocks(first: number, count: number, keep: (r: StarknetRecord) => boolean = () => true): Promise<StarknetRecord[]> {
  const out: StarknetRecord[] = [];
  for (let n = first; n < first + count; n++) {
    const b = await rpc("starknet_getBlockWithReceipts", { block_id: { block_number: n }, response_flags: ["INCLUDE_PROOF_FACTS"] });
    for (const { transaction, receipt } of b.transactions) { const r = await record(transaction, receipt, n); if (r && keep(r)) out.push(r); }
    if ((n - first) % 50 === 49) console.log(`block ${n}: ${out.length} transactions`);
  }
  return out;
}

const [mode, a, b, c] = process.argv.slice(2);
if (mode === "sample") save("starknet-sample", { selection: `every successful INVOKE of blocks ${a}..${+a + +b - 1}` }, await blocks(+a, +b));
else if (mode === "wide") {
  const ranges = a.split(",").map(x => x.split(":").map(Number)), out: StarknetRecord[] = [];
  for (const [first, count] of ranges) out.push(...await blocks(first, count));
  save("starknet-wide", { selection: `every successful INVOKE of blocks ${ranges.map(([f, c]) => `${f}..${f + c - 1}`).join(", ")}` }, out);
} else if (mode === "v1") save("starknet-v1", { selection: `every successful INVOKE v1 of blocks ${a}..${+a + +b - 1}` }, await blocks(+a, +b, r => r.tx.version === "0x1"));
else if (mode === "targeted") {
  // Transactions that emitted these events, newest first; at most `per` of each kind
  // [label, contract that emits the event (none = any), event keys, the transaction must call one of these (none = anything)]
  const EKUBO = ["0x199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e", "0x4505a9f06f2bd639b6601f37a4dc0908bb70e8e0e0c34b1220827d64f4fc066"];
  const AVNU = "0x4270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
  const kinds: [string, string, string[], string[]?][] = [
    ["swap via the AVNU exchange", AVNU, [], [AVNU]],
    ["swap via an Ekubo router", "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b", [], EKUBO],
    ["StarkGate withdrawal (ETH)", "0x073314940630fd6dcda0d772d4c972c4e0a9946bef9dabf4ef84eda8ef542b82", [sel("WithdrawInitiated")]],
    ["StarkGate withdrawal (STRK)", "0x0594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d", [sel("WithdrawInitiated")]],
    ["StarkGate withdrawal (USDC bridge)", "0x05cd48fccbfd8aa2773fe22c217e808319ffcc1c5a6a463f7d8fa2da48218196", [sel("WithdrawInitiated")]],
    ["approve STRK", "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", [APPROVAL]],
    ["approve ETH", "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", [APPROVAL]],
    ["approve USDC", "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", [APPROVAL]],
    ["transfer USDC", "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", [TRANSFER]],
    ["transfer USDT", "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", [TRANSFER]],
    ["transfer ETH", "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", [TRANSFER]],
    ["account upgrade", "", [sel("AccountUpgraded")]],
    ["account upgrade (OZ)", "", [sel("Upgraded")]],
  ];
  const seen = new Set<string>(), out: StarknetRecord[] = [], per = +c, counts: Record<string, number> = {};
  for (const [label, address, keys, mustCall] of kinds) {
    let got = 0, token: string | undefined, to = +b;
    // windows of 20,000 blocks backwards from toBlock, so recent transactions come first
    for (let hi = to; hi > +a && got < per; hi -= 20000) {
      token = undefined;
      do {
        const filter: any = { from_block: { block_number: Math.max(+a, hi - 19999) }, to_block: { block_number: hi }, chunk_size: 200, ...(address && { address }), ...(keys.length && { keys: [keys] }), ...(token && { continuation_token: token }) };
        const r = await rpc("starknet_getEvents", { filter });
        for (const e of r.events) {
          if (got >= per || seen.has(e.transaction_hash)) continue;
          seen.add(e.transaction_hash);
          const tx = await rpc("starknet_getTransactionByHash", { transaction_hash: e.transaction_hash, response_flags: ["INCLUDE_PROOF_FACTS"] });
          // account upgrades: only the account's own transaction
          if (!address && BigInt(tx.sender_address ?? 0) !== BigInt(e.from_address)) continue;
          if (mustCall) { let to: string[] = []; try { to = decodeExecute(tx.calldata).map(x => x.contractAddress); } catch { /* not Cairo 1 */ } if (!to.some(t => mustCall.includes(t))) continue; }
          const rec = await record(tx, await rpc("starknet_getTransactionReceipt", [e.transaction_hash]), e.block_number);
          if (rec) { out.push(rec); got++; }
        }
        token = r.continuation_token;
      } while (token && got < per);
    }
    counts[label] = got; console.log(`${label}: ${got}`);
  }
  save("starknet-targeted", { selection: `transactions that emitted ${Object.entries(counts).map(([k, n]) => `${k} (${n})`).join(", ")}, blocks ${a}..${b}` }, out);
} else console.log("usage: see the top of this file");
