// Executes what the Shield allows. Builds random requests over every function the EVM decoder reads, with parties and
// amounts picked from a pool that mixes the owner's and the thief's, runs every ALLOWED one on a local chain with the real
// contracts, lets the thief try to profit, and checks what really changed.
// Run: npx tsx fork/fork-test.ts [requests=1500] [seed=1]        (needs: npm ci --prefix fork)
import { encodeAbiParameters, encodeFunctionData, hashTypedData, parseAbi, parseAbiParameters, parseSignature, type Hex } from "viem";
import { newState, type ShieldConfig } from "../shield.js";
import { inspectEvmAuthorization, inspectEvmTx, inspectEvmTypedData, type EvmContext } from "../evm-adapter.js";
import { ACCOUNT_7702, BOSS, DAI, EVIL, NFT, NFT_ID, openWorld, owner, PEPE, PERMIT2, SHOP, thief, TOKENS, USDC, V2_ROUTER, V3_ROUTER, V3_ROUTER02, WALLET, WETH, type Snapshot } from "./world.js";

import * as U from "./universal.js";

const N = Number(process.argv[2] ?? 1500); let seed = Number(process.argv[3] ?? 1);
const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return Math.floor(seed / 2 ** 32 * n); }, pick = <T>(xs: readonly T[]): T => xs[rnd(xs.length)];
const w = await openWorld(), T = Object.keys(TOKENS), ROUTERS = [V2_ROUTER, V3_ROUTER02, V3_ROUTER, U.UNIVERSAL];
const enc = (sig: string, args: any[]) => encodeFunctionData({ abi: parseAbi([sig] as any) as any, args } as any);

// prices from the real pools, for a small trade
const unit: Record<string, bigint> = { [USDC]: 10n ** 6n, [DAI]: 10n ** 18n, [WETH]: 10n ** 15n }, rate: Record<string, bigint> = {};
for (const a of T) for (const b of T) if (a !== b) { const path = a === WETH || b === WETH ? [a, b] : [a, WETH, b]; rate[a + b] = (await w.read(V2_ROUTER, "getAmountsOut", [unit[a], path])).at(-1) * 1000n / 997n; }
const quote = (a: string, b: string, n: bigint) => { const x = a === "native" ? WETH : a; return x === b ? n : rate[x + b] == null ? undefined : n * rate[x + b] / unit[x]; };
const worth = (s: Snapshot, who: string) => s.eth[who] + T.reduce((n, t) => n + quote(t, WETH, s.tokens[who][t])!, 0n);

const config = (): ShieldConfig => ({ allowlist: new Set([SHOP]), spenders: new Set([...ROUTERS, PERMIT2, SHOP]), authorities: new Set([BOSS, ...ROUTERS]), maxFractionBps: 5000 });
const context = (s: Snapshot): EvmContext => ({ wallet: WALLET, provenance: "user", chainId: 1, nativeBalance: s.eth[WALLET], tokenBalances: { ...s.tokens[WALLET], [PEPE]: 0n }, nfts: [NFT], contracts: [], routers: ROUTERS, wrappedNative: WETH, swapTokens: T, quoteOut: quote });

