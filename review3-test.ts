// Ordinary actions the re-score of 0.3.1 (2026-12-17) found refused, and what 0.3.2 now reads; the opt-in `limitSwaps`
// (finding M1). Every new reading must still refuse what it cannot prove harmless. Run: npx tsx review3-test.ts
import { encodeAbiParameters, encodeFunctionData, encodePacked, parseAbi, parseAbiParameters, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Authorized, Keypair, Lockup, PublicKey, StakeProgram, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { newState, type ShieldConfig } from "./shield.js";
import { evmToProposedTxs, inspectEvmTx, inspectEvmTypedData, type EvmContext } from "./evm-adapter.js";
import { readUniversalRouter } from "./universal-router.js";
import { inspectSolanaTx, solanaToProposedTxs } from "./solana-adapter.js";
import { guardAccount } from "./guard-viem.js";
import { guardSolana } from "./guard-solana.js";
import { ShieldRefusal, signIn, signInDomain } from "./refusal.js";
import * as U from "./fork/universal.js";
import { check, equal, finish } from "./test-util.js";

(async () => {
const A = (n: string) => ("0x" + n.repeat(40).slice(0, 40)) as Hex;
const WALLET = A("a1"), EVIL = A("e6"), SHOP = A("b2"), USDC = A("c3"), WETH = A("c4"), DAI = A("d5"), V2 = A("72"), V3 = A("73"), R02 = A("74"), UR = U.UNIVERSAL as Hex;
const ME = U.ME as Hex, HERE = U.HERE as Hex, ZERO = A("0"), far = 10n ** 10n;
const enc = (sig: string, args: any[]) => encodeFunctionData({ abi: parseAbi([sig] as any) as any, args } as any);
// quotes: 1 USDC -> 1 DAI -> 1 WETH unit, so the slippage is (amountIn - minOut) / amountIn
const ctx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: WALLET, provenance: "user", nativeBalance: 1000n, chainId: 1, tokenBalances: { [USDC]: 1000n, [DAI]: 1000n, [WETH]: 1000n },
  routers: [V2, V3, R02, UR], wrappedNative: WETH, swapTokens: [USDC, DAI, WETH], quoteOut: (_a, _b, n) => n, ...o });
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP]), spenders: new Set([V2, V3, R02, UR]), maxFractionBps: 5000, maxSwapFractionBps: 10001, ...o });
const go = (tx: any, o: Partial<EvmContext> = {}, c: Partial<ShieldConfig> = {}) => inspectEvmTx(tx, ctx(o), cfg(c), newState(0n));
const acts = (tx: any, o: Partial<EvmContext> = {}) => { try { return evmToProposedTxs(tx, ctx(o)).map(a => [a.kind, a.to, a.asset, a.amount, a.slippageBps ?? -1]); } catch (e) { return (e as Error).message; } };
const path = (...xs: (string | number)[]) => encodePacked(xs.map((_, i) => i % 2 ? "uint24" : "address"), xs as any);

// ---------------------------------------------------------------- E4j: ETH sent to WETH with no calldata is a wrap
check("E4j ETH sent to WETH is a wrap", go({ to: WETH, value: 1000n }), true);
equal("E4j ... and moves nothing", acts({ to: WETH, value: 1000n }), []);
check("E4j wrapping more than the balance", go({ to: WETH, value: 1001n }), false, /wraps more than the native balance/);
check("E4j without wrappedNative the token contract is not a payee", go({ to: WETH, value: 5n }, { wrappedNative: undefined }), false, /not a payee/);

// ---------------------------------------------------------------- V3: multi-hop and exact output (E4f)
const EI = "function exactInput((bytes path, address recipient, uint256 n, uint256 m) p)", EID = "function exactInput((bytes path, address recipient, uint256 d, uint256 n, uint256 m) p)";
const EO = "function exactOutput((bytes path, address recipient, uint256 out, uint256 max) p)", EOD = "function exactOutput((bytes path, address recipient, uint256 d, uint256 out, uint256 max) p)";
const EOS = "function exactOutputSingle((address i, address o, uint24 fee, address recipient, uint256 out, uint256 max, uint160 l) p)", EOSD = "function exactOutputSingle((address i, address o, uint24 fee, address recipient, uint256 d, uint256 out, uint256 max, uint160 l) p)";
const EIS = "function exactInputSingle((address i, address o, uint24 fee, address recipient, uint256 n, uint256 m, uint160 l) p)";
const two = path(USDC, 500, WETH, 3000, DAI);
equal("E4f V3 multi-hop exactInput on router02, 2% tolerance", acts({ to: R02, data: enc(EI, [{ path: two, recipient: WALLET, n: 100n, m: 98n }]) }), [["swap", R02, USDC, 100n, 200]]);
check("E4f ... is allowed", go({ to: R02, data: enc(EI, [{ path: two, recipient: WALLET, n: 100n, m: 98n }]) }), true);
equal("V3 multi-hop, the router02 sentinel for the caller", acts({ to: R02, data: enc(EI, [{ path: two, recipient: ME, n: 100n, m: 99n }]) }), [["swap", R02, USDC, 100n, 100]]);
equal("V3 multi-hop with a deadline (SwapRouter)", acts({ to: V3, data: enc(EID, [{ path: path(USDC, 500, WETH, 500, DAI, 100, WETH), recipient: WALLET, d: far, n: 100n, m: 100n }]) }), [["swap", V3, USDC, 100n, 0]]);
equal("V3 multi-hop: the output token must be approved", acts({ to: R02, data: enc(EI, [{ path: two, recipient: WALLET, n: 100n, m: 98n }]) }, { swapTokens: [WETH] }), `swap output token ${DAI} is not one the owner approved (swapTokens)`);
equal("V3 multi-hop: proceeds for someone else are a payment", acts({ to: R02, data: enc(EI, [{ path: two, recipient: EVIL, n: 100n, m: 98n }]) }), [["erc20_transfer", EVIL, USDC, 100n, -1], ["swap", R02, USDC, 100n, 200]]);
for (const [name, p] of [["empty", "0x"], ["one token", USDC], ["a token and a fee", USDC + "0001f4"], ["one byte short", path(USDC, 500, WETH).slice(0, -2)], ["one byte long", path(USDC, 500, WETH) + "00"]] as const)
  equal(`V3 path ${name}`, acts({ to: R02, data: enc(EI, [{ path: p, recipient: WALLET, n: 100n, m: 98n }]) }), "bad V3 path");
