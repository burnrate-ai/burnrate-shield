// Runs the decoders over REAL mainnet transactions (public RPC, read-only) and cross-checks them.
//   Solana: instruction list must equal what the Solana node itself reports for the transaction.
//   EVM:    ERC-20 transfers must match the Transfer events the chain emitted.
// Usage: npx tsx decoder-mainnet.ts
import { parseSolanaTransaction, solanaToProposedTxs } from "./solana-adapter.js";
import { evmToProposedTxs } from "./evm-adapter.js";
const rpc = async (url: string, method: string, params: any[]) => {
  const r: any = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r.error) throw new Error(JSON.stringify(r.error)); return r.result;
};
const tally = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const show = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `    ${n}  ${k}`).join("\n");
let mismatches = 0;

const un58 = (t: string) => { const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"; let n = 0n, z = 0; for (const c of t) n = n * 58n + BigInt(A.indexOf(c)); while (t[z] === "1") z++; const h = n ? n.toString(16) : ""; return "00".repeat(z) + (h.length % 2 ? "0" + h : h); };

async function solana(url = process.env.SOL_RPC ?? "https://api.mainnet-beta.solana.com") {
  const slot = await rpc(url, "getSlot", [{ commitment: "finalized" }]);
  let n = 0, decoded = 0, bad = 0; const kinds = new Map<string, number>(), why = new Map<string, number>(), vers = new Map<string, number>();
  for (let s = slot - 5, got = 0; got < 3 && s > slot - 30; s--) {
    const opt = { maxSupportedTransactionVersion: 1, transactionDetails: "full", rewards: false };
    let block: any, ref: any;
    try { block = await rpc(url, "getBlock", [s, { ...opt, encoding: "base64" }]); ref = await rpc(url, "getBlock", [s, { ...opt, encoding: "json" }]); }
    catch (e) { console.log(`  slot ${s} skipped: ${(e as Error).message.slice(0, 120)}`); continue; }
    got++;
    block.transactions.forEach((t: any, k: number) => {
      const raw = t.transaction[0] as string, m = ref.transactions[k].transaction.message, loaded = t.meta.loadedAddresses ?? { writable: [], readonly: [] };
      const all: string[] = [...m.accountKeys, ...loaded.writable, ...loaded.readonly];
      if (m.instructions.some((i: any) => all[i.programIdIndex].startsWith("Vote111"))) return;
      n++;
      const tables: Record<string, string[]> = {}; let w = 0, r = 0;       // rebuild the tables from what the chain resolved
      for (const l of m.addressTableLookups ?? []) for (const i of l.writableIndexes) (tables[l.accountKey] ??= [])[i] = loaded.writable[w++];
      for (const l of m.addressTableLookups ?? []) for (const i of l.readonlyIndexes) (tables[l.accountKey] ??= [])[i] = loaded.readonly[r++];
      const want = JSON.stringify(m.instructions.map((i: any) => [all[i.programIdIndex], i.accounts.map((x: number) => all[x]), un58(i.data)]));
      try {
        const p = parseSolanaTransaction(raw, tables); tally(vers, p.version);
        if (JSON.stringify(p.instructions.map(i => [i.programId, i.accounts, Buffer.from(i.data).toString("hex")])) !== want) { bad++; console.log("  differs:", ref.transactions[k].transaction.signatures[0]); }
      } catch (e) { bad++; console.log("  parse failed:", (e as Error).message, ref.transactions[k].transaction.signatures[0]); return; }
      const tokenAccounts: any = {};
      for (const b of [...(t.meta.postTokenBalances ?? []), ...(t.meta.preTokenBalances ?? [])]) tokenAccounts[all[b.accountIndex]] = { owner: b.owner, mint: b.mint, amount: BigInt(b.uiTokenAmount.amount) };
      try {
        const a = solanaToProposedTxs(raw, { wallet: all[0], solBalance: BigInt(t.meta.preBalances[0]), provenance: "user", lookupTables: tables, tokenAccounts }); decoded++;
        if (a.some(x => x.kind === "contract_call")) tally(kinds, "contains a program the decoder does not know"); else if (!a.length) tally(kinds, "moves nothing"); else for (const q of new Set(a.map(x => x.kind))) tally(kinds, q);
      } catch (e) { tally(why, (e as Error).message.replace(/[1-9A-HJ-NP-Za-km-z]{32,}/g, "<key>").replace(/\d{5,}/g, "N")); }
    });
  }
  mismatches += bad; if (!n) { mismatches++; console.log("  no transactions fetched"); }
  console.log(`Solana: ${n} non-vote transactions (${[...vers].map(([v, c]) => `${v}: ${c}`).join(", ")}); ${bad} differ from the node's own parse\n  decoded ${decoded}:\n${show(kinds)}\n  refused ${n - decoded}:\n${show(why)}`);
}
async function evm(name: string, url: string) {
  const head = Number(await rpc(url, "eth_blockNumber", [])) - 5;
  const TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  let n = 0, decoded = 0, checked = 0, bad = 0; const kinds = new Map<string, number>(), why = new Map<string, number>();
  for (let h = head; h > head - 4; h--) {
    const hex = "0x" + h.toString(16), block = await rpc(url, "eth_getBlockByNumber", [hex, true]), logs = await rpc(url, "eth_getLogs", [{ fromBlock: hex, toBlock: hex, topics: [TOPIC] }]);
    for (const x of block.transactions) {
      if (x.type === "0x7e") continue; n++;
      const to = (x.to ?? "").toLowerCase();
      try {
        const a = evmToProposedTxs({ to: x.to, value: BigInt(x.value), data: x.input, authorizationList: x.authorizationList }, { wallet: x.from, provenance: "user", nativeBalance: 10n ** 30n, tokenBalances: { [to || "0x"]: 10n ** 30n } });
        decoded++; for (const k of new Set(a.map(y => y.kind))) tally(kinds, k);
        if (x.input.startsWith("0xa9059cbb")) {
          const own = logs.filter((l: any) => l.transactionHash === x.hash && l.address.toLowerCase() === to && l.topics.length === 3);
          const p = a.find(y => y.kind === "erc20_transfer")!;
          if (own.length === 1) { checked++; if ("0x" + own[0].topics[2].slice(26) !== p.to || BigInt(own[0].data) !== p.amount) { 
            // some hostile tokens invert transfer(): the event then shows the money being PULLED from the named address
            if ("0x" + own[0].topics[1].slice(26) === p.to) { tally(why, "note: non-standard token with an inverted transfer()"); } else { bad++; console.log("  differs:", x.hash); } } }
        }
      } catch (e) { tally(why, (e as Error).message.replace(/0x[0-9a-f]{8,}/gi, "<hex>")); }
    }
  }
  mismatches += bad;
  console.log(`${name}: ${n} transactions; ${checked} ERC-20 transfers checked against on-chain events, ${bad} differ\n  decoded ${decoded}:\n${show(kinds)}\n  refused ${n - decoded}:\n${show(why)}`);
}
(async () => {
await solana(); await evm("Ethereum", process.env.ETH_RPC ?? "https://ethereum-rpc.publicnode.com"); await evm("Base", process.env.BASE_RPC ?? "https://base-rpc.publicnode.com");
if (mismatches) process.exit(1);
})();