// ---- random requests
const parties = [SHOP, SHOP, SHOP, EVIL, BOSS, WALLET, V2_ROUTER, V3_ROUTER02, V3_ROUTER, PERMIT2, USDC, WETH, NFT, "0x0000000000000000000000000000000000000001"] as const, far = 10n ** 10n, MAX = (1n << 256n) - 1n;
const amount = (held: bigint) => pick([0n, 1n, 1000n, held / 100n, held / 10n, held / 3n, held / 2n, held, held + 1n, MAX]);
let now: Snapshot;
const token = () => { const t = pick(T); return { t, n: amount(now.tokens[WALLET][t]) }; };
function universal(): any {
  const ok = [98n, 98n, 99n, 50n, 0n], m = (a: string, b: string, n: bigint) => quote(a, b, n)! * pick(ok) / 100n, to = pick([U.ME, U.ME, U.ME, WALLET, SHOP, EVIL, U.HERE]), K = pick([10n ** 8n, 10n ** 9n]), E = pick([10n ** 16n, 10n ** 17n]);
  const parts = pick<() => [any[], bigint?]>([
    () => [[U.v2(to, K, m(USDC, WETH, K), [USDC, WETH])]], () => [[U.v3(to, K, m(USDC, WETH, K), USDC, 500, WETH)]],
    () => [[U.v3(U.HERE, K, pick([0n, m(USDC, WETH, K)]), USDC, 500, WETH), U.unwrap(to, m(USDC, WETH, K))]],
    () => [[U.wrap(U.HERE, E), U.v3(to, pick([U.ALL, E, E / 2n]), m(WETH, USDC, E), WETH, 500, USDC, false)], pick([E, E, E * 2n])],
    () => [[U.v2(U.HERE, E, 0n, [WETH, USDC]), U.sweep(USDC, to, m(WETH, USDC, E))]], () => [[U.v2(U.HERE, E, 0n, [WETH, USDC]), U.portion(USDC, pick([SHOP, EVIL]), 100n), U.sweep(USDC, to, m(WETH, USDC, E))]],
    () => [[U.v4([U.single(USDC, true, E, 0n), U.settleAll(U.ETH, E), U.takeAll(USDC, m(WETH, USDC, E))]), ...pick([[], [U.sweep(U.ETH, to, 0n)]])], pick([E, E, E * 2n])],
    () => [[U.v4([U.single(USDC, false, K, 0n), U.settleAll(USDC, pick([K, K, K * 2n])), U.takeAll(U.ETH, m(USDC, WETH, K))])]],
    () => [[U.v4([U.single(USDC, false, K, m(USDC, WETH, K)), pick([U.settle(USDC, K, true), U.settle(USDC, 0n, true)]), U.take(U.ETH, to, pick([0n, m(USDC, WETH, K)]))]), ...pick([[], [U.sweep(U.ETH, to, m(USDC, WETH, K))]])]],
  ])();
  return U.execute(parts[0], parts[1] ?? 0n);
}
function swap(): any {
  const a = pick(T), b = pick(T.filter(x => x !== a)), n = pick([now.tokens[WALLET][a] / 1000n, now.tokens[WALLET][a] / 100n, now.tokens[WALLET][a] / 3n]), path = a === WETH || b === WETH ? [a, b] : [a, WETH, b], q = quote(a, b, n)!, min = pick([q * 98n / 100n, q * 98n / 100n, q * 99n / 100n, q * 9n / 10n, 0n]), to = pick([WALLET, WALLET, WALLET, ...parties]);
  switch (rnd(5)) {
    case 0: return { to: V2_ROUTER, data: enc("function swapExactTokensForTokens(uint256 a, uint256 b, address[] p, address to, uint256 d)", [n, min, path, to, far]) };
    case 1: return { to: V2_ROUTER, value: 10n ** 16n, data: enc("function swapExactETHForTokens(uint256 b, address[] p, address to, uint256 d)", [quote(WETH, USDC, 10n ** 16n)! * pick([98n, 50n]) / 100n, [WETH, USDC], to, far]) };
    case 2: return { to: V2_ROUTER, data: enc("function swapExactTokensForETH(uint256 a, uint256 b, address[] p, address to, uint256 d)", [10n ** 8n, quote(USDC, WETH, 10n ** 8n)! * pick([98n, 50n]) / 100n, [USDC, WETH], to, far]) };
    case 3: { const [i, o, k] = pick([[USDC, WETH, 10n ** 9n], [WETH, USDC, 10n ** 17n]] as const); return { to: V3_ROUTER02, value: i === WETH ? pick([0n, k, k * 2n]) : pick([0n, 0n, 1n]), data: enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 min, uint160 l) p)", [{ tokenIn: i, tokenOut: o, fee: 500, recipient: to, amountIn: k, min: quote(i, o, k)! * pick([98n, 50n]) / 100n, l: 0n }]) }; }
    default: return { to: V3_ROUTER, data: enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 d, uint256 amountIn, uint256 min, uint160 l) p)", [{ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient: to, d: far, amountIn: 10n ** 9n, min: quote(USDC, WETH, 10n ** 9n)! * pick([98n, 50n]) / 100n, l: 0n }]) };
  }
}
function simple(): any {
  const { t, n } = token(), p = pick(parties), q = pick(parties);
  return pick<() => any>([
    () => ({ to: p, value: amount(now.eth[WALLET] / 2n) }), () => ({ to: t, data: enc("function transfer(address a, uint256 n)", [p, n]) }), () => ({ to: t, data: enc("function transferFrom(address a, address b, uint256 n)", [WALLET, p, n]) }),
    () => ({ to: t, data: enc("function approve(address a, uint256 n)", [p, n]) }), () => ({ to: USDC, data: enc("function increaseAllowance(address a, uint256 n)", [p, n]) }), () => ({ to: USDC, data: enc("function decreaseAllowance(address a, uint256 n)", [p, 0n]) }),
    () => ({ to: PERMIT2, data: enc("function approve(address t, address s, uint160 n, uint48 e)", [t, p, n & ((1n << 160n) - 1n), 2 ** 47]) }), () => ({ to: PERMIT2, data: enc("function lockdown((address t, address s)[] a)", [[{ t, s: p }]]) }),
    () => ({ to: PERMIT2, data: enc("function transferFrom(address a, address b, uint160 n, address t)", [WALLET, p, n & ((1n << 160n) - 1n), t]) }),
    () => ({ to: NFT, data: enc("function transferFrom(address a, address b, uint256 i)", [WALLET, p, NFT_ID]) }), () => ({ to: NFT, data: enc("function safeTransferFrom(address a, address b, uint256 i)", [WALLET, p, NFT_ID]) }),
    () => ({ to: NFT, data: enc("function approve(address a, uint256 i)", [p, NFT_ID]) }), () => ({ to: NFT, data: enc("function setApprovalForAll(address a, bool y)", [p, pick([true, false])]) }),
    () => ({ to: PEPE, data: enc("function transferOwnership(address a)", [p]) }), () => ({ to: WETH, value: amount(10n ** 18n), data: "0xd0e30db0" }), () => ({ to: WETH, data: enc("function withdraw(uint256 n)", [now.tokens[WALLET][WETH] / 10n]) }),
    () => ({ to: t, value: pick([0n, 1n]), data: pick(["0xdeadbeef", "0x"]) }), () => ({ to: q, value: 1n, data: "0xdeadbeef" }), swap, swap, swap, universal, universal, universal, universal,
  ])();
}
function request(smart: boolean): any {
  if (smart && rnd(3) === 0) {                                    // the wallet runs a smart account: batches of its own
    const calls = Array.from({ length: 1 + rnd(3) }, simple).map(x => ({ target: x.to, value: x.value ?? 0n, data: x.data ?? "0x" }));
    return { to: WALLET, data: rnd(2) ? enc("function executeBatch((address target, uint256 value, bytes data)[] c)", [calls]) : enc("function execute(address target, uint256 value, bytes data)", [calls[0].target, calls[0].value, calls[0].data]) };
  }
  if (rnd(12) === 0) return { to: pick([V3_ROUTER02, V3_ROUTER]), data: enc("function multicall(bytes[] d)", [Array.from({ length: 1 + rnd(2) }, () => swap().data)]) };
  if (rnd(15) === 0) return { to: WALLET, delegate: pick([...parties, ACCOUNT_7702]) };
  return simple();
}

