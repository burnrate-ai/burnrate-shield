// Builds the pinned corpus of real mainnet transactions that corpus-test.ts replays offline. Public RPC, read-only.
//   npx tsx corpus-fetch.ts solana <firstSlot> <transactions wanted>
//   npx tsx corpus-fetch.ts jupiter <transactions wanted>
//   npx tsx corpus-fetch.ts evm <ethereum|base> <firstBlock> <blocks>
//   npx tsx corpus-fetch.ts rare <ethereum|base> <firstBlock> <transactions wanted of each kind> <most blocks to read>
// Each file keeps what the chain itself reports about the effects, so the test needs no node:
//   Solana: lamports and token balances of every account before and after.   EVM: the transfer and approval events.
// `sample` files hold EVERY successful transaction of their blocks (they measure coverage); the others are selected.
import { mkdirSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { JUPITER } from "./jupiter-route.js";
import { solanaToProposedTxs } from "./solana-adapter.js";
import { ROUTERS, solanaContext, TOPICS, WETH, type EvmRecord, type SolRecord } from "./corpus-lib.js";

const URLS: Record<string, string> = { solana: process.env.SOL_RPC ?? "https://api.mainnet-beta.solana.com", ethereum: process.env.ETH_RPC ?? "https://ethereum-rpc.publicnode.com", base: process.env.BASE_RPC ?? "https://base-rpc.publicnode.com" };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function rpc(chain: string, method: string, params: any[]): Promise<any> {
  for (let i = 0; ; i++) {
    try {
      const r: any = await (await fetch(URLS[chain], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      if (r.error) throw Object.assign(new Error(JSON.stringify(r.error)), { code: r.error.code });
      return r.result;
    } catch (e) { if (i >= 5 || [-32007, -32009].includes((e as any).code)) throw e; await sleep(2000 * 2 ** i); }   // skipped slots are final
  }
}
const save = (name: string, about: object, records: unknown[]) => {
  mkdirSync("corpus", { recursive: true });
  const z = gzipSync(JSON.stringify({ ...about, fetched: new Date().toISOString().slice(0, 10), records }), { level: 9 });
  writeFileSync(`corpus/${name}.json.gz`, z); console.log(`corpus/${name}.json.gz: ${records.length} transactions, ${(z.length / 1e6).toFixed(2)} MB`);
};
const SKIP = new Set(["Vote111111111111111111111111111111111111111"]);

function solRecord(t: any, j: any): SolRecord {
  const m = j.message, meta = t.meta, loaded = meta.loadedAddresses ?? { writable: [], readonly: [] }, keys: string[] = [...m.accountKeys, ...loaded.writable, ...loaded.readonly];
  const bal = (xs: any[]) => Object.fromEntries((xs ?? []).map((b: any) => [b.accountIndex, [b.owner, b.mint, b.uiTokenAmount.amount]]));
  const tables: Record<string, Record<number, string>> = {}; let w = 0, r = 0;   // the lookup tables as the chain resolved them
  for (const l of m.addressTableLookups ?? []) for (const i of l.writableIndexes) (tables[l.accountKey] ??= {})[i] = loaded.writable[w++];
  for (const l of m.addressTableLookups ?? []) for (const i of l.readonlyIndexes) (tables[l.accountKey] ??= {})[i] = loaded.readonly[r++];
  return { id: j.signatures[0], raw: t.transaction[0], keys, pre: meta.preBalances, post: meta.postBalances, fee: meta.fee, tpre: bal(meta.preTokenBalances), tpost: bal(meta.postTokenBalances), tables };
}
// Recent direct calls of the Jupiter instructions the decoder reads.
async function jupiter(want: number) {
  const out: SolRecord[] = []; let before: string | undefined, seen = 0;
  while (out.length < want) {
    const sigs: any[] = await rpc("solana", "getSignaturesForAddress", [JUPITER, { limit: 1000, before }]); before = sigs.at(-1).signature;
    for (const s of sigs.filter(x => !x.err)) {
      if (out.length >= want) break; seen++; await sleep(250);
      const j = await rpc("solana", "getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1 }]); if (!j) continue;
      const keys = [...j.transaction.message.accountKeys, ...(j.meta.loadedAddresses?.writable ?? []), ...(j.meta.loadedAddresses?.readonly ?? [])];
      if (!j.transaction.message.instructions.some((i: any) => keys[i.programIdIndex] === JUPITER && isV2(i.data))) continue;
      const t = await rpc("solana", "getTransaction", [s.signature, { encoding: "base64", maxSupportedTransactionVersion: 1 }]); if (t) out.push(solRecord(t, j.transaction));
      if (out.length % 20 === 0) console.log(`${out.length} of ${seen}`);
    }
  }
  save("solana-jupiter", { chain: "solana", selection: "recent successful direct calls of Jupiter route_v2 and shared_accounts_route_v2" }, out);
}
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const isV2 = (data: string) => { let n = 0n; for (const c of data) n = n * 58n + BigInt(B58.indexOf(c)); const h = n.toString(16); return /^(bb64facc31c4af14|d19853937cfed8e9)/.test(h); };

async function solana(first: number, want: number) {
  const opt = { maxSupportedTransactionVersion: 1, transactionDetails: "full", rewards: false }, sample: SolRecord[] = [], chosen: SolRecord[] = [], blocks: number[] = [];
  let seen = 0;
  for (let slot = first; chosen.length < want; slot += 150) {                       // about a minute apart, so one burst does not dominate
    let b64: any, js: any;
    try { b64 = await rpc("solana", "getBlock", [slot, { ...opt, encoding: "base64" }]); js = await rpc("solana", "getBlock", [slot, { ...opt, encoding: "json" }]); }
    catch (e) { console.log(`slot ${slot}: ${(e as Error).message.slice(0, 100)}`); await sleep(1000); continue; }
    blocks.push(slot); const whole = blocks.length <= 2; let got = 0;
    b64.transactions.forEach((t: any, k: number) => {
      const j = js.transactions[k].transaction, m = j.message, meta = t.meta, loaded = meta.loadedAddresses ?? { writable: [], readonly: [] };
      const keys: string[] = [...m.accountKeys, ...loaded.writable, ...loaded.readonly];
      if (meta.err || m.instructions.some((i: any) => SKIP.has(keys[i.programIdIndex]))) return;
      seen++;
      const rec = solRecord(t, j);
      if (whole) { sample.push(rec); return; }
      try { if (!solanaToProposedTxs(rec.raw, solanaContext(rec)).some(a => a.kind === "contract_call")) { chosen.push(rec); got++; } } catch { /* refused: nothing to compare */ }
    });
    console.log(`slot ${slot}: ${seen} successful so far, ${chosen.length} chosen (+${got})`); await sleep(1500);
  }
  save("solana-sample", { chain: "solana", blocks: blocks.slice(0, 2), selection: "every successful non-vote transaction" }, sample);
  save("solana-decoded", { chain: "solana", blocks: blocks.slice(2), selection: "successful non-vote transactions the decoder of that day read completely" }, chosen);
}

const record = (x: any, rc: any): EvmRecord => {
  const from = x.from.toLowerCase(), word = "0x" + "0".repeat(24) + from.slice(2);
  return { id: x.hash, block: Number(x.blockNumber), from, to: x.to?.toLowerCase() ?? null, value: x.value, data: x.input, ...(x.authorizationList?.length && { auth: x.authorizationList.map((a: any) => ({ address: a.address, chainId: a.chainId })) }),
    logs: rc.logs.filter((l: any) => TOPICS.has(l.topics[0]) && l.topics.includes(word)).map((l: any) => [l.address.toLowerCase(), l.topics, l.data]) };
};
async function evm(chain: string, first: number, blocks: number) {
  const out: EvmRecord[] = [], used: number[] = [];
  for (let b = first; used.length < blocks; b += 50) {
    const hex = "0x" + b.toString(16), block = await rpc(chain, "eth_getBlockByNumber", [hex, true]), receipts = new Map<string, any>((await rpc(chain, "eth_getBlockReceipts", [hex])).map((r: any) => [r.transactionHash, r]));
    for (const x of block.transactions) { const rc = receipts.get(x.hash); if (x.type !== "0x7e" && rc?.status === "0x1") out.push(record(x, rc)); }
    used.push(b); console.log(`${chain} ${b}: ${out.length}`); await sleep(300);
  }
  save(`${chain}-sample`, { chain, blocks: used, selection: "every successful transaction" }, out);
}
// Direct calls that are rare in a random block, picked by target and selector until there are enough of each.
const P2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
async function rare(chain: string, first: number, want: number, maxBlocks: number) {
  const weth = WETH[chain], is = (...s: string[]) => (x: any) => s.includes(x.input.slice(0, 10)), at = (to: string, f: (x: any) => boolean) => (x: any) => x.to?.toLowerCase() === to && f(x);
  const four = (x: any, rc: any) => rc.logs.some((l: any) => l.topics.length === 4);          // an NFT: the token id is indexed
  const KINDS: Record<string, (x: any, rc: any) => boolean> = {
    "v2 swap": at(ROUTERS[0], is("0x38ed1739", "0x7ff36ab5", "0x18cbafe5")), "v3 swap": x => at(ROUTERS[1], is("0x04e45aaf"))(x) || at(ROUTERS[2], is("0x414bf389"))(x),
    "router multicall": x => ROUTERS.includes(x.to?.toLowerCase()) && is("0xac9650d8", "0x5ae401dc")(x), setApprovalForAll: is("0xa22cb465"), wrap: at(weth, is("0xd0e30db0")), unwrap: at(weth, is("0x2e1a7d4d")),
    transferOwnership: is("0xf2fde38b"), "Permit2 approve": at(P2, is("0x87517c45")), "NFT transfer": (x, rc) => is("0x23b872dd", "0x42842e0e", "0xb88d4fde")(x) && four(x, rc), "ERC-1155 transfer": is("0xf242432a", "0x2eb2c2d6"),
    "EIP-7702": x => !!x.authorizationList?.length, "allowance change": is("0x39509351", "0xa457c2d7"),
  };
  const out = new Map<string, EvmRecord>(), counts = Object.fromEntries(Object.keys(KINDS).map(k => [k, 0]));
  let b = first, n = 0;
  for (; n < maxBlocks && Object.values(counts).some(c => c < want); n++, b++) {
    const hex = "0x" + b.toString(16), [block, rcs] = await Promise.all([rpc(chain, "eth_getBlockByNumber", [hex, true]), rpc(chain, "eth_getBlockReceipts", [hex])]), by = new Map<string, any>(rcs.map((r: any) => [r.transactionHash, r]));
    for (const x of block.transactions) { const rc = by.get(x.hash); if (rc?.status !== "0x1" || x.type === "0x7e") continue;
      for (const [k, f] of Object.entries(KINDS)) if (counts[k] < want && f(x, rc)) { counts[k]++; out.set(x.hash, record(x, rc)); } }
    if (n % 25 === 0) console.log(b, JSON.stringify(counts));
  }
  save(`${chain}-rare`, { chain, blocks: [first, b - 1], selection: `the first ${want} successful direct calls of each kind`, counts }, [...out.values()]); console.log(counts);
}
(async () => {
  const [what, a, b, c, d] = process.argv.slice(2);
  if (what === "jupiter") await jupiter(Number(a)); else if (what === "solana") await solana(Number(a), Number(b)); else if (what === "evm") await evm(a, Number(b), Number(c)); else if (what === "rare") await rare(a, Number(b), Number(c), Number(d)); else console.log("see the header of this file");
})();