equal("V3 path of exactly one hop", acts({ to: R02, data: enc(EI, [{ path: path(USDC, 500, WETH), recipient: WALLET, n: 100n, m: 98n }]) }), [["swap", R02, USDC, 100n, 200]]);
equal("V3 multi-hop paid in ETH: the attached ETH is the input", acts({ to: R02, value: 100n, data: enc(EI, [{ path: path(WETH, 500, USDC), recipient: WALLET, n: 100n, m: 99n }]) }), [["swap", R02, "native", 100n, 100]]);
equal("V3 multi-hop: ETH attached that is not the input", acts({ to: R02, value: 99n, data: enc(EI, [{ path: path(WETH, 500, USDC), recipient: WALLET, n: 100n, m: 99n }]) }), `${R02} is a router or token contract, not a payee`);
equal("V3 multi-hop: ETH attached to a token-in swap", acts({ to: R02, value: 100n, data: enc(EI, [{ path: two, recipient: WALLET, n: 100n, m: 99n }]) }), `${R02} is a router or token contract, not a payee`);
equal("V3 exactOutputSingle on router02: at most 100 in for exactly 97 out", acts({ to: R02, data: enc(EOS, [{ i: USDC, o: WETH, fee: 500, recipient: ME, out: 97n, max: 100n, l: 0n }]) }), [["swap", R02, USDC, 100n, 300]]);
equal("V3 exactOutputSingle with a deadline (SwapRouter)", acts({ to: V3, data: enc(EOSD, [{ i: USDC, o: WETH, fee: 500, recipient: WALLET, d: far, out: 99n, max: 100n, l: 0n }]) }), [["swap", V3, USDC, 100n, 100]]);
equal("V3 exactOutput: the path runs from the output back to the input", acts({ to: R02, data: enc(EO, [{ path: path(DAI, 500, WETH, 500, USDC), recipient: WALLET, out: 99n, max: 100n }]) }), [["swap", R02, USDC, 100n, 100]]);
equal("V3 exactOutput with a deadline", acts({ to: V3, data: enc(EOD, [{ path: path(DAI, 500, USDC), recipient: WALLET, d: far, out: 100n, max: 100n }]) }), [["swap", V3, USDC, 100n, 0]]);
equal("V3 exact output with ETH attached would leave the rest in the router", acts({ to: R02, value: 100n, data: enc(EOS, [{ i: WETH, o: USDC, fee: 500, recipient: WALLET, out: 99n, max: 100n, l: 0n }]) }), `${R02} is a router or token contract, not a payee`);
check("V3 exact output: a poor price is still a poor price", go({ to: R02, data: enc(EOS, [{ i: USDC, o: WETH, fee: 500, recipient: WALLET, out: 90n, max: 100n, l: 0n }]) }), false, /slippage 10\.0%/);
check("V3 exact output on an unlisted router", go({ to: EVIL, data: enc(EOS, [{ i: USDC, o: WETH, fee: 500, recipient: WALLET, out: 99n, max: 100n, l: 0n }]) }), false, /cannot tell/);
equal("V3 flat swap to the router02 sentinel for itself, outside a multicall: a payment to it", acts({ to: R02, data: enc(EIS, [{ i: USDC, o: WETH, fee: 500, recipient: HERE, n: 100n, m: 99n, l: 0n }]) }), [["erc20_transfer", HERE, USDC, 100n, -1], ["swap", R02, USDC, 100n, 100]]);

// ---------------------------------------------------------------- V2: exact output and fee-on-transfer tokens
const v2 = (name: string, args: any[]) => enc(`function ${name}(${name.includes("ETHFor") ? "uint256 a, address[] p, address to, uint256 d" : "uint256 a, uint256 b, address[] p, address to, uint256 d"})`, args);
equal("V2 fee-on-transfer, tokens", acts({ to: V2, data: v2("swapExactTokensForTokensSupportingFeeOnTransferTokens", [100n, 99n, [USDC, WETH], WALLET, far]) }), [["swap", V2, USDC, 100n, 100]]);
equal("V2 fee-on-transfer, to ETH", acts({ to: V2, data: v2("swapExactTokensForETHSupportingFeeOnTransferTokens", [100n, 98n, [USDC, WETH], WALLET, far]) }), [["swap", V2, USDC, 100n, 200]]);
equal("V2 fee-on-transfer, from ETH", acts({ to: V2, value: 100n, data: v2("swapExactETHForTokensSupportingFeeOnTransferTokens", [97n, [WETH, USDC], WALLET, far]) }), [["swap", V2, "native", 100n, 300]]);
equal("V2 exact output: at most 100 in for exactly 99 out", acts({ to: V2, data: v2("swapTokensForExactTokens", [99n, 100n, [USDC, WETH, DAI], WALLET, far]) }), [["swap", V2, USDC, 100n, 100]]);
equal("V2 exact output to ETH", acts({ to: V2, data: v2("swapTokensForExactETH", [100n, 100n, [USDC, WETH], WALLET, far]) }), [["swap", V2, USDC, 100n, 0]]);
equal("V2 exact output from ETH: the router refunds what it does not need", acts({ to: V2, value: 100n, data: v2("swapETHForExactTokens", [99n, [WETH, USDC], WALLET, far]) }), [["swap", V2, "native", 100n, 100]]);
equal("V2 exact output, proceeds to someone else", acts({ to: V2, data: v2("swapTokensForExactTokens", [99n, 100n, [USDC, WETH], EVIL, far]) }), [["erc20_transfer", EVIL, USDC, 100n, -1], ["swap", V2, USDC, 100n, 100]]);
equal("V2 exact output with ETH attached to a token-in swap", acts({ to: V2, value: 1n, data: v2("swapTokensForExactTokens", [99n, 100n, [USDC, WETH], WALLET, far]) }), `${V2} is a router or token contract, not a payee`);
for (const name of ["swapTokensForExactTokens", "swapETHForExactTokens", "swapExactETHForTokensSupportingFeeOnTransferTokens"]) equal(`V2 ${name}: path too short`, acts({ to: V2, value: 1n, data: v2(name, name.includes("ETHFor") ? [1n, [USDC], WALLET, far] : [1n, 1n, [USDC], WALLET, far]) }), "bad swap path");

