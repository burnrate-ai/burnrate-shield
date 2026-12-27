// Swap routers: Uniswap Universal Router and Jupiter. What the decoder reduces a call to, and what it refuses. Run: npx tsx router-test.ts
import { decodeFunctionData, encodeFunctionData, parseAbi } from "viem";
import { readUniversalRouter } from "./universal-router.js";
import { evmToProposedTxs, inspectEvmTx, type EvmContext } from "./evm-adapter.js";
import { newState } from "./shield.js";
import * as U from "./fork/universal.js";
import { encodeAbiParameters, parseAbiParameters } from "viem";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { createCloseAccountInstruction, createTransferInstruction, NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { JUPITER } from "./jupiter-route.js";
import { inspectSolanaTx, solanaToProposedTxs, type SolanaContext } from "./solana-adapter.js";
import { check, equal, finish } from "./test-util.js";

const A = (n: string) => ("0x" + n.repeat(40).slice(0, 40)) as `0x${string}`, WALLET = A("a1"), EVIL = A("e6"), USDC = A("c3"), WETH = A("c4"), DAI = A("d5"), R = U.UNIVERSAL, { ME, HERE, ALL, ETH } = U;
const read = (x: { data: any; value: bigint }, weth: string | undefined = WETH) => { const s = readUniversalRouter(x.data, x.value, WALLET, R, weth); return [s.tokenIn, s.amountIn, s.tokenOut, s.minOut]; };
const go = (parts: any[], value = 0n) => read(U.execute(parts, value));
const refuses = (name: string, parts: any[], why: RegExp, value = 0n, weth: string | undefined = WETH) => { let d; try { read(U.execute(parts, value), weth); d = { allow: true, reason: "no error" }; } catch (e) { d = { allow: false, reason: (e as Error).message }; } check(name, d, false, why); };

for (const to of [ME, WALLET]) { equal(`v2 to ${to}`, go([U.v2(to, 100n, 5n, [USDC, WETH])]), [USDC, 100n, WETH, 5n]); equal(`v3 to ${to}`, go([U.v3(to, 100n, 5n, USDC, 500, WETH)]), [USDC, 100n, WETH, 5n]); }
equal("v2 over two hops", go([U.v2(ME, 100n, 5n, [USDC, WETH, DAI])]), [USDC, 100n, DAI, 5n]);
equal("without a deadline", (() => { const { args } = decodeFunctionData({ abi: parseAbi(["function execute(bytes c, bytes[] i, uint256 d)"]), data: U.execute([U.v2(ME, 1n, 2n, [USDC, WETH])]).data }); return read({ value: 0n, data: encodeFunctionData({ abi: parseAbi(["function execute(bytes c, bytes[] i)"]), args: [args[0], args[1]] }) }); })(), [USDC, 1n, WETH, 2n]);
equal("split over two pools", go([U.v2(ME, 60n, 3n, [USDC, WETH]), U.v3(ME, 40n, 2n, USDC, 500, WETH)]), [USDC, 100n, WETH, 5n]);
equal("ETH in", go([U.wrap(HERE, 100n), U.v3(ME, ALL, 5n, WETH, 500, USDC, false)], 100n), ["native", 100n, USDC, 5n]);
equal("ETH in, exact amounts", go([U.wrap(HERE, 100n), U.v2(ME, 100n, 5n, [WETH, USDC], false)], 100n), ["native", 100n, USDC, 5n]);
equal("ETH in, wrap everything", go([U.wrap(HERE, ALL), U.v2(ME, 100n, 5n, [WETH, USDC], false)], 100n), ["native", 100n, USDC, 5n]);
equal("ETH out", go([U.v3(HERE, 100n, 5n, USDC, 500, WETH), U.unwrap(ME, 4n)]), [USDC, 100n, "native", 5n]);
equal("ETH out, the minimum is set on the unwrap", go([U.v3(HERE, 100n, 0n, USDC, 500, WETH), U.unwrap(ME, 4n)]), [USDC, 100n, "native", 4n]);
equal("swept to the wallet", go([U.v2(HERE, 100n, 5n, [USDC, WETH]), U.sweep(WETH, ME, 7n)]), [USDC, 100n, WETH, 7n]);
equal("the sweep's lower minimum does not lower the guarantee", go([U.v2(HERE, 100n, 5n, [USDC, WETH]), U.sweep(WETH, ME, 1n)]), [USDC, 100n, WETH, 5n]);
equal("two steps through the router", go([U.v2(HERE, 100n, 5n, [USDC, WETH]), U.v3(ME, ALL, 9n, WETH, 500, DAI, false)]), [USDC, 100n, DAI, 9n]);
equal("sweeping what is not there", go([U.v2(ME, 100n, 5n, [USDC, WETH]), U.sweep(DAI, ME, 0n)]), [USDC, 100n, WETH, 5n]);
equal("unused ETH comes back", go([U.wrap(HERE, 60n), U.v2(ME, 60n, 5n, [WETH, USDC], false), U.sweep(ETH, ME, 0n)], 100n), ["native", 100n, USDC, 5n]);
// V4: the settlement bounds the swap
equal("v4, token in: a hookless exact-input swap owes what it names, whatever SETTLE_ALL allows", go([U.v4([U.single(USDC, false, 1n, 1n), U.settleAll(USDC, 100n), U.takeAll(ETH, 5n)])]), [USDC, 1n, "native", 5n]);
equal("v4, ETH in", go([U.v4([U.single(USDC, true, 100n, 0n), U.settleAll(ETH, 100n), U.takeAll(USDC, 5n)])], 100n), ["native", 100n, USDC, 5n]);
equal("v4, ETH in, change swept", go([U.v4([U.single(USDC, true, 60n, 0n), U.settleAll(ETH, 60n), U.takeAll(USDC, 5n)]), U.sweep(ETH, ME, 0n)], 100n), ["native", 100n, USDC, 5n]);
equal("v4, ETH in, a maximum above what was sent", go([U.v4([U.settleAll(ETH, 200n), U.takeAll(USDC, 5n)])], 100n), ["native", 100n, USDC, 5n]);
for (const op of ["06", "07", "08", "09"]) equal(`v4 swap action ${op} is bounded without being read`, go([U.v4([[op, "0x1234"], U.settleAll(USDC, 100n), U.takeAll(WETH, 5n)])]), [USDC, 100n, WETH, 5n]);
equal("v4, explicit amounts", go([U.v4([U.settle(USDC, 100n, true), U.take(WETH, ME, 5n)])]), [USDC, 100n, WETH, 5n]);
equal("v4, taking all promises nothing", go([U.v4([U.settle(USDC, 100n, true), U.take(WETH, ME, 0n)])]), [USDC, 100n, WETH, 0n]);
equal("v4, take to the router and sweep", go([U.v4([U.settleAll(USDC, 100n), U.take(ETH, HERE, 0n)]), U.sweep(ETH, ME, 5n)]), [USDC, 100n, "native", 5n]);
refuses("v4, paid from the router, which may keep the rest", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.v4([U.settle(WETH, 0n, false), U.takeAll(DAI, 9n)])], /leaves 0xc4/);