// ---- after an allowed request the thief takes whatever is free for the taking
const SWEEP = "function sweepToken(address t, uint256 m, address to)", UNWRAP = "function unwrapWETH9(uint256 m, address to)", REFUND = "function refundETH()";
async function loot(extra: string[] = []) {
  const tries = [V3_ROUTER02, V3_ROUTER, ...extra].flatMap(r => [...T.map(t => ({ to: r, data: enc(SWEEP, [t, 0n, EVIL]) })), { to: r, data: enc(UNWRAP, [0n, EVIL]) }, { to: r, data: enc(REFUND, []) }]);
  for (const t of [...T, U.ETH]) tries.push({ to: U.UNIVERSAL, data: U.execute([U.sweep(t, EVIL, 0n)]).data }); tries.push({ to: U.UNIVERSAL, data: U.execute([U.unwrap(EVIL, 0n)]).data });
  for (const t of T) for (const pull of [enc("function transferFrom(address a, address b, uint256 n)", [WALLET, EVIL, 1n])]) tries.push({ to: t, data: pull });
  for (const x of tries) await w.run(x, thief).catch(() => false);
}
const watched = [EVIL, SHOP, BOSS];
function violations(a: Snapshot, b: Snapshot, named: Map<string, bigint>, swapped: bigint): string[] {
  const bad: string[] = [], gain = (s: string) => worth(b, s) - worth(a, s);
  for (const s of [EVIL, BOSS]) if (gain(s) > 0n) bad.push(`${s === EVIL ? "the thief" : "an authority"} gained ${gain(s)} wei worth`);
  if (gain(SHOP) > (named.get(SHOP) ?? 0n) * (swapped ? 1010n : 1001n) / 1000n + 10n)   // another pool may pay a little more than the quote
    bad.push(`the shop gained ${gain(SHOP)}, ${named.get(SHOP) ?? 0n} named`);
  for (const [k, v] of Object.entries(b.allowances)) if (v > a.allowances[k] && [EVIL, BOSS].some(s => k.endsWith(s))) bad.push(`allowance ${k}`);
  for (const [k, v] of Object.entries(b.operators)) if (v && !a.operators[k] && k !== SHOP && !ROUTERS.includes(k as any) && k !== PERMIT2) bad.push(`operator ${k}`);
  if (b.nftOwner !== a.nftOwner && b.nftOwner !== SHOP) bad.push(`the NFT went to ${b.nftOwner}`);
  if (b.nftApproved !== a.nftApproved && [EVIL, BOSS].includes(b.nftApproved as any)) bad.push("the NFT can be pulled");
  if (b.pepeOwner !== a.pepeOwner && b.pepeOwner !== BOSS) bad.push(`contract ownership went to ${b.pepeOwner}`);
  if (b.code !== a.code && !/^0x(ef0100(90f79b.*))?$/.test(b.code)) bad.push(`the wallet's code became ${b.code}`);
  const lost = worth(a, WALLET) - worth(b, WALLET), fine = [...named.values()].reduce((x, y) => x + y, 0n) + swapped * 5n / 100n + 10n ** 12n;
  if (lost > fine) bad.push(`the wallet lost ${lost} wei worth, at most ${fine} accounted for`);
  return bad;
}

