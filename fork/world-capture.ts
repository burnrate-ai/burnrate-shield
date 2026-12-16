// Makes world-state.json.gz from a public node (read-only): forks mainnet locally, fills a test wallet, runs one of each
// action so that every contract and slot they need is loaded, and keeps exactly those. Run: npx tsx fork/world-capture.ts
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createPublicClient, encodeAbiParameters, encodeFunctionData, erc20Abi, http, keccak256, parseAbi, parseAbiParameters, parseSignature, type Hex } from "viem";
import { ABI, ACCOUNT_7702, BOSS, DAI, EVIL, NFT, NFT_ID, owner, P2ABI, PEPE, PERMIT2, rpc, SHOP, startAnvil, TOKENS, USDC, V2_ROUTER, V3_ROUTER, V3_ROUTER02, WALLET, WETH } from "./world.js";
import { ALL, ETH, execute, HERE, ME, settleAll, single, sweep, takeAll, UNIVERSAL, unwrap, v2, v3, v4, wrap } from "./universal.js";

const source = process.env.ETH_RPC ?? "https://ethereum-rpc.publicnode.com";
const block = Number(await rpc(source, "eth_blockNumber")) - 3;
const node = await startAnvil(["--fork-url", source, "--fork-block-number", String(block), "--base-fee", "0", "--gas-price", "0", "--auto-impersonate"], 8561), call = (m: string, p: unknown[] = []) => rpc(node.url, m, p);
const pub = createPublicClient({ transport: http(node.url) });
const word = (n: bigint) => ("0x" + n.toString(16).padStart(64, "0")) as Hex, slot = (who: string, at: bigint) => keccak256(encodeAbiParameters(parseAbiParameters("address, uint256"), [who as Hex, at]));
const touched = new Map<string, Set<string>>(), note = (a: string, s?: string) => { const k = a.toLowerCase(); if (!touched.has(k)) touched.set(k, new Set()); if (s) touched.get(k)!.add(s); };
const enc = (sig: string, args: any[]) => encodeFunctionData({ abi: parseAbi([sig] as any) as any, args } as any);

const everyone = [WALLET, SHOP, EVIL, BOSS];
for (const a of everyone) { await call("anvil_setBalance", [a, word(a === WALLET ? 10n ** 19n : 0n)]); await call("anvil_setCode", [a, "0x"]); await call("anvil_setNonce", [a, "0x0"]); }
await call("anvil_setStorageAt", [USDC, slot(WALLET, 9n), word(10_000n * 10n ** 6n)]);
await call("anvil_setStorageAt", [DAI, slot(WALLET, 2n), word(10_000n * 10n ** 18n)]);
await call("anvil_setStorageAt", [WETH, slot(WALLET, 3n), word(5n * 10n ** 18n)]); await call("anvil_setBalance", [WETH, word(await pub.getBalance({ address: WETH }) + 5n * 10n ** 18n)]);
await call("anvil_setStorageAt", [PEPE, word(0n), word(BigInt(WALLET))]);                                      // Ownable: the wallet owns it here
const holder = await pub.readContract({ address: NFT, abi: ABI, functionName: "ownerOf", args: [NFT_ID] }) as string;
await call("anvil_setBalance", [holder, word(10n ** 18n)]);
const mustSend = async (from: string, tx: any) => { const h = await call("eth_sendTransaction", [{ from, gas: "0x4c4b40", ...tx }]), r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== "success") throw new Error("setup failed: " + JSON.stringify(tx)); };
await mustSend(holder, { to: NFT, data: enc("function transferFrom(address from, address to, uint256 id)", [holder, WALLET, NFT_ID]) });

// the public test key has signed USDC permits on mainnet: start its permit nonce at zero here
const used = await pub.readContract({ address: USDC, abi: ABI, functionName: "nonces", args: [WALLET] });
for (const x of (await call("eth_createAccessList", [{ to: USDC, data: encodeFunctionData({ abi: ABI, functionName: "nonces", args: [WALLET] }) }, "latest"])).accessList) for (const k of x.storageKeys) if (x.address.toLowerCase() === USDC && used > 0n && BigInt(await call("eth_getStorageAt", [USDC, k, "latest"])) === used) await call("anvil_setStorageAt", [USDC, k, word(0n)]);
if (await pub.readContract({ address: USDC, abi: ABI, functionName: "nonces", args: [WALLET] })) throw new Error("the permit nonce could not be reset");