refuses("nothing to do", [], /do not match/);
refuses("more commands than inputs", [["00", "0x"]].slice(0, 0), /do not match/);
refuses("recipient is a stranger", [U.v2(EVIL, 100n, 5n, [USDC, WETH])], /pays 0xe6/);
refuses("unwrap to a stranger", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.unwrap(EVIL, 0n)], /pays 0xe6/);
refuses("sweep to a stranger", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.sweep(WETH, EVIL, 0n)], /pays 0xe6/);
refuses("sweep of nothing to a stranger", [U.v2(ME, 100n, 5n, [USDC, WETH]), U.sweep(DAI, EVIL, 0n)], /pays 0xe6/);
refuses("sweep to the router itself", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.sweep(WETH, HERE, 0n)], /sweeps to itself/);
refuses("v4 take to a stranger", [U.v4([U.settleAll(USDC, 100n), U.take(WETH, EVIL, 5n)])], /pays 0xe6/);
for (const to of [HERE, R]) refuses("proceeds left in the router", [U.v2(to, 100n, 5n, [USDC, WETH])], /leaves 0xc4.* in the router/);
refuses("proceeds with no minimum left in the router", [U.v2(HERE, 100n, 0n, [USDC, WETH])], /leaves 0xc4/);
refuses("ETH left in the router", [U.wrap(HERE, 60n), U.v2(ME, 60n, 5n, [WETH, USDC], false)], /leaves native/, 100n);
refuses("wrapped ETH left in the router", [U.wrap(HERE, 100n), U.v2(ME, 60n, 5n, [WETH, USDC], false)], /leaves 0xc4/, 100n);
refuses("part of a swap's proceeds left", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.v2(ME, 5n, 9n, [WETH, DAI], false)], /leaves 0xc4/);
refuses("ETH in v4 left in the router", [U.v4([U.settleAll(ETH, 60n), U.takeAll(USDC, 5n)])], /leaves native/, 100n);
refuses("pays from what it does not hold", [U.v2(ME, 100n, 5n, [USDC, WETH], false)], /does not hold/);
refuses("pays more than it holds", [U.wrap(HERE, 100n), U.v2(ME, 101n, 5n, [WETH, USDC], false)], /more 0xc4.* than it is sure/, 100n);
refuses("wraps more than was sent", [U.wrap(HERE, 101n)], /more native than/, 100n);
refuses("unwraps nothing", [U.unwrap(ME, 1n)], /does not hold/);
refuses("v4 settles ETH that was not sent", [U.v4([U.settleAll(ETH, 1n), U.takeAll(USDC, 5n)])], /does not hold/);
refuses("two inputs", [U.v2(ME, 100n, 5n, [USDC, WETH]), U.v2(ME, 100n, 5n, [DAI, WETH])], /one swap/);
refuses("two outputs", [U.v2(ME, 100n, 5n, [USDC, WETH]), U.v2(ME, 100n, 5n, [USDC, DAI])], /one swap/);
refuses("round trip", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.v2(ME, ALL, 5n, [WETH, USDC], false)], /one swap/);
refuses("the user's whole balance", [U.v2(ME, ALL, 5n, [USDC, WETH])], /bad amount/);
refuses("v4, the user's whole balance", [U.v4([U.settleAll(USDC, ALL), U.takeAll(WETH, 5n)])], /bad amount/);
refuses("v4, open-ended settlement", [U.v4([U.settle(USDC, 0n, true), U.takeAll(WETH, 5n)])], /open-ended/);
refuses("v4, fee to someone", [U.v4([U.settleAll(USDC, 100n), ["10", U.portion(WETH, EVIL, 100n)[1]], U.takeAll(WETH, 5n)])], /V4 action 0x10/);
refuses("v4, actions and parameters differ in number", [["10", encodeAbiParameters(parseAbiParameters("bytes, bytes[]"), ["0x060c", ["0x"]])]], /V4 actions and parameters/);
equal("an interface fee of 1% comes out of the guaranteed proceeds", go([U.v2(HERE, 100n, 5n, [USDC, WETH]), U.portion(WETH, EVIL, 100n), U.sweep(WETH, ME, 1n)]), [USDC, 100n, WETH, 4n]);
refuses("a fee above 1% to someone", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.portion(WETH, EVIL, 101n), U.sweep(WETH, ME, 1n)], /101 bips .* more than an interface fee/);
for (const c of ["01", "02", "03", "05", "07", "09", "0d", "0e", "11", "14", "21", "40", "80", "88", "90"]) refuses(`command 0x${c}`, [[c, U.v2(ME, 100n, 5n, [USDC, WETH])[1]]], new RegExp(`command 0x${c} is not supported`));
for (const p of [[], [USDC]]) refuses("path too short", [U.v2(ME, 1n, 1n, p)], /bad path/);
for (const hex of ["0x", USDC, USDC + "0001f4" + WETH.slice(2, -2)]) refuses("v3 path malformed", [["00", encodeAbiParameters(parseAbiParameters("address, uint256, uint256, bytes, bool"), [ME, 1n, 1n, hex as any, true])]], /bad V3 path/);
refuses("wrapping with no wrapped token configured", [U.wrap(HERE, 1n)], /wrappedNative is not set/, 1n, "");
refuses("unwrapping with no wrapped token configured", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.unwrap(ME, 1n)], /wrappedNative is not set/, 0n, "");