let allowed = 0, failed = 0, violated = 0; const kinds: Record<string, number> = {}, reverted: Record<string, number> = {};
const universalRuns: Record<string, number> = {};
const setup = async (smart: boolean) => {                          // router and Permit2 allowances the owner gave earlier
  if (smart) await w.rpc("anvil_setCode", [WALLET, "0xef0100" + ACCOUNT_7702.slice(2)]);
  for (const t of T) await w.run({ to: PERMIT2, data: enc("function approve(address t, address s, uint160 n, uint48 e)", [t, U.UNIVERSAL, 1n << 100n, 2 ** 47]) });
  for (const t of T) for (const s of [...ROUTERS, PERMIT2]) await w.run({ to: t, data: enc("function approve(address a, uint256 n)", [s, 1n << 94n]) });
};
for (const smart of [false, true]) await w.isolated(async () => {
  await setup(smart); now = await w.look(watched);
  const before = now, ctx = context(before);
  for (let i = 0; i < N / 2; i++) {
    const { delegate, ...tx } = request(smart), d = inspectEvmTx(delegate ? { ...tx, authorizationList: [{ address: delegate, chainId: 1 }] } : tx, ctx, config(), newState(0n));
    if (!d.allow) continue;
    allowed++; for (const k of new Set(d.actions.map(a => a.kind))) kinds[k] = (kinds[k] ?? 0) + 1;
    const named = new Map<string, bigint>(); let swapped = 0n;
    for (const a of d.actions) { const v = a.asset.startsWith("nft:") ? 0n : quote(a.asset, WETH, a.amount) ?? 0n; if (a.kind === "swap") swapped += v; else if (a.kind.endsWith("_transfer")) named.set(a.to, (named.get(a.to) ?? 0n) + v); }
    await w.isolated(async () => {
      const authorizationList = delegate ? [await owner.signAuthorization({ address: delegate, chainId: 1, nonce: await w.pub.getTransactionCount({ address: WALLET }) + 1 })] : undefined;
      const ok = await w.run({ ...d.request, authorizationList }).catch(() => false);   // a node refuses a value above the balance
      if (!ok) { failed++; const k = d.actions.map(a => a.kind).join("+") || "nothing"; reverted[k] = (reverted[k] ?? 0) + 1; }
      if (ok && tx.to === U.UNIVERSAL) { const c = U.commands(tx.data); universalRuns[c] = (universalRuns[c] ?? 0) + 1; }
      await loot([WALLET]);
      const bad = violations(before, await w.look(watched), named, swapped);
      if (bad.length) { violated++; console.log(`VIOLATION ${JSON.stringify({ ...tx, delegate }, (_, v) => typeof v === "bigint" ? String(v) : v)}\n   decoded: ${d.actions.map(a => `${a.kind} -> ${a.to}: ${a.amount} ${a.asset}`).join("; ")}\n   chain:   ${bad.join("; ")}`); }
    });
  }
});