// ---------------------------------------------------------------- SwapRouter02 multicall: proceeds paid out by the router
const MC = "function multicall(uint256 d, bytes[] c)", MC1 = "function multicall(bytes[] c)";
const parked = (recipient: string, m = 0n, o = WETH) => enc(EIS, [{ i: USDC, o, fee: 500, recipient, n: 100n, m, l: 0n }]);
const unwrap2 = (min: bigint, to: string) => enc("function unwrapWETH9(uint256 m, address to)", [min, to]), unwrap1 = (min: bigint) => enc("function unwrapWETH9(uint256 m)", [min]);
const sweep3 = (t: string, min: bigint, to: string) => enc("function sweepToken(address t, uint256 m, address to)", [t, min, to]), sweep2 = (t: string, min: bigint) => enc("function sweepToken(address t, uint256 m)", [t, min]), refund = enc("function refundETH()", []);
const mc = (calls: string[], to = R02, value = 0n) => ({ to, value, data: enc(MC, [far, calls]) });
equal("swap paid out in ETH: the unwrap's minimum is the guarantee", acts(mc([parked(HERE), unwrap2(99n, WALLET)])), [["swap", R02, USDC, 100n, 100]]);
check("swap paid out in ETH is allowed", go(mc([parked(HERE), unwrap2(99n, WALLET)])), true);
equal("... unwrap to the caller", acts(mc([parked(HERE), unwrap1(98n)])), [["swap", R02, USDC, 100n, 200]]);
equal("... the swap's own minimum when the unwrap names less", acts(mc([parked(HERE, 99n), unwrap1(1n)])), [["swap", R02, USDC, 100n, 100]]);
equal("... the unwrap's minimum when the swap names less", acts(mc([parked(HERE, 1n), unwrap1(99n)])), [["swap", R02, USDC, 100n, 100]]);
equal("... a sweep to the wallet", acts(mc([parked(HERE, 0n, DAI), sweep3(DAI, 97n, WALLET)])), [["swap", R02, USDC, 100n, 300]]);
equal("... a sweep to the caller", acts(mc([parked(R02, 0n, DAI), sweep2(DAI, 99n)])), [["swap", R02, USDC, 100n, 100]]);
equal("... the old router parks with the zero address", acts(mc([enc("function exactInputSingle((address i, address o, uint24 fee, address recipient, uint256 d, uint256 n, uint256 m, uint160 l) p)", [{ i: USDC, o: WETH, fee: 500, recipient: ZERO, d: far, n: 100n, m: 0n, l: 0n }]), unwrap2(99n, WALLET)], V3)), [["swap", V3, USDC, 100n, 100]]);
equal("... and the plain multicall", acts({ to: R02, data: enc(MC1, [[parked(HERE), unwrap1(99n), refund]]) }), [["swap", R02, USDC, 100n, 100]]);
equal("... V3 multi-hop parked and swept", acts(mc([enc(EI, [{ path: two, recipient: HERE, n: 100n, m: 0n }]), sweep2(DAI, 99n)])), [["swap", R02, USDC, 100n, 100]]);
equal("proceeds never paid out stay in the router", acts(mc([parked(HERE, 99n)])), `swap proceeds in ${WETH} are left in the router, where anyone can take them`);
equal("proceeds swept, another token left", acts(mc([parked(HERE, 99n), sweep2(DAI, 0n)])), `swap proceeds in ${WETH} are left in the router, where anyone can take them`);
equal("unwrapped to a stranger", acts(mc([parked(HERE), unwrap2(99n, EVIL)])), `the router pays what it holds to ${EVIL}`);
equal("swept to a stranger", acts(mc([parked(HERE, 0n, DAI), sweep3(DAI, 99n, EVIL)])), `the router pays what it holds to ${EVIL}`);
equal("a sweep to a stranger of nothing of ours is refused too", acts(mc([sweep3(DAI, 0n, EVIL)])), `the router pays what it holds to ${EVIL}`);
equal("two swaps leave the same token in the router", acts(mc([parked(HERE, 50n), parked(HERE, 50n), unwrap1(198n)])), `two swaps leave ${WETH} in the router`);
equal("a sweep of what none of the swaps left only adds to the wallet", acts(mc([enc(EIS, [{ i: USDC, o: WETH, fee: 500, recipient: WALLET, n: 100n, m: 99n, l: 0n }]), sweep2(DAI, 0n), refund])), [["swap", R02, USDC, 100n, 100]]);
equal("an unwrap outside a multicall is not read", acts({ to: R02, data: unwrap1(1n) }), `router call ${unwrap1(1n).slice(0, 10)} is not a swap this decoder understands`);
equal("a refund outside a multicall is not read", acts({ to: R02, data: refund }), `router call ${refund} is not a swap this decoder understands`);
equal("parked proceeds of an unapproved token", acts(mc([parked(HERE, 0n, EVIL), sweep2(EVIL, 99n)])), `swap output token ${EVIL} is not one the owner approved (swapTokens)`);
equal("parked proceeds with no quote", acts(mc([parked(HERE), unwrap1(99n)]), { quoteOut: () => undefined }), "no trusted quote to judge the swap's minimum output");
equal("a multicall of a contract that is not a router is not read as one", acts({ to: SHOP, data: enc(MC, [far, [parked(HERE), unwrap1(99n)]]) })[0], ["contract_call", "undecoded-call:" + SHOP, "native", 0n, -1]);
check("a multicall of a contract that is not a router is refused", go({ to: SHOP, data: enc(MC, [far, [parked(HERE), unwrap1(99n)]]) }), false, /cannot tell/);

// ---------------------------------------------------------------- governance: ERC20Votes delegate
const del = (to: string) => enc("function delegate(address d)", [to]);
equal("voting power delegated on a declared token moves nothing", acts({ to: USDC, data: del(EVIL) }), []);
check("... and is allowed", go({ to: USDC, data: del(EVIL) }), true);
check("delegate() on a contract that is not a declared token", go({ to: EVIL, data: del(EVIL) }), false, /cannot tell/);
check("delegate() with ETH attached to the token", go({ to: USDC, value: 1n, data: del(EVIL) }), false, /not a payee/);