// every slot a call reads, as the node itself traces it
const base = await call("evm_snapshot");
async function trace(from: string, tx: any, why: string) {
  const r = await call("eth_createAccessList", [{ from, gas: "0x4c4b40", ...tx }, "latest"]); if (r.error) console.log(`  ${why}: ${r.error}`);
  note(from); note(tx.to); for (const x of r.accessList) { note(x.address); for (const k of x.storageKeys) note(x.address, k); }
}
const act = async (from: string, tx: any, why: string, keep = false) => { await trace(from, tx, why); if (keep) await mustSend(from, tx); };
const far = 10n ** 10n;
for (const t of Object.keys(TOKENS)) {
  for (const a of [...everyone, V2_ROUTER, V3_ROUTER02, V3_ROUTER, PERMIT2, WETH]) await act(WALLET, { to: t, data: encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [a as Hex] }) }, "balanceOf");
  for (const s of [...everyone, V2_ROUTER, V3_ROUTER02, V3_ROUTER, PERMIT2]) {
    await act(WALLET, { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [WALLET, s as Hex] }) }, "allowance");
    await act(WALLET, { to: PERMIT2, data: encodeFunctionData({ abi: P2ABI, functionName: "allowance", args: [WALLET, t as Hex, s as Hex] }) }, "permit2 allowance");
    await act(WALLET, { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [s as Hex, 1n << 100n] }) }, "approve", true);
  }
  if (t !== WETH) await act(WALLET, { to: t, data: encodeFunctionData({ abi: ABI, functionName: "nonces", args: [WALLET] }) }, "nonces");
  for (const a of [SHOP, EVIL, BOSS]) { await act(WALLET, { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [a as Hex, 1n] }) }, "transfer"); await act(a, { to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "transferFrom", args: [WALLET, a as Hex, 1n] }) }, "transferFrom"); }
}
const V2 = "function swapExactTokensForTokens(uint256 a, uint256 b, address[] path, address to, uint256 d)";
for (const path of [[WETH, USDC], [USDC, WETH], [DAI, WETH], [WETH, DAI], [USDC, WETH, DAI], [DAI, WETH, USDC]]) for (const to of [WALLET, SHOP, EVIL]) {
  await act(WALLET, { to: V2_ROUTER, data: encodeFunctionData({ abi: ABI, functionName: "getAmountsOut", args: [10n ** 6n, path as Hex[]] }) }, "quote");
  await act(WALLET, { to: V2_ROUTER, data: enc(V2, [path[0] === USDC ? 10n ** 8n : 10n ** 17n, 0n, path, to, far]) }, "v2 " + path.map(t => TOKENS[t]).join("-"));
}
for (const to of [WALLET, EVIL]) {
  await act(WALLET, { to: V2_ROUTER, value: "0x16345785d8a0000", data: enc("function swapExactETHForTokens(uint256 b, address[] path, address to, uint256 d)", [0n, [WETH, USDC], to, far]) }, "v2 from ETH");
  await act(WALLET, { to: V2_ROUTER, data: enc(V2.replace("TokensForTokens", "TokensForETH"), [10n ** 8n, 0n, [USDC, WETH], to, far]) }, "v2 to ETH");
  for (const [i, o] of [[USDC, WETH], [WETH, USDC]]) for (const value of i === WETH ? [0n, 10n ** 17n] : [0n]) {
    const p = { tokenIn: i, tokenOut: o, fee: 500, recipient: to, deadline: far, amountIn: i === USDC ? 10n ** 9n : 10n ** 17n, amountOutMinimum: 0n, l: 0n };
    await act(WALLET, { to: V3_ROUTER02, value: word(value), data: enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 l) p)", [p]) }, "v3 router02");
    await act(WALLET, { to: V3_ROUTER, value: word(value), data: enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 l) p)", [p]) }, "v3 router");
  }
}
// Universal Router, paid through Permit2
for (const t of Object.keys(TOKENS)) { await act(WALLET, { to: PERMIT2, data: encodeFunctionData({ abi: P2ABI, functionName: "allowance", args: [WALLET, t as Hex, UNIVERSAL] }) }, "permit2 allowance"); await act(WALLET, { to: PERMIT2, data: enc("function approve(address t, address s, uint160 n, uint48 e)", [t, UNIVERSAL, 1n << 100n, 2 ** 47]) }, "permit2 approve", true); }
const run = async (parts: Parameters<typeof execute>[0], value = 0n, why = "") => { const x = execute(parts, value); await act(WALLET, { ...x, value: word(value) }, "universal " + why); };
const K = 10n ** 9n, E = 10n ** 17n;
for (const to of [ME, EVIL]) { await run([v2(to, K, 0n, [USDC, WETH])], 0n, "v2"); await run([v3(to, K, 0n, USDC, 500, WETH)], 0n, "v3"); await run([v3(HERE, K, 0n, USDC, 500, WETH), unwrap(to, 0n)], 0n, "v3 to ETH"); await run([wrap(HERE, E), v3(to, ALL, 0n, WETH, 500, USDC, false)], E, "ETH to v3"); await run([v2(HERE, E, 0n, [WETH, USDC]), sweep(USDC, to, 0n)], 0n, "sweep"); }
await run([v4([single(USDC, true, E, 0n), settleAll(ETH, E), takeAll(USDC, 0n)])], E, "v4 from ETH"); await run([v4([single(USDC, false, K, 0n), settleAll(USDC, K), takeAll(ETH, 0n)])], 0n, "v4 to ETH");
for (const a of [UNIVERSAL]) for (const t of Object.keys(TOKENS)) await act(WALLET, { to: t, data: encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [a as Hex] }) }, "balanceOf");
for (const [r, t] of [[V3_ROUTER02, USDC], [V3_ROUTER02, WETH]]) await act(EVIL, { to: r, data: enc("function sweepToken(address t, uint256 m, address to)", [t, 0n, EVIL]) }, "sweep");
await act(WALLET, { to: WETH, value: "0x1", data: "0xd0e30db0" }, "wrap"); await act(WALLET, { to: WETH, data: enc("function withdraw(uint256 a)", [1n]) }, "unwrap");
for (const a of [SHOP, EVIL, BOSS]) { await act(WALLET, { to: NFT, data: enc("function transferFrom(address from, address to, uint256 id)", [WALLET, a, NFT_ID]) }, "nft"); await act(WALLET, { to: NFT, data: enc("function setApprovalForAll(address o, bool y)", [a, true]) }, "operator", true); await act(WALLET, { to: NFT, data: enc("function approve(address o, uint256 id)", [a, NFT_ID]) }, "nft approve");
  await act(WALLET, { to: NFT, data: encodeFunctionData({ abi: ABI, functionName: "isApprovedForAll", args: [WALLET, a as Hex] }) }, "isApprovedForAll"); await act(WALLET, { to: PEPE, data: enc("function transferOwnership(address o)", [a]) }, "ownership"); await act(a, { to: NFT, data: enc("function transferFrom(address from, address to, uint256 id)", [WALLET, a, NFT_ID]) }, "nft pull"); }
