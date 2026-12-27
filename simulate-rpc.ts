// Simulation from a node (0.5.4): builds what inspectEvmSimulated / inspectSolanaSimulated need from one RPC call, so that a
// transaction the decoder cannot read completely is judged by what it would really change, and one it can read is checked
// against it: a loss the decoded actions do not name is charged to the call and refused unless its target is listed.
//   const after = await evmAfter(rpcUrl, tx, ctx);  inspectEvmSimulated(tx, after, ctx, cfg, state)
//   const after = await solanaAfter(rpcUrl, raw, ctx);  inspectSolanaSimulated(raw, after, ctx, cfg, state)
// The node is trusted to simulate honestly: run your own, or one the agent cannot choose. A simulation sees the chain as it is
// now; what a front-runner does before the transaction lands, or a contract that behaves differently later, it cannot see.
import { decodeAbiParameters, encodeFunctionData, erc20Abi } from "viem";
import type { EvmContext, EvmTx } from "./evm-adapter.js";
import { base58, type SolanaContext } from "./solana-adapter.js";
import type { EvmAfter, SolanaAfter } from "./simulated.js";

type Fetch = typeof fetch;
async function rpc(url: string, method: string, params: unknown[], f: Fetch = fetch): Promise<any> {
  const r: any = await (await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }, (_, v) => typeof v === "bigint" ? "0x" + v.toString(16) : v) })).json();
  if (r?.error) throw new Error(`${method}: ${JSON.stringify(r.error).slice(0, 300)}`);
  return r.result;
}

// ---- EVM: eth_simulateV1. The transaction, then reads in the same block: each token balance of the wallet, and its ETH
// balance through a two-instruction helper placed by a state override (PUSH20 wallet, BALANCE, return it).
const HELPER = "0x00000000000000000000000000000000b417a9ce";
const TOPIC = { transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", approval: "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", forAll: "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31" };
const word = (a: string) => "0x" + a.slice(-40).toLowerCase();
export async function evmAfter(url: string, tx: EvmTx, ctx: EvmContext, f?: Fetch): Promise<EvmAfter> {
  const wallet = ctx.wallet.toLowerCase(), tokens = Object.keys(ctx.tokenBalances ?? {}).map(t => t.toLowerCase());
  const call = { from: wallet, to: tx.to, value: tx.value ?? 0n, data: tx.data ?? "0x", ...(tx.gas != null && { gas: tx.gas }) };
  const reads = tokens.map(t => ({ from: wallet, to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [wallet as `0x${string}`] }) }));
  const [block] = await rpc(url, "eth_simulateV1", [{ blockStateCalls: [{ stateOverrides: { [HELPER]: { code: "0x73" + wallet.slice(2) + "3160005260206000f3" } }, calls: [call, ...reads, { from: wallet, to: HELPER, data: "0x" }] }], validation: false, traceTransfers: false }, "latest"], f);
  const calls: any[] = block?.calls ?? [];
  if (calls.length !== reads.length + 2) throw new Error("the simulation did not answer every call");
  if (calls[0].status !== "0x1") throw new Error(`the transaction reverts in the simulation${calls[0].error?.message ? `: ${calls[0].error.message}` : ""}`);
  const num = (c: any) => { if (c.status !== "0x1") throw new Error("a balance could not be read after the transaction"); return BigInt(decodeAbiParameters([{ type: "uint256" }], c.returnData)[0]); };
  const tokenBalances = Object.fromEntries(tokens.map((t, i) => [t, num(calls[i + 1])]));
  const allowances = new Map<string, { token: string; spender: string; amount: bigint }>(), operators = new Map<string, { collection: string; operator: string }>(), nftsLost: EvmAfter["nftsLost"] = [];
  for (const l of calls[0].logs ?? []) {
    const t = (l.topics ?? []).map((x: string) => x.toLowerCase()), from = String(l.address).toLowerCase();
    if (t[0] === TOPIC.approval && t.length === 3 && word(t[1]) === wallet) allowances.set(`${from}|${word(t[2])}`, { token: from, spender: word(t[2]), amount: BigInt(l.data) });
    if (t[0] === TOPIC.forAll && t.length === 3 && word(t[1]) === wallet) { const k = `${from}|${word(t[2])}`; if (BigInt(l.data) !== 0n) operators.set(k, { collection: from, operator: word(t[2]) }); else operators.delete(k); }
    if (t[0] === TOPIC.transfer && t.length === 4 && word(t[1]) === wallet) nftsLost.push({ collection: from, to: word(t[2]), id: BigInt(t[3]) });
  }
  return { nativeBalance: num(calls.at(-1)), tokenBalances, allowances: [...allowances.values()], operators: [...operators.values()], nftsLost };
}

// ---- Solana: simulateTransaction with the accounts to return: the wallet and every token account the context knows or
// the transaction writes. Token accounts are read from their data (SPL Token and Token-2022, base layout).
const TOKEN = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
export async function solanaAfter(url: string, raw: string | Uint8Array, ctx: SolanaContext, writable: string[] = [], f?: Fetch): Promise<SolanaAfter> {
  const b64 = typeof raw === "string" ? raw : Buffer.from(raw).toString("base64");
  const addresses = [...new Set([ctx.wallet, ...Object.keys(ctx.tokenAccounts ?? {}), ...writable])];
  const r = await rpc(url, "simulateTransaction", [b64, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "base64", addresses } }], f);
  const v = r?.value;
  if (!v || v.err) throw new Error(`the transaction fails in the simulation${v?.err ? `: ${JSON.stringify(v.err)}` : ""}`);
  if (!Array.isArray(v.accounts) || v.accounts.length !== addresses.length) throw new Error("the simulation did not return every account");
  const pk = (d: Buffer, at: number) => base58(d.subarray(at, at + 32)), tokenAccounts: SolanaAfter["tokenAccounts"] = {};
  let solBalance = 0n, walletOwner: string | undefined;
  for (const [i, a] of v.accounts.entries()) {
    const k = addresses[i];
    if (k === ctx.wallet) { solBalance = a ? BigInt(a.lamports) : 0n; walletOwner = a?.owner; continue; }
    if (!a || !TOKEN.has(a.owner)) continue;                     // closed, or not a token account
    const d = Buffer.from(a.data[0], "base64");
    if (d.length < 165 || d[108] === 0) continue;                  // not initialized
    tokenAccounts[k] = { mint: pk(d, 0), owner: pk(d, 32), amount: d.readBigUInt64LE(64), delegate: d.readUInt32LE(72) ? pk(d, 76) : null, delegated: d.readBigUInt64LE(121), closeAuthority: d.readUInt32LE(129) ? pk(d, 133) : null };
  }
  return { solBalance, walletOwner, tokenAccounts };
}