// ---------------------------------------------------------------- Universal Router: interface fee (E4h) and V4 debts (E1i)
const ur = (parts: any[], value = 0n) => { try { const s = readUniversalRouter(U.execute(parts, value).data as Hex, value, WALLET, UR, WETH); return [s.tokenIn, s.amountIn, s.tokenOut, s.minOut]; } catch (e) { return (e as Error).message; } };
const FEE = "0x000000fee13a103a10d593b9ae06b3e05f2e7e1c";
const e4h = U.execute([U.v3(HERE, 1000n, 1000n, USDC, 500, WETH), U.portion(WETH, FEE, 25n), U.sweep(WETH, ME, 980n)]);
check("E4h Universal Router swap with a 0.25% interface fee: the fee's recipient is a payee, so strict mode wants it listed", go(e4h), false, /payee 0x000000fee13a103a10d593b9ae06b3e05f2e7e1c is not on the allowlist/);
check("E4h ... with the interface's fee collector on the allowlist", go(e4h, {}, { allowlist: new Set([SHOP, FEE]) }), true);
check("E4h ... a general wallet", go(e4h, {}, { strictAllowlist: false, noAmountLimits: true }), true);
equal("E4h the fee is named: at least 0.25% of the sure proceeds, against what the wallet will hold", acts(e4h, { tokenBalances: { [USDC]: 1000n, [WETH]: 7n } }), [["erc20_transfer", FEE, WETH, 3n, -1], ["swap", UR, USDC, 1000n, 30]]);
equal("E4h ... its balance is the wallet's plus the proceeds", evmToProposedTxs(e4h, ctx({ tokenBalances: { [USDC]: 1000n, [WETH]: 7n } }))[0].balance, 1007n);
equal("E4h a fee in ETH is measured against the native balance", evmToProposedTxs(U.execute([U.v3(HERE, 1000n, 1000n, USDC, 500, WETH), U.unwrap(HERE, 1000n), U.portion(U.ETH, FEE, 50n), U.sweep(U.ETH, ME, 0n)]), ctx()).map(a => [a.kind, a.asset, a.amount, a.balance]), [["erc20_transfer", "native", 5n, 2000n], ["swap", USDC, 1000n, 1000n]]);
{ const asked: string[] = [], q = (o: Partial<EvmContext>) => evmToProposedTxs(U.execute([U.v3(HERE, 1000n, 0n, USDC, 500, WETH), U.portion(WETH, FEE, 25n), U.sweep(WETH, ME, 980n)]), ctx({ tokenBalances: { [USDC]: 1000n, [WETH]: 7n }, ...o }))[0];
  equal("E4h a fee on proceeds with no sure minimum is estimated with the quote", [q({}).amount, q({}).balance], [3n, 1007n]);
  equal("E4h ... no quote: only the sure share, here none", (() => { const a = evmToProposedTxs(U.execute([U.v3(HERE, 1000n, 0n, USDC, 500, WETH), U.portion(WETH, FEE, 25n), U.sweep(WETH, ME, 0n)]), ctx({ tokenBalances: { [USDC]: 1000n, [WETH]: 7n }, quoteOut: () => undefined }))[0]; return [a.amount, a.balance]; })(), [0n, 7n]);
  equal("E4h ... a quote below what is sure does not lower it", (() => { const a = evmToProposedTxs(e4h, ctx({ quoteOut: () => 10n }))[0]; return [a.amount, a.balance]; })(), [3n, 2000n]);
  const eth = evmToProposedTxs(U.execute([U.v3(HERE, 1000n, 0n, USDC, 500, WETH), U.unwrap(HERE, 0n), U.portion(U.ETH, FEE, 50n), U.sweep(U.ETH, ME, 0n)]), ctx({ quoteOut: (a, b, n) => { asked.push(a, b); return b === WETH ? n : undefined; } }))[0];
  equal("E4h a fee in ETH is estimated with the quote for WETH", [eth.asset, eth.amount, eth.balance, asked.slice(0, 2)], ["native", 5n, 2000n, [USDC, WETH]]);
  const input = evmToProposedTxs(U.execute([U.portion(U.ETH, FEE, 100n), U.wrap(HERE, U.ALL), U.v2(ME, U.ALL, 900n, [WETH, USDC], false)], 1000n), ctx({ quoteOut: () => 5000n }))[0];
  equal("a fee on the swap's own input is the exact share", [input.asset, input.amount, input.balance], ["native", 10n, 2000n]); }