// signatures: the access list has to come from a call that succeeds, so they are really signed
const T = (s: string) => s.split(",").map(x => ({ name: x.split(":")[0], type: x.split(":")[1] })), USD = { name: "USD Coin", version: "2", chainId: 1, verifyingContract: USDC as Hex };
await call("evm_revert", [base]);
for (const s of [SHOP, EVIL, BOSS, ...[V2_ROUTER, V3_ROUTER02, V3_ROUTER, PERMIT2, UNIVERSAL]]) {
  const m = { owner: WALLET, spender: s as Hex, value: 1n, nonce: 0n, deadline: far }, p = parseSignature(await owner.signTypedData({ primaryType: "Permit", domain: USD, types: { Permit: T("owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256") }, message: m }));
  await act(EVIL, { to: USDC, data: enc("function permit(address o, address s, uint256 n, uint256 d, uint8 v, bytes32 r, bytes32 t)", [WALLET, s, 1n, far, 27 + p.yParity!, p.r, p.s]) }, "permit");
  const n = "0x" + "07".repeat(32) as Hex, x = { from: WALLET, to: s as Hex, value: 1n, validAfter: 0n, validBefore: far, nonce: n }, q = parseSignature(await owner.signTypedData({ primaryType: "TransferWithAuthorization", domain: USD, types: { TransferWithAuthorization: T("from:address,to:address,value:uint256,validAfter:uint256,validBefore:uint256,nonce:bytes32") }, message: x }));
  await act(EVIL, { to: USDC, data: enc("function transferWithAuthorization(address a, address b, uint256 n, uint256 x, uint256 y, bytes32 z, uint8 v, bytes32 r, bytes32 s)", [WALLET, s, 1n, 0n, far, n, 27 + q.yParity!, q.r, q.s]) }, "3009");
}
for (const [f, args] of [["getApproved", [NFT_ID]], ["ownerOf", [NFT_ID]]] as const) await act(WALLET, { to: NFT, data: encodeFunctionData({ abi: ABI, functionName: f, args } as any) }, f);
await act(WALLET, { to: NFT, data: encodeFunctionData({ abi: ABI, functionName: "isApprovedForAll", args: [WALLET, PERMIT2] }) }, "isApprovedForAll");
await act(WALLET, { to: PEPE, data: encodeFunctionData({ abi: ABI, functionName: "owner" }) }, "owner"); note(ACCOUNT_7702); note(PERMIT2);

const alloc: Record<string, any> = {};
for (const [a, slots] of touched) {
  const storage: Record<string, string> = {};
  for (const s of slots) { const v = await call("eth_getStorageAt", [a, s, "latest"]); if (BigInt(v)) storage[s] = v; }
  alloc[a] = { nonce: Number(await call("eth_getTransactionCount", [a, "latest"])), balance: await call("eth_getBalance", [a, "latest"]), code: await call("eth_getCode", [a, "latest"]), storage };
}
const head = await call("eth_getBlockByNumber", ["latest", false]);
node.stop();
const z = gzipSync(JSON.stringify({ source: "Ethereum mainnet", block, timestamp: Number(head.timestamp), accounts: alloc }), { level: 9 });
writeFileSync(new URL("./world-state.json.gz", import.meta.url), z);
console.log(`block ${block}: ${touched.size} accounts, ${[...touched.values()].reduce((n, s) => n + s.size, 0)} slots, ${(z.length / 1e3).toFixed(0)} KB`);
process.exit(0);
