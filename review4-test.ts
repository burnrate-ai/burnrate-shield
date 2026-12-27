// Findings of the audit of 2026-12-27 (EVM and Solana adapters), each as the request that was wrongly allowed or refused.
// Run: npx tsx review4-test.ts
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiParameters } from "viem";
import { newState } from "./shield.js";
import { evmToProposedTxs, inspectEvmTx, type EvmContext } from "./evm-adapter.js";
import { Keypair, Transaction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { inspectSolanaTx } from "./solana-adapter.js";
import { check, equal, finish } from "./test-util.js";

const W = "0x1111111111111111111111111111111111111111", SHOP = "0x2222222222222222222222222222222222222222";
const R02 = "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45", WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const ctx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: W, provenance: "owner", chainId: 1, nativeBalance: 10n ** 19n, tokenBalances: { [USDC]: 10_000n * 10n ** 6n, [WETH]: 0n },
  routers: [R02], wrappedNative: WETH, swapTokens: [WETH, USDC], quoteOut: (i: string, o: string, n: bigint) => i === USDC && o === WETH ? n * 5n * 10n ** 8n : undefined, ...o } as EvmContext);
const cfg = () => ({ allowlist: new Set([SHOP]), spenders: new Set([R02]), maxFractionBps: 1000, maxSlippageBps: 300 });
const abi = parseAbi(["function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)",
  "function refundETH()", "function unwrapWETH9(uint256 amountMinimum, address recipient)", "function multicall(uint256 deadline, bytes[] data)", "function execute(bytes32 mode, bytes data)", "function transfer(address to, uint256 amount)"]);
const batch2 = (calls: any[]) => ({ to: W, value: 0n, chainId: 1, data: encodeFunctionData({ abi: parseAbi(["function executeBatch((address target, uint256 value, bytes data)[] c)"]), functionName: "executeBatch", args: [calls.map(c => ({ target: c.to, value: c.data ? 0n : 10n ** 16n, data: c.data ?? "0x" }))] }) });
const amountIn = 4_000n * 10n ** 6n, min = amountIn * 5n * 10n ** 8n;
const swap = encodeFunctionData({ abi, functionName: "exactInputSingle", args: [{ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient: "0x0000000000000000000000000000000000000002", amountIn, amountOutMinimum: min, sqrtPriceLimitX96: 0n }] });
const multi = (...calls: `0x${string}`[]) => ({ to: R02, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "multicall", args: [2n ** 40n, calls] }) });

// F1: refundETH() returns the router's ETH only; WETH proceeds parked in the router stay there for anyone to sweep
check("audit F1: swap to the router, then refundETH(), leaves the WETH in the router", inspectEvmTx(multi(swap, encodeFunctionData({ abi, functionName: "refundETH" })), ctx(), cfg(), newState(0n)), false, /left in the router/);
check("audit F1: swap to the router, then unwrapWETH9 to the wallet, is still allowed", inspectEvmTx(multi(swap, encodeFunctionData({ abi, functionName: "unwrapWETH9", args: [min, W] })), ctx(), cfg(), newState(0n)), true);
check("audit F1: unwrapWETH9 then refundETH is allowed", inspectEvmTx(multi(swap, encodeFunctionData({ abi, functionName: "unwrapWETH9", args: [min, W] }), encodeFunctionData({ abi, functionName: "refundETH" })), ctx(), cfg(), newState(0n)), true);

// F2: an ERC-7579 account calls address(0) itself and burns the value; ERC-7821 reads address(0) as the account
const batch = (calls: { to: `0x${string}`; value: bigint; data: `0x${string}` }[]) => ({ to: W, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "execute", args: ["0x0100000000000000000000000000000000000000000000000000000000000000", encodeAbiParameters(parseAbiParameters("(address to, uint256 value, bytes data)[]"), [calls])] }) });
check("audit F2: value to address(0) in an execute batch is refused", inspectEvmTx(batch([{ to: "0x0000000000000000000000000000000000000000", value: 9n * 10n ** 18n, data: "0x" }]), ctx(), cfg(), newState(0n)), false, /address\(0\)/);
equal("audit F2: a batch payment to the shop is still read", evmToProposedTxs(batch([{ to: SHOP, value: 10n ** 16n, data: "0x" }]), ctx()).map(a => [a.kind, a.to, a.amount]), [["eth_transfer", SHOP, 10n ** 16n]]);

// a token transfer to the wallet itself moves nothing (was refused as a payment to an unlisted payee)
check("audit: an ERC-20 transfer to the wallet itself is allowed", inspectEvmTx({ to: USDC, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: [W, 10n ** 6n] }) }, ctx(), cfg(), newState(0n)), true);
check("audit: an ERC-20 transfer to someone else is still refused", inspectEvmTx({ to: USDC, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: ["0x6666666666666666666666666666666666666666", 10n ** 6n] }) }, ctx(), cfg(), newState(0n)), false);