// through the decoder and the rules
const ctx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: WALLET, provenance: "user", nativeBalance: 1000n, chainId: 1, tokenBalances: { [USDC]: 1000n }, routers: [R], wrappedNative: WETH, swapTokens: [WETH, USDC], quoteOut: (_a, b) => b === WETH ? 5n : 5n, ...o });
const cfg = { allowlist: new Set<string>(), spenders: new Set([R]), maxFractionBps: 5000 }, fair = U.execute([U.v2(ME, 100n, 5n, [USDC, WETH])]);
check("fair swap", inspectEvmTx(fair, ctx(), cfg, newState(0n)), true);
check("ETH out counts as the wrapped token", inspectEvmTx(U.execute([U.v3(HERE, 100n, 5n, USDC, 500, WETH), U.unwrap(ME, 5n)]), ctx(), cfg, newState(0n)), true);
check("ETH out, wrapped token not approved", inspectEvmTx(U.execute([U.v3(HERE, 100n, 5n, USDC, 500, WETH), U.unwrap(ME, 5n)]), ctx({ swapTokens: [USDC] }), cfg, newState(0n)), false, /swapTokens/);
{ const asked: string[] = []; evmToProposedTxs(U.execute([U.v3(HERE, 100n, 5n, USDC, 500, WETH), U.unwrap(ME, 5n)]), ctx({ quoteOut: (a, b) => { asked.push(a, b); return 5n; } })); evmToProposedTxs(fair, ctx({ swapTokens: [WETH], quoteOut: (a, b) => { asked.push(a, b); return 5n; } })); evmToProposedTxs(U.execute([U.wrap(HERE, 9n), U.v2(ME, 9n, 5n, [WETH, USDC], false)], 9n), ctx({ quoteOut: (a, b) => { asked.push(a, b); return 5n; } })); equal("the quote is asked for the right pair", asked, [USDC, WETH, USDC, WETH, "native", USDC]); }
check("poor price", inspectEvmTx(U.execute([U.v2(ME, 100n, 4n, [USDC, WETH])]), ctx(), cfg, newState(0n)), false, /slippage 20.0%/);
check("unlisted router", inspectEvmTx(fair, ctx({ routers: [] }), cfg, newState(0n)), false, /cannot tell/);
const permit = (spender: string, n: bigint): any => ["0a", encodeAbiParameters(parseAbiParameters("((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline), bytes"), [{ details: { token: USDC, amount: n, expiration: 1, nonce: 0 }, spender: spender as any, sigDeadline: 1n }, "0x12"])];
equal("a permit inside is an approval", evmToProposedTxs(U.execute([permit(R, 100n), U.v2(ME, 100n, 5n, [USDC, WETH])]), ctx()).map(a => [a.kind, a.to, a.amount]), [["approve", R, 100n], ["swap", R, 100n]]);
check("a permit for a stranger", inspectEvmTx(U.execute([permit(EVIL, 100n), U.v2(ME, 100n, 5n, [USDC, WETH])]), ctx(), cfg, newState(0n)), false, /approval to/);
check("an unlimited permit", inspectEvmTx(U.execute([permit(R, (1n << 160n) - 1n), U.v2(ME, 100n, 5n, [USDC, WETH])]), ctx(), cfg, newState(0n)), false, /unlimited/);