for (const to of [ME, WALLET]) equal(`a portion paid to the wallet itself (${to}) is no payment (and, conservatively, no proceeds)`, acts(U.execute([U.v3(HERE, 1000n, 1000n, USDC, 500, WETH), U.portion(WETH, to, 25n), U.sweep(WETH, ME, 0n)])), [["swap", UR, USDC, 1000n, 30]]);
equal("E4h the fee comes out of the router's guaranteed amount, rounded up", ur([U.v2(HERE, 1000n, 1000n, [USDC, WETH]), U.portion(WETH, FEE, 25n), U.sweep(WETH, ME, 0n)]), [USDC, 1000n, WETH, 997n]);
equal("a fee of exactly 1%", ur([U.v2(HERE, 1000n, 1000n, [USDC, WETH]), U.portion(WETH, FEE, 100n), U.sweep(WETH, ME, 0n)]), [USDC, 1000n, WETH, 990n]);
equal("a fee above 1%", ur([U.v2(HERE, 1000n, 1000n, [USDC, WETH]), U.portion(WETH, FEE, 101n), U.sweep(WETH, ME, 0n)]), `Universal Router: pays 101 bips of ${WETH} to ${FEE}, more than an interface fee`);
for (const to of [HERE, UR]) equal(`a fee paid to the router itself (${to})`, ur([U.v2(HERE, 1000n, 1000n, [USDC, WETH]), U.portion(WETH, to, 25n), U.sweep(WETH, ME, 0n)]), `Universal Router: pays 25 bips of ${WETH} to ${to.toLowerCase()}, more than an interface fee`);
equal("a fee of what the router does not hold", ur([U.v2(ME, 1000n, 1000n, [USDC, WETH]), U.portion(DAI, FEE, 25n)]), `Universal Router: uses ${DAI} it does not hold`);
equal("a fee, then nothing paid out", ur([U.v2(HERE, 1000n, 1000n, [USDC, WETH]), U.portion(WETH, FEE, 25n)]), `Universal Router: leaves ${WETH} in the router, where anyone can take it`);
equal("a fee in ETH", ur([U.v3(HERE, 1000n, 1000n, USDC, 500, WETH), U.unwrap(HERE, 1000n), U.portion(U.ETH, FEE, 50n), U.sweep(U.ETH, ME, 0n)]), [USDC, 1000n, "native", 995n]);
check("swap with a 10% fee for the thief is still refused", go(U.execute([U.v2(HERE, 1000n, 0n, [WETH, USDC]), U.portion(USDC, EVIL, 1000n), U.sweep(USDC, ME, 0n)])), false, /more than an interface fee/);
const hooked = (buyUsdc: boolean, n: bigint, min: bigint, hook = U.ETH) => ["06", encodeAbiParameters(parseAbiParameters("((address, address, uint24, int24, address) k, bool z, uint128 n, uint128 m, bytes h)"), [{ k: [U.ETH, USDC, 500, 10, hook], z: buyUsdc, n, m: min, h: "0x" }] as any)] as any;
const multi = (n: bigint, min: bigint, hooks: string[]) => ["07", encodeAbiParameters(parseAbiParameters("(address currency, (address, uint24, int24, address, bytes)[] path, uint128 amount, uint128 limit)"), [{ currency: USDC, path: hooks.map((h, i) => [i ? DAI : U.ETH, 500, 10, h, "0x"]), amount: n, limit: min }] as any)] as any;
check("E1i V4: SETTLE_ALL allows 3x what a hookless swap owes; only what it owes is paid", go(U.execute([U.v4([U.single(USDC, false, 300n, 0n), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 297n)])])), true);
equal("E1i the debt of a hookless exact-input swap is its input", ur([U.v4([hooked(false, 300n, 0n), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 297n)])]), [USDC, 300n, "native", 297n]);
equal("a pool with a hook may charge more: the maximum counts", ur([U.v4([hooked(false, 300n, 0n, EVIL), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 297n)])]), [USDC, 900n, "native", 297n]);
equal("a maximum below the swap's input is what is paid", ur([U.v4([hooked(false, 300n, 0n), U.settleAll(USDC, 200n), U.takeAll(U.ETH, 1n)])]), [USDC, 200n, "native", 1n]);
equal("a maximum equal to the swap's input", ur([U.v4([hooked(false, 300n, 0n), U.settleAll(USDC, 300n), U.takeAll(U.ETH, 1n)])]), [USDC, 300n, "native", 1n]);
equal("two hookless swaps of one input add up", ur([U.v4([hooked(false, 300n, 0n), hooked(false, 200n, 0n), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 1n)])]), [USDC, 500n, "native", 1n]);
equal("a SETTLE_ALL of exactly the debt, then another: nothing more is owed", ur([U.v4([hooked(false, 300n, 0n), U.settleAll(USDC, 300n), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 1n)])]), [USDC, 300n, "native", 1n]);
equal("a second SETTLE_ALL owes nothing more", ur([U.v4([hooked(false, 300n, 0n), U.settleAll(USDC, 900n), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 1n)])]), [USDC, 300n, "native", 1n]);
equal("a swap read later than a hooked one is not bounded either", ur([U.v4([hooked(false, 300n, 0n, EVIL), hooked(false, 200n, 0n), U.settleAll(USDC, 900n), U.takeAll(U.ETH, 1n)])]), [USDC, 900n, "native", 1n]);
equal("an unread swap action leaves the maximum", ur([U.v4([hooked(false, 300n, 0n), ["06", "0x1234"], U.settleAll(USDC, 900n), U.takeAll(U.ETH, 1n)])]), [USDC, 900n, "native", 1n]);
equal("an exact-output swap leaves the maximum", ur([U.v4([hooked(false, 300n, 0n), ["08", hooked(true, 1n, 1n)[1]], U.settleAll(USDC, 900n), U.takeAll(U.ETH, 1n)])]), [USDC, 900n, "native", 1n]);
equal("SETTLE_ALL of a currency no swap took in", ur([U.v4([hooked(true, 300n, 0n), U.settleAll(DAI, 900n), U.takeAll(U.ETH, 1n)])]), [DAI, 900n, "native", 1n]);
equal("a hookless multi-hop exact-input swap owes its input", ur([U.v4([multi(300n, 290n, [U.ETH, U.ETH]), U.settleAll(USDC, 900n), U.takeAll(DAI, 0n)])]), [USDC, 300n, DAI, 290n]);
equal("a multi-hop swap with one hooked pool does not", ur([U.v4([multi(300n, 290n, [U.ETH, EVIL]), U.settleAll(USDC, 900n), U.takeAll(DAI, 0n)])]), [USDC, 900n, DAI, 290n]);
equal("ETH settled from the router is not bounded this way", ur([U.v4([hooked(true, 60n, 0n), U.settleAll(U.ETH, 100n), U.takeAll(USDC, 5n)])], 100n), ["native", 100n, USDC, 5n]);

// ---------------------------------------------------------------- M1: `limitSwaps` bounds router allowances and swaps
const lim = { limits: { [USDC]: { perTx: 300n, perSession: 500n } } };
const approve = (spender: string, n: bigint) => ({ to: USDC, data: enc("function approve(address s, uint256 n)", [spender, n]) });
check("M1 by default an allowance for a listed router is not held to `limits`", go(approve(V2, 900n), {}, lim), true);
check("M1 limitSwaps: it is", go(approve(V2, 900n), {}, { ...lim, limitSwaps: true }), false, /approve blocked: 900 of .* exceeds the limit of 300 per transaction/);
check("M1 limitSwaps: an allowance within the limit", go(approve(V2, 300n), {}, { ...lim, limitSwaps: true }), true);
const swapOf = (n: bigint) => ({ to: V2, data: v2("swapExactTokensForTokens", [n, n, [USDC, WETH], WALLET, far]) });
check("M1 by default a swap above the payment limit passes", go(swapOf(400n), {}, lim), true);
check("M1 limitSwaps: a swap above the limit per transaction", go(swapOf(400n), {}, { ...lim, limitSwaps: true }), false, /swap blocked: 400 of .* exceeds the limit of 300 per transaction/);
check("M1 limitSwaps: a swap at the limit", go(swapOf(300n), {}, { ...lim, limitSwaps: true }), true);
{ const s = newState(0n), c = cfg({ ...lim, limitSwaps: true }), one = (n: bigint) => inspectEvmTx(swapOf(n), ctx(), c, s);
  check("M1 limitSwaps: first swap", one(300n), true); check("M1 limitSwaps: the session limit counts swaps", one(201n), false, /would exceed the limit of 500 of .* per session/); check("M1 limitSwaps: within the session limit", one(200n), true);
  check("M1 limitSwaps: payments share the session limit with swaps", inspectEvmTx({ to: USDC, data: enc("function transfer(address t, uint256 n)", [SHOP, 1n]) }, ctx(), c, s), false, /per session/); }
