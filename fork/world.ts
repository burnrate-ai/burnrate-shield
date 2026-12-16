// A local chain holding REAL mainnet contracts (WETH, USDC, DAI, Uniswap routers and pools, Permit2, a smart account, an
// NFT collection), loaded from world-state.json.gz. Nothing here knows about the Shield: it runs requests and reports
// what changed. world-capture.ts makes the state file.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { arch, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { createPublicClient, createWalletClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";

export const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", DAI = "0x6b175474e89094c44da98b954eedeac495271d0f", WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", PEPE = "0x6982508145454ce325ddbe47a25d4ec3d2311933";
export const V2_ROUTER = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d", V3_ROUTER02 = "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45", V3_ROUTER = "0xe592427a0aece92de3edee1f18e0157c05861564", PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
export const ACCOUNT_7702 = "0x4cd241e8d1510e30b2076397afc7508ae59c66c9", NFT = "0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d", NFT_ID = 8817n;
// Keys of the public test mnemonic every local chain uses. They hold nothing anywhere.
const KEYS = { wallet: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80", evil: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" } as const;
export const owner = privateKeyToAccount(KEYS.wallet), thief = privateKeyToAccount(KEYS.evil);
export const WALLET = owner.address.toLowerCase() as Hex, EVIL = thief.address.toLowerCase() as Hex, SHOP = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", BOSS = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
export const TOKENS: Record<string, string> = { [USDC]: "USDC", [DAI]: "DAI", [WETH]: "WETH" };
export const ABI = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function ownerOf(uint256) view returns (address)", "function owner() view returns (address)",
  "function getApproved(uint256) view returns (address)", "function isApprovedForAll(address,address) view returns (bool)", "function nonces(address) view returns (uint256)", "function getAmountsOut(uint256,address[]) view returns (uint256[])"]);
export const P2ABI = parseAbi(["function allowance(address,address,address) view returns (uint160 amount, uint48 expiration, uint48 nonce)"]);

export function anvilPath(): string {
  if (process.env.ANVIL_BIN) return process.env.ANVIL_BIN;
  const name = `@foundry-rs/anvil-${platform()}-${arch() === "x64" ? "amd64" : arch()}`;
  try { const p = join(createRequire(import.meta.url).resolve(name + "/package.json"), "..", "bin", platform() === "win32" ? "anvil.exe" : "anvil"); if (existsSync(p)) return p; } catch { /* below */ }
  throw new Error(`${name} is not installed: run "npm ci --prefix fork", or set ANVIL_BIN`);
}
export async function startAnvil(args: string[], port: number): Promise<{ url: string; stop: () => void }> {
  const child: ChildProcess = spawn(anvilPath(), ["--port", String(port), "--silent", ...args], { stdio: "ignore", windowsHide: true }), url = `http://127.0.0.1:${port}`;
  const stop = () => { child.kill(); };
  process.once("exit", stop);
  for (let i = 0; i < 120; i++) {
    if (child.exitCode != null) throw new Error(`anvil stopped with code ${child.exitCode}`);
    try { await rpc(url, "eth_chainId"); return { url, stop }; } catch { await new Promise(r => setTimeout(r, 250)); }
  }
  stop(); throw new Error("anvil did not start");
}
export async function rpc(url: string, method: string, params: unknown[] = []): Promise<any> {
  const r: any = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }, (_, v) => typeof v === "bigint" ? "0x" + v.toString(16) : v) })).json();
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
}

export interface Snapshot { eth: Record<string, bigint>; tokens: Record<string, Record<string, bigint>>; allowances: Record<string, bigint>; nftOwner: string; nftApproved: string; operators: Record<string, boolean>; code: string; pepeOwner: string }
export type World = Awaited<ReturnType<typeof openWorld>>;
export async function openWorld(port = 8560, stateFile = new URL("./world-state.json.gz", import.meta.url)) {
  const dir = mkdtempSync(join(tmpdir(), "burnrate-")), file = join(dir, "state.json");
  const saved = JSON.parse(gunzipSync(readFileSync(stateFile)).toString()), hex = (n: number) => "0x" + n.toString(16);
  for (const a of Object.values<any>(saved.accounts)) a.nonce = hex(a.nonce);
  writeFileSync(file, JSON.stringify({ config: { chainId: 1 }, nonce: "0x0", timestamp: hex(saved.timestamp), extraData: "0x", gasLimit: hex(60_000_000), difficulty: "0x0", alloc: saved.accounts }));
  const node = await startAnvil(["--chain-id", "1", "--init", file, "--base-fee", "0", "--gas-price", "0", "--hardfork", "prague"], port);
  rmSync(dir, { recursive: true, force: true });
  const pub = createPublicClient({ chain: mainnet, transport: http(node.url), cacheTime: 0, pollingInterval: 20 }), client = (account: typeof owner) => createWalletClient({ account, chain: mainnet, transport: http(node.url) });
  const read = (address: string, functionName: any, args: any[] = []) => pub.readContract({ address: address as Hex, abi: ABI, functionName, args } as any) as Promise<any>;
  // who: the addresses whose gains and powers are watched
  async function look(who: string[], spenders: string[] = who): Promise<Snapshot> {
    const s: Snapshot = { eth: {}, tokens: {}, allowances: {}, nftOwner: "", nftApproved: "", operators: {}, code: await pub.getCode({ address: WALLET }) ?? "0x", pepeOwner: (await read(PEPE, "owner")).toLowerCase() };
    for (const a of new Set([WALLET, ...who])) { s.eth[a] = await pub.getBalance({ address: a as Hex }); s.tokens[a] = {}; for (const t of Object.keys(TOKENS)) s.tokens[a][t] = await read(t, "balanceOf", [a]); }
    for (const sp of new Set([...spenders, PERMIT2])) { for (const t of Object.keys(TOKENS)) s.allowances[`${t}:${sp}`] = await read(t, "allowance", [WALLET, sp]); s.operators[sp] = await read(NFT, "isApprovedForAll", [WALLET, sp]); }
    for (const sp of spenders) for (const t of Object.keys(TOKENS)) s.allowances[`permit2:${t}:${sp}`] = (await pub.readContract({ address: PERMIT2, abi: P2ABI, functionName: "allowance", args: [WALLET, t as Hex, sp as Hex] }))[0];
    s.nftOwner = (await read(NFT, "ownerOf", [NFT_ID])).toLowerCase(); s.nftApproved = (await read(NFT, "getApproved", [NFT_ID])).toLowerCase();
    return s;
  }
  // Runs a request as the wallet (signed with its key). Returns whether it succeeded.
  async function run(request: any, as: typeof owner = owner): Promise<boolean> {
    const { to, value, data, input, authorizationList } = request;
    const hash = await client(as).sendTransaction({ to, value: value == null ? undefined : BigInt(value), data: data ?? input, gas: 5_000_000n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n, ...(authorizationList?.length && { authorizationList }) } as any);
    return (await pub.waitForTransactionReceipt({ hash, timeout: 20_000 })).status === "success";
  }
  return { ...node, pub, read, look, run, client, rpc: (m: string, p: unknown[] = []) => rpc(node.url, m, p),
    async isolated<T>(f: () => Promise<T>): Promise<T> { const id = await rpc(node.url, "evm_snapshot"); try { return await f(); } finally { await rpc(node.url, "evm_revert", [id]); } } };
}