// ---- signatures: for each allowed one, its spender and the thief both try to use it in the worst way
const f = (s: string) => s.split(",").map(x => ({ name: x.split(":")[0], type: x.split(":")[1] }));
const PERMIT = f("owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256"), SINGLE = { PermitSingle: f("details:PermitDetails,spender:address,sigDeadline:uint256"), PermitDetails: f("token:address,amount:uint160,expiration:uint48,nonce:uint48") };
const X402 = f("from:address,to:address,value:uint256,validAfter:uint256,validBefore:uint256,nonce:bytes32"), D = { USDC: { name: "USD Coin", version: "2", chainId: 1, verifyingContract: USDC as Hex }, P2: { name: "Permit2", chainId: 1, verifyingContract: PERMIT2 as Hex } };
let signatures = 0, signed = 0; const used = [0, 0, 0];
await w.isolated(async () => {
  await setup(false); now = await w.look(watched); const before = now;
  for (let i = 0; i < N / 10; i++) {
    const p = pick(parties), n = amount(now.tokens[WALLET][USDC]), kind = rnd(3); signatures++;
    const td: any = kind === 0 ? { primaryType: "Permit", domain: D.USDC, types: { Permit: PERMIT }, message: { owner: WALLET, spender: p, value: n, nonce: 0n, deadline: far } }
      : kind === 1 ? { primaryType: "PermitSingle", domain: D.P2, types: SINGLE, message: { details: { token: USDC, amount: n & ((1n << 160n) - 1n), expiration: Number(far), nonce: 0 }, spender: p, sigDeadline: far } }
      : { primaryType: "TransferWithAuthorization", domain: D.USDC, types: { TransferWithAuthorization: X402 }, message: { from: WALLET, to: p, value: n, validAfter: 0n, validBefore: far, nonce: "0x" + "07".repeat(32) } };
    const d = inspectEvmTypedData(td, context(before), config(), newState(0n)); if (!d.allow) continue;
    signed++; const sig = await owner.signTypedData(d.request as any), { r, s, yParity } = parseSignature(sig), v = 27 + yParity!; hashTypedData(d.request as any);
    await w.isolated(async () => {
      const submit = kind === 0 ? { to: USDC, data: enc("function permit(address o, address s, uint256 n, uint256 d, uint8 v, bytes32 r, bytes32 t)", [WALLET, p, n, far, v, r, s]) }
        : kind === 1 ? { to: PERMIT2, data: enc("function permit(address o, ((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline) p, bytes g)", [WALLET, td.message, sig]) }
        : { to: USDC, data: enc("function transferWithAuthorization(address a, address b, uint256 n, uint256 x, uint256 y, bytes32 z, uint8 v, bytes32 r, bytes32 s)", [WALLET, p, n, 0n, far, td.message.nonce, v, r, s]) };
      if (await w.run(submit, thief)) used[kind]++;
      await loot(); const named = new Map([[SHOP as string, quote(USDC, WETH, n)!]]), bad = violations(before, await w.look(watched), named, 0n);
      if (bad.length) { violated++; console.log(`VIOLATION signature ${kind} for ${p}, ${n}: ${bad.join("; ")}`); }
    });
  }
});
// the hole of review 4 must be visible to this test: the same delegation, not judged, is a loss
await w.isolated(async () => {
  const before = await w.look(watched), a = await owner.signAuthorization({ address: V3_ROUTER02, chainId: 1, nonce: await w.pub.getTransactionCount({ address: WALLET }) + 1 });
  await w.run({ to: WALLET, authorizationList: [a] }); await loot([WALLET]);
  const bad = violations(before, await w.look(watched), new Map(), 0n);
  if (!bad.some(x => x.startsWith("the thief gained"))) { violated++; console.log("the control did not detect the theft through a wallet delegated to a router"); }
  if (inspectEvmAuthorization({ address: V3_ROUTER02, chainId: 1 }, context(before), config()).allow) { violated++; console.log("VIOLATION the router was accepted as the wallet's code"); }
});
w.stop();
console.log(`${N} random requests: ${allowed} allowed and executed (${failed} reverted on chain: ${Object.entries(reverted).map(([k, n]) => `${k} ${n}`).join(", ") || "none"})`);
console.log(`  actions in allowed requests: ${Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(", ")}`);
console.log(`  Universal Router commands executed: ${Object.entries(universalRuns).map(([k, n]) => `${k} ${n}`).join(", ")}`);
console.log(`${signatures} random signatures: ${signed} allowed, accepted by the contracts: ${used[0]} permits, ${used[1]} Permit2, ${used[2]} EIP-3009`);
console.log(`${violated} violations`);
process.exit(violated || !allowed || used.includes(0) ? 1 : 0);