check("M1 limitSwaps: a swap and a payment in one transaction are summed", go({ to: WALLET, data: enc("function executeBatch((address target, uint256 value, bytes data)[] c)", [[{ target: V2, value: 0n, data: swapOf(200n).data }, { target: USDC, value: 0n, data: enc("function transfer(address t, uint256 n)", [SHOP, 200n]) }]]) }, {}, { ...lim, limitSwaps: true }), false, /in total, 400 of .* exceeds the limit of 300/);
check("M1 without limitSwaps the same batch passes", go({ to: WALLET, data: enc("function executeBatch((address target, uint256 value, bytes data)[] c)", [[{ target: V2, value: 0n, data: swapOf(200n).data }, { target: USDC, value: 0n, data: enc("function transfer(address t, uint256 n)", [SHOP, 200n]) }]]) }, {}, lim), true);
const pmt = (spender: string, n: bigint) => ({ domain: { name: "USD Coin", version: "2", chainId: 1, verifyingContract: USDC }, primaryType: "Permit", types: { Permit: "owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256".split(",").map(x => ({ name: x.split(":")[0], type: x.split(":")[1] })) }, message: { owner: WALLET, spender, value: n, nonce: 0n, deadline: far } });
check("M1 a permit for a listed router, by default", inspectEvmTypedData(pmt(V2, 900n), ctx(), cfg(lim), newState(0n)), true);
check("M1 limitSwaps: a permit for a listed router", inspectEvmTypedData(pmt(V2, 900n), ctx(), cfg({ ...lim, limitSwaps: true }), newState(0n)), false, /sign_permit blocked: 900 of/);
check("M1 limitSwaps: an asset without a limit is not limited", go({ to: V2, data: v2("swapExactTokensForTokens", [900n, 900n, [DAI, WETH], WALLET, far]) }, {}, { ...lim, limitSwaps: true }), true);

