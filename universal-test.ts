// Uniswap Universal Router: what the decoder reduces a call to, and what it refuses. Run: npx tsx universal-test.ts
import { decodeFunctionData, encodeFunctionData, parseAbi } from "viem";
import { readUniversalRouter } from "./universal-router.js";
import { evmToProposedTxs, inspectEvmTx, type EvmContext } from "./evm-adapter.js";
import { newState } from "./shield.js";
import * as U from "./fork/universal.js";
import { encodeAbiParameters, parseAbiParameters } from "viem";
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
equal("v4, token in", go([U.v4([U.single(USDC, false, 1n, 1n), U.settleAll(USDC, 100n), U.takeAll(ETH, 5n)])]), [USDC, 100n, "native", 5n]);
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
refuses("fee to someone", [U.v2(HERE, 100n, 5n, [USDC, WETH]), U.portion(WETH, EVIL, 100n), U.sweep(WETH, ME, 1n)], /command 0x06/);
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
finish();