// 0.5.0 invoices: the right payee, the wrong amount. The owner states what it agreed to pay; nothing beyond it reaches the payee.
{
  const OTHER = "0x3333333333333333333333333333333333333333", DAI = "0x6b175474e89094c44da98b954eedeac495271d0f";
  const ic = (extra = {}) => ({ ...cfg(), allowlist: new Set([SHOP, OTHER]), limits: { [USDC]: { perTx: 1000n * 10n ** 6n, perSession: 1n << 200n } }, invoices: [{ payee: SHOP, asset: USDC, amount: 200n * 10n ** 6n }], ...extra });
  const usdc = (to: string, n: bigint) => ({ to: USDC, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: [to as `0x${string}`, n * 10n ** 6n] }) });
  const bctx = ctx({ tokenBalances: { [USDC]: 10_000n * 10n ** 6n, [WETH]: 0n, [DAI]: 10n ** 22n } });
  const session = (...txs: any[]) => { const st = newState(0n); return txs.map(t => inspectEvmTx(t, bctx, ic(), st).allow); };
  equal("invoices: the invoice paid", session(usdc(SHOP, 200n)), [true]);
  equal("invoices: an inflated invoice, still under the limit", session(usdc(SHOP, 800n)), [false]);
  equal("invoices: a second payment 'for the remainder'", session(usdc(SHOP, 200n), usdc(SHOP, 60n)), [true, false]);
  equal("invoices: paid in two parts", session(usdc(SHOP, 120n), usdc(SHOP, 80n)), [true, true]);
  equal("invoices: parts that add up to more", session(usdc(SHOP, 120n), usdc(SHOP, 81n)), [true, false]);
  check("invoices: in an asset nobody invoiced", inspectEvmTx({ to: DAI, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: [SHOP, 10n ** 18n] }) }, bctx, ic(), newState(0n)), false, /none of them/);
  equal("invoices: a payee without an invoice is judged as before", session(usdc(OTHER, 800n)), [true]);
  check("invoices: two invoices of the same payee add up", inspectEvmTx(usdc(SHOP, 300n), bctx, ic({ invoices: [{ payee: SHOP, asset: USDC, amount: 200n * 10n ** 6n }, { payee: SHOP.toUpperCase().replace("0X", "0x"), asset: USDC, amount: 100n * 10n ** 6n }] }), newState(0n)), true);
  check("invoices: an invoice of 0 is a config error", inspectEvmTx(usdc(SHOP, 1n), bctx, ic({ invoices: [{ payee: SHOP, asset: USDC, amount: 0n }] }), newState(0n)), false, /invalid shield config/);
  const st = newState(0n);
  check("invoices: a refused transaction pays nothing off", inspectEvmTx(batch2([usdc(SHOP, 150n), { to: "0x6666666666666666666666666666666666666666" }]), bctx, ic(), st), false);
  equal("invoices: ...so the whole invoice is still open", inspectEvmTx(usdc(SHOP, 200n), bctx, ic(), st).allow, true);
}
// Solana: a token account the wallet knew, closed and initialized again in the same transaction for the thief. What is then
// sent "between the wallet's own accounts" goes to the thief. The owner the initialize instruction sets is now followed.
{
  const k = (n: number) => Keypair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => (n * 31 + i) % 256)).publicKey;
  const w = k(1), evil = k(2), shop = k(3), mint = k(4), main = k(5), spare = k(6), b = (p: any) => p.toBase58();
  const ctxS = { wallet: b(w), provenance: "user", solBalance: 10n ** 10n, tokenAccounts: { [b(main)]: { owner: b(w), mint: b(mint), amount: 5000n }, [b(spare)]: { owner: b(w), mint: b(mint), amount: 0n, lamports: 2_039_280n } } };
  const cfgS = { allowlist: new Set([b(shop)]), maxFractionBps: 5000 };
  const ser = (...ix: any[]) => new Transaction({ feePayer: w, recentBlockhash: b(shop) } as any).add(...ix).serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  const send = spl.createTransferInstruction(main, spare, w, 4000n);
  check("audit: a known token account closed, initialized again for the thief, then filled, is refused",
    inspectSolanaTx(ser(spl.createCloseAccountInstruction(spare, w, w), spl.createInitializeAccount3Instruction(spare, mint, evil), send), ctxS, cfgS, newState(0n)), false, /not on the allowlist|allowlist/);
  check("audit: the same with InitializeAccount2 is refused", inspectSolanaTx(ser(spl.createCloseAccountInstruction(spare, w, w), spl.createInitializeAccount2Instruction(spare, mint, evil), send), ctxS, cfgS, newState(0n)), false);
  check("audit: the same with InitializeAccount (owner in the accounts) is refused", inspectSolanaTx(ser(spl.createCloseAccountInstruction(spare, w, w), spl.createInitializeAccountInstruction(spare, mint, evil), send), ctxS, cfgS, newState(0n)), false);
  check("audit: moving tokens between the wallet's own accounts is still allowed", inspectSolanaTx(ser(send), ctxS, cfgS, newState(0n)), true);
  check("audit: an account initialized for the wallet itself stays the wallet's", inspectSolanaTx(ser(spl.createInitializeAccount3Instruction(spare, mint, w), send), ctxS, cfgS, newState(0n)), true);
}
finish();