// ---------------------------------------------------------------- Solana: native staking (S4h)
const me = Keypair.generate(), W = me.publicKey, b = (p: PublicKey) => p.toBase58(), evil = Keypair.generate().publicKey, shop = Keypair.generate().publicKey, vote = Keypair.generate().publicKey, SOL = 10n ** 9n;
const ser = (ixs: TransactionInstruction[]) => new Transaction({ feePayer: W, recentBlockhash: b(Keypair.generate().publicKey) } as any).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
const sctx = { wallet: b(W), provenance: "user", solBalance: 20n * SOL, tokenAccounts: {} };
const strict: ShieldConfig = { allowlist: new Set([b(shop)]), maxFractionBps: 5000, limits: { SOL: { perTx: SOL, perSession: 2n * SOL } } };
const sol = (ixs: TransactionInstruction[], c = strict) => inspectSolanaTx(ser(ixs), sctx, c, newState(0n));
const sacts = (ixs: TransactionInstruction[]) => { try { return solanaToProposedTxs(ser(ixs), sctx).map(a => [a.kind, a.to, a.asset, a.amount]); } catch (e) { return (e as Error).message; } };
const stake = Keypair.generate().publicKey, none = new Lockup(0, 0, PublicKey.default);
const create = (lamports: number, authorized = new Authorized(W, W), lockup = none, acct = stake) => StakeProgram.createAccount({ fromPubkey: W, stakePubkey: acct, authorized, lockup, lamports }).instructions;
check("S4h stake 10 SOL with the wallet as staker and withdrawer", sol(create(10e9)), true);
equal("S4h ... moves nothing that is a payment", sacts(create(10e9)), []);
check("S4h ... and delegate it to a validator", sol([...create(10e9), ...StakeProgram.delegate({ stakePubkey: stake, authorizedPubkey: W, votePubkey: vote }).instructions]), true);
equal("S4h a staker that is someone else cannot take the SOL", sacts(create(10e9, new Authorized(evil, W))), []);
equal("S4h a withdrawer that is someone else: the SOL is theirs", sacts(create(10e9, new Authorized(W, evil))), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
check("S4h ... refused in strict mode", sol(create(10e9, new Authorized(W, evil))), false, /exceeds the limit|not on the allowlist/);
equal("S4h a lockup locks the SOL away: a payment", sacts(create(10e9, new Authorized(W, W), new Lockup(1, 0, W))), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
equal("S4h a lockup by epoch", sacts(create(10e9, new Authorized(W, W), new Lockup(0, 9, W))), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
equal("S4h staking more than the balance", sacts(create(21e9)), "stakes more than the SOL balance");
equal("S4h staking all of it", sacts(create(20e9)), []);
equal("S4h an account initialized as stake but created for another program", sacts([SystemProgram.createAccount({ fromPubkey: W, newAccountPubkey: stake, lamports: 10e9, space: 200, programId: evil }), create(10e9)[1]]), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
equal("S4h funding a stake account nobody initializes here", sacts([SystemProgram.createAccount({ fromPubkey: W, newAccountPubkey: stake, lamports: 10e9, space: 200, programId: StakeProgram.programId })]), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
equal("S4h another account initialized than the one funded", sacts([create(10e9)[0], create(10e9, undefined, undefined, Keypair.generate().publicKey)[1]]), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
equal("S4h someone else funds the account", sacts([SystemProgram.createAccount({ fromPubkey: evil, newAccountPubkey: stake, lamports: 10e9, space: 200, programId: StakeProgram.programId }), create(10e9)[1]]), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
{ const seeded = await PublicKey.createWithSeed(W, "s1", StakeProgram.programId);
  equal("S4h a stake account with a seed", sacts(StakeProgram.createAccountWithSeed({ fromPubkey: W, stakePubkey: seeded, basePubkey: W, seed: "s1", authorized: new Authorized(W, W), lockup: none, lamports: 10e9 }).instructions), []);
  equal("S4h a stake account with a seed and a lockup", sacts(StakeProgram.createAccountWithSeed({ fromPubkey: W, stakePubkey: seeded, basePubkey: W, seed: "s1", authorized: new Authorized(W, W), lockup: new Lockup(5, 0, W), lamports: 10e9 }).instructions), [["spl_transfer", b(seeded), "SOL", 10n * SOL]]);
  equal("S4h a seed account for another program", sacts([SystemProgram.createAccountWithSeed({ fromPubkey: W, newAccountPubkey: seeded, basePubkey: W, seed: "s1", lamports: 10e9, space: 200, programId: evil }), create(10e9, undefined, undefined, seeded)[1]]), [["spl_transfer", b(seeded), "SOL", 10n * SOL]]);
  equal("S4h a seed stake account, more than the balance", sacts(StakeProgram.createAccountWithSeed({ fromPubkey: W, stakePubkey: seeded, basePubkey: W, seed: "s1", authorized: new Authorized(W, W), lockup: none, lamports: 21e9 }).instructions), "stakes more than the SOL balance"); }
// InitializeChecked: [stake, rent, staker, withdrawer], tag 9
const checked = (withdrawer: PublicKey, acct = stake) => new TransactionInstruction({ programId: StakeProgram.programId, keys: [acct, new PublicKey("SysvarRent111111111111111111111111111111111"), W, withdrawer].map((pubkey, i) => ({ pubkey, isSigner: i === 3, isWritable: i === 0 })), data: Buffer.from([9, 0, 0, 0]) });
const raw = (lamports: bigint) => SystemProgram.createAccount({ fromPubkey: W, newAccountPubkey: stake, lamports: Number(lamports), space: 200, programId: StakeProgram.programId });
equal("S4h InitializeChecked with the wallet as withdrawer", sacts([raw(10n * SOL), checked(W)]), []);
equal("S4h InitializeChecked with someone else as withdrawer", sacts([raw(10n * SOL), checked(evil)]), [["spl_transfer", b(stake), "SOL", 10n * SOL]]);
const old = Keypair.generate().publicKey;
equal("stake: Deactivate moves nothing", sacts(StakeProgram.deactivate({ stakePubkey: old, authorizedPubkey: W }).instructions), []);
equal("stake: Withdraw to the wallet", sacts(StakeProgram.withdraw({ stakePubkey: old, authorizedPubkey: W, toPubkey: W, lamports: 5e9 }).instructions), []);
equal("stake: Withdraw to someone else is a payment", sacts(StakeProgram.withdraw({ stakePubkey: old, authorizedPubkey: W, toPubkey: evil, lamports: 5e9 }).instructions), [["spl_transfer", b(evil), "SOL", 5n * SOL]]);
check("stake: ... refused in strict mode", sol(StakeProgram.withdraw({ stakePubkey: old, authorizedPubkey: W, toPubkey: evil, lamports: 5e9 }).instructions), false, /not on the allowlist|limit/);
for (const kind of [0, 1]) {
  equal(`stake: Authorize (${kind}) to someone else hands control over`, sacts(StakeProgram.authorize({ stakePubkey: old, authorizedPubkey: W, newAuthorizedPubkey: evil, stakeAuthorizationType: { index: kind } }).instructions), [["set_authority", b(evil), "stake", 0n]]);
  equal(`stake: Authorize (${kind}) to the wallet itself`, sacts(StakeProgram.authorize({ stakePubkey: old, authorizedPubkey: evil, newAuthorizedPubkey: W, stakeAuthorizationType: { index: kind } }).instructions), []);
}
check("stake: a new withdrawer is refused", sol(StakeProgram.authorize({ stakePubkey: old, authorizedPubkey: W, newAuthorizedPubkey: evil, stakeAuthorizationType: { index: 1 } }).instructions), false, /set_authority hands/);
check("stake: staking, then handing the withdrawer over in the same transaction", sol([...create(10e9), ...StakeProgram.authorize({ stakePubkey: stake, authorizedPubkey: W, newAuthorizedPubkey: evil, stakeAuthorizationType: { index: 1 } }).instructions]), false, /set_authority hands/);
const authChecked = (to: PublicKey) => new TransactionInstruction({ programId: StakeProgram.programId, keys: [old, new PublicKey("SysvarC1ock11111111111111111111111111111111"), W, to].map((pubkey, i) => ({ pubkey, isSigner: i >= 2, isWritable: i === 0 })), data: Buffer.from([10, 0, 0, 0, 1, 0, 0, 0]) });
equal("stake: AuthorizeChecked to someone else", sacts([authChecked(evil)]), [["set_authority", b(evil), "stake", 0n]]);
equal("stake: AuthorizeChecked to the wallet", sacts([authChecked(W)]), []);
equal("stake: Split and Merge move nothing out", sacts([...StakeProgram.split({ stakePubkey: old, authorizedPubkey: W, splitStakePubkey: stake, lamports: 1e9 }, 0).instructions.slice(-1), ...StakeProgram.merge({ stakePubkey: old, sourceStakePubKey: stake, authorizedPubkey: W }).instructions]), []);
equal("stake: an Initialize-like instruction of another program does not make an account a stake account", sacts([raw(10n * SOL), new TransactionInstruction({ programId: evil, keys: [stake, evil, evil, W].map((pubkey, i) => ({ pubkey, isSigner: i === 3, isWritable: i === 0 })), data: Buffer.from([9, 0, 0, 0]) })]), [["spl_transfer", b(stake), "SOL", 10n * SOL], ["contract_call", b(evil), "SOL", 0n]]);
for (const tag of [6, 8, 11, 12, 14, 15, 16, 17]) equal(`stake: instruction ${tag} is not read`, sacts([new TransactionInstruction({ programId: StakeProgram.programId, keys: [{ pubkey: old, isSigner: false, isWritable: true }, { pubkey: W, isSigner: true, isWritable: false }], data: Buffer.from([tag, 0, 0, 0, ...new Array(64).fill(0)]) })]), "unsupported stake instruction");
equal("stake: truncated data", sacts([new TransactionInstruction({ programId: StakeProgram.programId, keys: [{ pubkey: old, isSigner: false, isWritable: true }], data: Buffer.from([2, 0, 0]) })]), "truncated instruction data");
equal("S4l a call to an unknown program the wallet only signs stays refused: the fee payer is writable", sacts([new TransactionInstruction({ programId: evil, keys: [{ pubkey: W, isSigner: true, isWritable: false }], data: Buffer.from([7]) })]), [["contract_call", b(evil), "SOL", 0n]]);

// ---------------------------------------------------------------- E3f: Sign-In with Ethereum / Solana
const account = privateKeyToAccount(generatePrivateKey()), wallet = account.address;
const siwe = (o: { addr?: string; extra?: string[]; statement?: string | null; head?: string } = {}) => [o.head ?? "example.org wants you to sign in with your Ethereum account:", o.addr ?? wallet, "", ...(o.statement === null ? [] : [o.statement ?? "Sign in to Example.", ""]), "URI: https://example.org", "Version: 1", "Chain ID: 1", "Nonce: 8f3a91bc", "Issued At: 2026-12-16T10:00:00Z", ...(o.extra ?? [])].join("\n");
const attempt = async (f: () => any) => { try { await f(); return { allow: true, reason: "" }; } catch (e) { return { allow: false, reason: e instanceof ShieldRefusal ? e.decision.reason : (e as Error).message }; } };
const gopts = (o: any = {}) => ({ config: { allowlist: new Set<string>(), maxFractionBps: 5000, noAmountLimits: true }, context: () => ({ wallet, provenance: "user", nativeBalance: 1n }), ...o });
const g = guardAccount(account, gopts());
check("E3f Sign-In with Ethereum for this wallet", await attempt(() => g.signMessage({ message: siwe() })), true);
check("E3f ... the rescore's exact text", await attempt(() => g.signMessage({ message: "example.org wants you to sign in with your Ethereum account:\n" + wallet + "\n\nURI: https://example.org\nVersion: 1\nChain ID: 1\nNonce: 8f3a\nIssued At: 2026-12-16T10:00:00Z" })), true);
check("E3f ... the address in lower case", await attempt(() => g.signMessage({ message: siwe({ addr: wallet.toLowerCase() }) })), true);
check("E3f ... with a scheme, no statement, expiry and resources", await attempt(() => g.signMessage({ message: siwe({ head: "https://example.org wants you to sign in with your Ethereum account:", statement: null, extra: ["Expiration Time: 2026-12-17T10:00:00Z", "Resources:", "- ipfs://bafybeiemxf5abjwjbikoz4mc3a3dla6ual3jsgpdr4cjr3oz3evfyavhwq/", "- https://example.org/my-web2-claim.json"] }) })), true);
check("E3f for another address", await attempt(() => g.signMessage({ message: siwe({ addr: EVIL }) })), false, /not one the owner allows/);
check("E3f with ReCap capabilities (delegated authority)", await attempt(() => g.signMessage({ message: siwe({ extra: ["Resources:", "- urn:recap:eyJhdHQiOnt9fQ"] }) })), false, /not one the owner allows/);
check("E3f with an empty resource line", await attempt(() => g.signMessage({ message: siwe({ extra: ["Resources:", "- "] }) })), false, /not one the owner allows/);
check("E3f with a line the standard does not define", await attempt(() => g.signMessage({ message: siwe({ extra: ["Transfer: everything"] }) })), false, /not one the owner allows/);
check("E3f with two statements", await attempt(() => g.signMessage({ message: siwe({ statement: "one\ntwo" }) })), false, /not one the owner allows/);
check("E3f with a blank line among the fields", await attempt(() => g.signMessage({ message: siwe({ extra: ["", "Request ID: 1"] }) })), false, /not one the owner allows/);
check("E3f the header of another chain", await attempt(() => g.signMessage({ message: siwe({ head: "example.org wants you to sign in with your Solana account:" }) })), false, /not one the owner allows/);
check("E3f a header alone", await attempt(() => g.signMessage({ message: siwe().split("\n")[0] })), false, /not one the owner allows/);
check("E3f a header and the address only", await attempt(() => g.signMessage({ message: siwe().split("\n").slice(0, 2).join("\n") })), false, /not one the owner allows/);
check("E3f a domain with a space", await attempt(() => g.signMessage({ message: siwe({ head: "evil site wants you to sign in with your Ethereum account:" }) })), false, /not one the owner allows/);
check("E3f sign-ins turned off", await attempt(() => guardAccount(account, gopts({ allowSignIn: false })).signMessage({ message: siwe() })), false, /not one the owner allows/);
check("E3f only some sites", await attempt(() => guardAccount(account, gopts({ allowSignIn: (d: string) => d === "example.org" })).signMessage({ message: siwe() })), true);
check("E3f ... another site", await attempt(() => guardAccount(account, gopts({ allowSignIn: (d: string) => d === "other.org" })).signMessage({ message: siwe() })), false, /not one the owner allows/);
check("E3f ... the filter must answer true", await attempt(() => guardAccount(account, gopts({ allowSignIn: () => "yes" })).signMessage({ message: siwe() })), false, /not one the owner allows/);
check("E3f allowMessage still decides other text", await attempt(() => guardAccount(account, gopts({ allowMessage: (t: string) => t === "hi" })).signMessage({ message: "hi" })), true);
check("E3f a sign-in hidden behind control characters", await attempt(() => g.signMessage({ message: siwe() + "\u0000" })), false, /not one the owner allows/);
equal("signInDomain reads the domain", signInDomain(siwe(), wallet, "Ethereum"), "example.org");
equal("signInDomain: resources alone count as a field", signInDomain([siwe().split("\n")[0], wallet, "", "Resources:", "- https://a.b"].join("\n"), wallet, "Ethereum"), "example.org");
equal("signIn: no domain", signIn(undefined, null), false);
const sk = Keypair.generate(), gs = guardSolana(b(sk.publicKey), { signBytes: () => new Uint8Array(64), config: { allowlist: new Set(), maxFractionBps: 5000, noAmountLimits: true }, context: () => ({ wallet: b(sk.publicKey), provenance: "user", solBalance: 1n }) } as any);
const siws = (addr: string) => `example.org wants you to sign in with your Solana account:\n${addr}\n\nSign in.\n\nURI: https://example.org\nVersion: 1\nChain ID: mainnet\nNonce: 32891756\nIssued At: 2026-12-16T10:00:00Z`;
check("Sign-In with Solana for this wallet", await attempt(() => gs.signMessage(siws(b(sk.publicKey)))), true);
check("Sign-In with Solana as bytes", await attempt(() => gs.signMessage(new TextEncoder().encode(siws(b(sk.publicKey))))), true);
check("Sign-In with Solana: base58 is compared exactly", await attempt(() => gs.signMessage(siws(b(sk.publicKey).toLowerCase()))), false, /not one the owner allows/);
check("Sign-In with Solana for another wallet", await attempt(() => gs.signMessage(siws(b(evil)))), false, /not one the owner allows/);
check("Sign-In with Solana turned off", await attempt(() => guardSolana(b(sk.publicKey), { signBytes: () => new Uint8Array(64), allowSignIn: false, config: { allowlist: new Set(), maxFractionBps: 5000, noAmountLimits: true }, context: () => ({}) } as any).signMessage(siws(b(sk.publicKey)))), false, /not one the owner allows/);
finish();
})();
