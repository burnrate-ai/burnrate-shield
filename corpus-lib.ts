// Shared by corpus-fetch.ts and corpus-test.ts.
import type { SolanaContext } from "./solana-adapter.js";
import type { EvmContext } from "./evm-adapter.js";

type Bal = Record<number, [owner: string, mint: string, amount: string]>;
export interface SolRecord { id: string; raw: string; keys: string[]; pre: number[]; post: number[]; fee: number; tpre: Bal; tpost: Bal; tables: Record<string, Record<number, string>> }
export interface EvmRecord { id: string; block: number; from: string; to: string | null; value: string; data: string; auth?: { address: string; chainId: string }[]; logs: [address: string, topics: string[], data: string][] }
// Transfer, Approval, ApprovalForAll, OwnershipTransferred, TransferSingle, TransferBatch, Permit2 Approval
export const TOPICS = new Set(["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925",
  "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31", "0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0",
  "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62", "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb", "0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b"]);

const HUGE = 10n ** 40n;
// What an integrator can know BEFORE signing: balances and token accounts as they were before the transaction.
export const solanaContext = (r: SolRecord): SolanaContext => ({
  wallet: r.keys[0], provenance: "user", solBalance: BigInt(r.pre[0]), maxPriorityFeeLamports: 1n << 62n,
  swapTokens: r.keys, quoteOut: () => HUGE,
  lookupTables: Object.fromEntries(Object.entries(r.tables).map(([k, v]) => { const a: string[] = []; for (const [i, x] of Object.entries(v)) a[Number(i)] = x; return [k, a]; })),
  tokenAccounts: Object.fromEntries(Object.entries(r.tpre).map(([i, [owner, mint, amount]]) => [r.keys[Number(i)], { owner, mint, amount: BigInt(amount), lamports: BigInt(r.pre[Number(i)]) }])),
});
export const ROUTERS = ["0x7a250d5630b4cf539739df2c5dacb4c659f2488d", "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45", "0xe592427a0aece92de3edee1f18e0157c05861564", "0x66a9893cc07d91d95644aedd05d03f95e1dba8af"];
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
export const WETH: Record<string, string> = { ethereum: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", base: "0x4200000000000000000000000000000000000006" };
export const evmContext = (r: EvmRecord, chain: string, nft: boolean): EvmContext => {
  const infra = [...ROUTERS, PERMIT2], tokens = new Set([...(r.data === "0x" ? [] : [r.to ?? ""]), ...r.logs.map(l => l[0])].filter(x => x && !infra.includes(x)));
  if (infra.includes(r.to!)) for (const m of r.data.slice(10).matchAll(/(?=0{24}([0-9a-f]{40}))/g)) if (!infra.includes("0x" + m[1])) tokens.add("0x" + m[1]);     // tokens named in the calldata
  return { wallet: r.from, provenance: "user", nativeBalance: HUGE, chainId: chain === "base" ? 8453 : 1, tokenBalances: Object.fromEntries([...tokens].map(t => [t, HUGE])),
    nfts: nft && r.to ? [r.to] : [], routers: ROUTERS, wrappedNative: WETH[chain], swapTokens: [...tokens], quoteOut: () => HUGE };
};