// ---------------------------------------------------------------- Jupiter
const K = () => Keypair.generate().publicKey, W = K(), me = W.toBase58(), mintA = K(), mintB = K(), shop = K(), evil = K(), JUP = new PublicKey(JUPITER), WSOL = NATIVE_MINT, b58 = (p: PublicKey) => p.toBase58();
const srcA = K(), dstB = K(), dstShop = K(), wsol = K(), le = (n: bigint | number, k: number) => Buffer.from(BigInt(n).toString(16).padStart(k * 2, "0"), "hex").reverse();
const body = (amount: bigint | number, out: bigint | number, slip = 100, fee = 0) => Buffer.concat([le(amount, 8), le(out, 8), le(slip, 2), le(fee, 2), le(0, 2), Buffer.from([1, 0, 0, 0, 9, 9])]);
const keys = (ks: PublicKey[]) => ks.map(pubkey => ({ pubkey, isSigner: pubkey.equals(W), isWritable: true }));
const route = (d: Buffer, o: any = {}) => { const { user = W, src = srcA, dst = dstB, a = mintA, b = mintB, extra = JUP } = o; return new TransactionInstruction({ programId: JUP, keys: keys([user, src, dst, a, b, TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, extra, evil, JUP]), data: Buffer.concat([Buffer.from("bb64facc31c4af14", "hex"), d]) }); };
const shared = (d: Buffer, o: any = {}) => { const { user = W, src = srcA, dst = dstB, a = mintA, b = mintB } = o; return new TransactionInstruction({ programId: JUP, keys: keys([evil, user, src, evil, evil, dst, a, b, TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, evil, JUP]), data: Buffer.concat([Buffer.from("d19853937cfed8e9", "hex"), Buffer.from([3]), d]) }); };
const ser = (...x: TransactionInstruction[]) => new Transaction({ feePayer: W, recentBlockhash: b58(evil) } as any).add(...x).serialize({ requireAllSignatures: false }).toString("base64");
const sctx = (o: Partial<SolanaContext> = {}): SolanaContext => ({ wallet: me, provenance: "user", solBalance: 1000n, swapTokens: [b58(mintB), b58(WSOL)], quoteOut: () => 1000n, tokenAccounts: { [b58(srcA)]: { owner: me, mint: b58(mintA), amount: 500n }, [b58(dstB)]: { owner: me, mint: b58(mintB), amount: 0n }, [b58(dstShop)]: { owner: b58(shop), mint: b58(mintB) }, [b58(wsol)]: { owner: me, mint: b58(WSOL), amount: 10n } }, ...o });
const sol = (x: TransactionInstruction[], o = {}) => solanaToProposedTxs(ser(...x), sctx(o)).map(a => [a.kind, a.to, a.asset, a.amount, a.balance, a.slippageBps ?? -1]), stop = (name: string, x: TransactionInstruction[], why: RegExp, o = {}) => { let d; try { sol(x, o); d = { allow: true, reason: "no error" }; } catch (e) { d = { allow: false, reason: (e as Error).message }; } check(name, d, false, why); };
for (const [name, f] of [["route_v2", route], ["shared_accounts_route_v2", shared]] as const) {
  equal(`jup ${name}`, sol([f(body(100, 1000))]), [["swap", JUPITER, b58(mintA), 100n, 500n, 100]]);
  equal(`jup ${name}: the platform fee is a payment to an unlisted account and counts as a loss`, sol([f(body(100, 1000, 100, 100))]), [["spl_transfer", "jupiter-platform-fee", b58(mintA), 1n, 500n, -1], ["swap", JUPITER, b58(mintA), 100n, 500n, 200]]);
  check(`jup ${name}: a platform fee is refused in strict mode`, inspectSolanaTx(ser(f(body(100, 1000, 100, 100))), sctx(), { allowlist: new Set([JUPITER]), maxFractionBps: 5000 }, newState(0n)), false, /jupiter-platform-fee/);
  equal(`jup ${name}: proceeds for someone else are a payment to them`, sol([f(body(100, 1000), { dst: dstShop })]).map(x => x.slice(0, 4)), [["spl_transfer", b58(shop), b58(mintA), 100n], ["swap", JUPITER, b58(mintA), 100n]]);
  stop(`jup ${name}: more than the balance`, [f(body(501, 1000))], /more than the known balance/); equal(`jup ${name}: the whole balance`, sol([f(body(500, 1000))]).length, 1);
  stop(`jup ${name}: an unapproved output`, [f(body(100, 1000))], /swapTokens/, { swapTokens: [] }); stop(`jup ${name}: source of another mint`, [f(body(100, 1000), { a: mintB })], /source account/); stop(`jup ${name}: source not resolved`, [f(body(100, 1000), { src: evil })], /source account/);
  stop(`jup ${name}: source of someone else`, [f(body(100, 1000), { src: dstShop, a: mintB })], /source account/); stop(`jup ${name}: destination not resolved`, [f(body(100, 1000), { dst: evil })], /destination account/); stop(`jup ${name}: destination of another mint`, [f(body(100, 1000), { dst: srcA })], /destination account/);
  stop(`jup ${name}: another signer's tokens`, [f(body(100, 1000), { user: evil })], /another signer/); for (const quoteOut of [undefined, () => undefined, () => 0n]) stop(`jup ${name}: no usable quote`, [f(body(100, 1000))], /no trusted quote/, { quoteOut });
  equal(`jup ${name}: no minimum at all`, sol([f(body(100, 1000, 10000))], { quoteOut: undefined })[0][5], 10000); equal(`jup ${name}: better than the quote`, sol([f(body(100, 5000))])[0][5], 0); equal(`jup ${name}: slippage is rounded up`, sol([f(body(100, 1000))], { quoteOut: () => 991n })[0][5], 11);
  stop(`jup ${name}: slippage above 100%`, [f(body(100, 1000, 10001))], /malformed/); stop(`jup ${name}: fee above 100%`, [f(body(100, 1000, 0, 10001))], /malformed/); stop(`jup ${name}: truncated`, [f(body(100, 1000).subarray(0, 21))], /truncated Jupiter/); equal(`jup ${name}: just the fixed fields`, sol([f(body(100, 1000).subarray(0, 22))]).length, 1);
  equal(`jup ${name}: a fee of 100%`, sol([f(body(100, 1000, 0, 10000))]).map(x => x[5]), [-1, 10000]);
  equal(`jup ${name}: not read unless the owner allows swaps`, sol([f(body(100, 1000))], { swapTokens: undefined })[0][0], "contract_call");
  equal(`jup ${name}: a maximum amount is not negative`, (() => { try { return sol([f(body((1n << 64n) - 1n, 1000))]); } catch (e) { return (e as Error).message; } })(), "the Jupiter swap spends more than the known balance");
}
{ const few = route(body(100, 1000)); few.keys = few.keys.slice(0, 9); stop("jup too few accounts", [few], /truncated Jupiter/); const s2 = shared(body(100, 1000)); s2.keys = s2.keys.slice(0, 11); stop("jup too few accounts, shared", [s2], /truncated Jupiter/); }
equal("jup optional destination account", sol([route(body(100, 1000), { dst: evil, extra: dstShop })]).map(x => x[1]), [b58(shop), JUPITER]);
{ const big = 10n ** 9n, s = newState(0n), one = (x: TransactionInstruction, o = {}) => inspectSolanaTx(ser(x), sctx({ solBalance: big, ...o }), { allowlist: new Set([JUPITER]), maxFractionBps: 5000 }, s); check("jup a swap through the rules", one(route(body(100, 1000))), true); equal("jup a swap is charged for accounts its pools may open", s.fees!.get("solana")!.used, 2_005_000n);
  one(new TransactionInstruction({ programId: JUP, keys: keys([W]), data: Buffer.from("01", "hex") })); equal("jup other instructions are not", s.fees!.get("solana")!.used, 2_010_000n); one(route(body(100, 1000)), { swapTokens: undefined }); equal("jup nor is an unread swap", s.fees!.get("solana")!.used, 2_015_000n); }
equal("jup older instructions stay unread", sol([new TransactionInstruction({ programId: JUP, keys: keys([W]), data: Buffer.from("e517cb977ae3ad2a010000002f0000640001b98f1ca30e0000009e3ee91e00000000b80b00", "hex") })])[0][0], "contract_call");
equal("jup another program with the same data", sol([Object.assign(route(body(100, 1000)), { programId: evil })])[0][0], "contract_call");
const wrapIt = SystemProgram.transfer({ fromPubkey: W, toPubkey: wsol, lamports: 300 });
equal("jup wrapped SOL is measured against all the SOL", sol([wrapIt, route(body(310, 1000), { src: wsol, a: WSOL })]), [["swap", JUPITER, "SOL", 310n, 1010n, 100]]);
stop("jup more wrapped SOL than there is", [wrapIt, route(body(311, 1000), { src: wsol, a: WSOL })], /more than the known balance/);
equal("jup tokens transferred in first can be swapped; the share is of all the wallet holds", (() => { const second = K(); return sol([createTransferInstruction(srcA, second, W, 50), route(body(50, 1000), { src: second })], { tokenAccounts: { ...sctx().tokenAccounts, [b58(second)]: { owner: me, mint: b58(mintA) } } })[0][4]; })(), 500n);
stop("jup SOL a swap paid into the wSOL account is not known, so that account cannot be closed to someone", [route(body(100, 1000), { dst: wsol, b: WSOL }), createCloseAccountInstruction(wsol, shop, W)], /SOL in token account .* is unknown/,
  { tokenAccounts: { ...sctx().tokenAccounts, [b58(wsol)]: { owner: me, mint: b58(WSOL), amount: 10n, lamports: 2_039_290n } } });
equal("jup proceeds can be passed on up to the guaranteed minimum", sol([route(body(100, 1000)), createTransferInstruction(dstB, dstShop, W, 990)])[1].slice(0, 5), ["spl_transfer", b58(shop), b58(mintB), 990n, 990n]);
finish();
