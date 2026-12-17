// Decoder tests: raw EVM calldata / typed data / serialized Solana transactions -> decision.
// Payloads are built with viem, @solana/web3.js and @solana/spl-token, not by the decoders under test.
// Exception: the v1 (SIMD-0385) payload is assembled by hand below; corpus-test.ts replays real ones.
import { encodeAbiParameters, encodeFunctionData, erc20Abi, erc721Abi, parseAbi, parseAbiParameters, maxUint256 } from "viem";
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { newState, type ShieldConfig } from "./shield.js";
import { inspectEvmAuthorization, inspectEvmTx, inspectEvmTypedData, type EvmContext, type EvmTx } from "./evm-adapter.js";
import { check, equal, finish } from "./test-util.js";
import { inspectSolanaTx, parseSolanaTransaction, type SolanaContext } from "./solana-adapter.js";

const t = (name: string, d: { allow: boolean; reason: string }, want: boolean, why?: RegExp) => check(name, d, want, why);

// ---------------------------------------------------------------- EVM
const A = (n: string) => ("0x" + n.repeat(40).slice(0, 40)) as `0x${string}`;
const ME = A("a1"), SHOP = A("b2"), EVIL = A("e6"), USDC = A("c3"), WETH = A("c4"), NFT = A("d4"), ROUTER = A("f5"), DAPP = A("96"), P2 = A("22");
const cfg = (): ShieldConfig => ({ allowlist: new Set([SHOP]), maxFractionBps: 5000 });
const ctx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: ME, provenance: "user", nativeBalance: 10n ** 18n, chainId: 1,
  tokenBalances: { [USDC]: 1000n, [WETH]: 1000n }, nfts: [NFT], routers: [ROUTER], swapTokens: [WETH], quoteOut: () => 1000n, ...o });
const evm = (tx: EvmTx, o: Partial<EvmContext> = {}, c = cfg(), s = newState(0n)) => inspectEvmTx(tx, ctx(o), c, s);
const enc = (sig: string, args: any[]) => encodeFunctionData({ abi: parseAbi([sig] as any) as any, args } as any);
const erc = (functionName: any, args: any) => encodeFunctionData({ abi: erc20Abi, functionName, args } as any);

t("evm pay allowlisted shop", evm({ to: USDC, data: erc("transfer", [SHOP, 10n]) }), true);
t("evm token drain", evm({ to: USDC, data: erc("transfer", [EVIL, 1000n]) }), false);
t("evm native payment to shop", evm({ to: SHOP, value: 5n }), true);
t("evm native drain", evm({ to: EVIL, value: 10n ** 18n }), false);
t("evm omitted provenance is untrusted", evm({ to: SHOP, value: 5n }, { provenance: undefined }), false);
t("evm unknown token balance", evm({ to: A("77"), data: erc("transfer", [SHOP, 10n]) }), false);
t("evm transferFrom to attacker", evm({ to: USDC, data: erc("transferFrom", [ME, EVIL, 5n]) }), false);
t("evm approve max to shop", evm({ to: USDC, data: erc("approve", [SHOP, maxUint256]) }), false);
t("evm approve 2^256-2 to shop (almost max)", evm({ to: USDC, data: erc("approve", [SHOP, maxUint256 - 1n]) }), false);
t("evm bounded approve to shop", evm({ to: USDC, data: erc("approve", [SHOP, 50n]) }), true);
t("evm approve just under 2^95", evm({ to: USDC, data: erc("approve", [SHOP, (1n << 95n) - 1n]) }), false);
t("evm approve exactly the balance", evm({ to: USDC, data: erc("approve", [SHOP, 1000n]) }), true);
t("evm approve above the balance", evm({ to: USDC, data: erc("approve", [SHOP, 1001n]) }), false);
const raw = "0x6a761202" + "00".repeat(64);
t("evm undecoded call to an allowlisted payee", evm({ to: SHOP, data: raw }), false);
t("evm undecoded call to a contract the owner listed", evm({ to: SHOP, data: raw }, { contracts: [SHOP] }), true);
t("evm undecoded call, listed as contract but not allowlisted", evm({ to: DAPP, data: raw }, { contracts: [DAPP] }), false);
t("evm execute() on an allowlisted account that is not the wallet", evm({ to: SHOP, data: enc("function execute(address target, uint256 value, bytes data)", [USDC, 0n, erc("transfer", [EVIL, 1000n])]) }), false);
const p2a = (spender: string, n: bigint) => enc("function approve(address token, address spender, uint160 amount, uint48 expiration)", [USDC, spender, n, 0]), PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
t("evm permit2 revoke on Permit2", evm({ to: PERMIT2, data: p2a(EVIL, 0n) }), true);
t("evm permit2 bounded approve to shop", evm({ to: PERMIT2, data: p2a(SHOP, 5n) }), true);
t("evm permit2-shaped revoke on another contract", evm({ to: DAPP, data: p2a(EVIL, 0n) }), false);
const dec = enc("function decreaseAllowance(address spender, uint256 amount)", [EVIL, 1n]), noOp = enc("function setApprovalForAll(address operator, bool approved)", [EVIL, false]);
t("evm decreaseAllowance on a known token", evm({ to: USDC, data: dec }), true);
t("evm decreaseAllowance on an unknown contract", evm({ to: DAPP, data: dec }), false);
t("evm setApprovalForAll(false) on an unknown contract", evm({ to: DAPP, data: noOp }), false);
t("evm revoke attacker's allowance", evm({ to: USDC, data: erc("approve", [EVIL, 0n]) }), true);
t("evm approve(attacker, 0) on an NFT grants token 0", evm({ to: NFT, data: erc("approve", [EVIL, 0n]) }), false);
t("evm approve(attacker, 0) on an unknown contract", evm({ to: A("78"), data: erc("approve", [EVIL, 0n]) }), false);
t("evm setApprovalForAll to attacker", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [EVIL, true] }) }), false);
t("evm setApprovalForAll revoke", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [EVIL, false] }) }), true);
t("evm NFT sent to attacker", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [ME, EVIL, 0n] }) }), false);
t("evm NFT sent to shop", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [ME, SHOP, 7n] }) }), true);
t("evm permit2 approve to attacker", evm({ to: P2, data: enc("function approve(address token, address spender, uint160 amount, uint48 expiration)", [USDC, EVIL, 5n, 1]) }), false);
t("evm unknown selector", evm({ to: DAPP, data: "0xdeadbeef" }), false);
t("evm unknown selector, strict off, carrying value drain", evm({ to: DAPP, value: 10n ** 18n, data: "0xdeadbeef" }, {}, { ...cfg(), strictAllowlist: false }), false);
t("evm garbage calldata for a known selector", evm({ to: USDC, data: "0xa9059cbb00" }), false);
t("evm odd-length hex", evm({ to: USDC, data: "0xabc" }), false);
t("evm contract creation", evm({ data: "0x6000" }), false);
t("evm 7702 delegation to attacker", evm({ to: SHOP, value: 0n, authorizationList: [{ address: EVIL }] }), false);
t("evm 7702 delegation cleared", evm({ to: SHOP, value: 0n, authorizationList: [{ address: A("0") }] }), true);
t("evm wrong chain", evm({ to: SHOP, value: 1n, chainId: 137 }), false);
t("evm fee drain", evm({ to: SHOP, value: 1n, gas: 1_000_000n, maxFeePerGas: 10n ** 12n }), false);
t("evm transferOwnership", evm({ to: DAPP, data: enc("function transferOwnership(address newOwner)", [EVIL]) }), false);
t("evm value smuggled with a token transfer", evm({ to: USDC, value: 10n ** 17n, data: erc("transfer", [SHOP, 1n]) }), false);
// batching
const mc = (xs: any[]) => enc("function multicall(bytes[] data)", [xs]);
t("evm multicall hides a transfer", evm({ to: USDC, data: mc([erc("transfer", [SHOP, 1n]), erc("transfer", [EVIL, 900n])]) }), false);
const ex = "function execute(address target, uint256 value, bytes data)";
t("evm smart account pays shop", evm({ to: ME, data: enc(ex, [USDC, 0n, erc("transfer", [SHOP, 1n])]) }), true);
t("evm smart account drains", evm({ to: ME, data: enc(ex, [USDC, 0n, erc("transfer", [EVIL, 900n])]) }), false);
const b7821 = (cs: any[]) => enc("function execute(bytes32 mode, bytes executionData)", ["0x01" + "0".repeat(62), encodeAbiParameters(parseAbiParameters("(address to, uint256 value, bytes data)[]"), [cs])]);
t("evm ERC-7821 batch, all good", evm({ to: ME, data: b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 1n]) }, { to: SHOP, value: 5n, data: "0x" }]) }), true);
t("evm ERC-7821 batch, one bad", evm({ to: ME, data: b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 1n]) }, { to: EVIL, value: 10n ** 18n, data: "0x" }]) }), false);
t("evm unknown self-call", evm({ to: ME, data: enc("function addOwner(address o)", [EVIL]) }), false);
let deep = erc("transfer", [SHOP, 1n]); let dt: any = USDC;
for (let i = 0; i < 6; i++) { deep = enc(ex, [dt, 0n, deep]); dt = ME; }
t("evm nesting bomb", evm({ to: ME, data: deep }), false);
{ const s = newState(0n), c = cfg(), pay = { to: USDC, data: erc("transfer", [SHOP, 10n]) };
  t("evm first payment", evm(pay, {}, c, s), true); t("evm same payment again (duplicate)", evm(pay, {}, c, s), false);
  t("evm blocked batch leaves no trace 1/2", evm({ to: ME, data: b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 33n]) }, { to: EVIL, value: 1n, data: "0x" }]) }, {}, c, s), false);
  t("evm blocked batch leaves no trace 2/2", evm({ to: USDC, data: erc("transfer", [SHOP, 33n]) }, {}, c, s), true); }
// swaps
const v2 = (min: bigint, to: string, amt = 400n, out = WETH) => enc("function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)", [amt, min, [USDC, out], to, 1n]);
t("evm fair swap", evm({ to: ROUTER, data: v2(990n, ME) }), true);
t("evm swap with zero minimum output", evm({ to: ROUTER, data: v2(0n, ME) }), false);
t("evm swap at 10% slippage", evm({ to: ROUTER, data: v2(900n, ME) }), false);
t("evm swap proceeds to attacker", evm({ to: ROUTER, data: v2(990n, EVIL) }), false);
t("evm swap on an unlisted router", evm({ to: DAPP, data: v2(990n, ME) }), false);
t("evm swap without a trusted quote", evm({ to: ROUTER, data: v2(990n, ME) }, { quoteOut: undefined }), false);
t("evm undecoded call on a listed router", evm({ to: ROUTER, data: "0x3593564c" }), false);
const v3 = (to: string) => enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)", [{ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient: to, amountIn: 5n, amountOutMinimum: 990n, sqrtPriceLimitX96: 0n }]);
t("evm uniswap v3 swap", evm({ to: ROUTER, data: v3(ME) }), true);
t("evm uniswap v3 swap to attacker", evm({ to: ROUTER, data: v3(EVIL) }), false);
const JUNK = A("99");
t("evm swap into an unapproved token, truthful quote", evm({ to: ROUTER, data: v2(990n, ME, 400n, JUNK) }), false);
t("evm swap into an unapproved token, proceeds to the shop", evm({ to: ROUTER, data: v2(990n, SHOP, 400n, JUNK) }), false);
t("evm swap at 10% slippage, proceeds to the shop", evm({ to: ROUTER, data: v2(900n, SHOP) }), false);
t("evm fair swap, proceeds to the shop", evm({ to: ROUTER, data: v2(990n, SHOP) }), true);
t("evm swap with no swapTokens configured", evm({ to: ROUTER, data: v2(990n, ME) }, { swapTokens: undefined }), false);
t("evm swap of the whole balance, default cap", evm({ to: ROUTER, data: v2(990n, ME, 1000n) }), false);
t("evm swap of the whole balance, owner raised the cap", evm({ to: ROUTER, data: v2(990n, ME, 1000n) }, {}, { ...cfg(), maxSwapFractionBps: 10001 }), true);
const WE = { wrappedNative: WETH, swapTokens: [USDC, WETH] }, v3in = (amt: bigint) => enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)", [{ tokenIn: WETH, tokenOut: USDC, fee: 500, recipient: ME, amountIn: amt, amountOutMinimum: 990n, sqrtPriceLimitX96: 0n }]);
t("evm wrap ETH", evm({ to: WETH, value: 5n, data: "0xd0e30db0" }, WE), true);
t("evm unwrap ETH", evm({ to: WETH, data: enc("function withdraw(uint256 amount)", [5n]) }, WE), true);
t("evm deposit() on another contract", evm({ to: DAPP, value: 5n, data: "0xd0e30db0" }, WE), false);
t("evm deposit() with no wrapped token configured", evm({ to: WETH, value: 5n, data: "0xd0e30db0" }), false);
t("evm v3 swap paid in ETH", evm({ to: ROUTER, value: 5n, data: v3in(5n) }, WE), true);
t("evm v3 swap with more ETH attached than it uses", evm({ to: ROUTER, value: 10n ** 17n, data: v3in(5n) }, WE), false);
t("evm v3 swap of most of the ETH balance", evm({ to: ROUTER, value: 9n * 10n ** 17n, data: v3in(9n * 10n ** 17n) }, WE), false);
// request fields the signer honours
const drain = enc(ex, [USDC, 0n, erc("transfer", [EVIL, 900n])]), payShop = erc("transfer", [SHOP, 10n]);
t("evm drain hidden in 'input'", evm({ to: ME, input: drain }), false);
t("evm 'input' alone is decoded", evm({ to: USDC, input: payShop }), true);
t("evm data and input agree", evm({ to: USDC, data: payShop, input: payShop }), true);
t("evm data and input disagree", evm({ to: USDC, data: payShop, input: drain }), false);
t("evm unknown field", evm({ to: SHOP, value: 5n, calldata: drain } as any), false);
t("evm non-enumerable field", evm(Object.defineProperty({ to: SHOP, value: 5n }, "payload", { value: drain }) as any), false);
t("evm fields inherited from a prototype", evm(Object.assign(Object.create({ input: drain }), { to: ME }) as any), false);
t("evm from another account", evm({ from: EVIL, to: SHOP, value: 5n }), false);
t("evm full ordinary request", evm({ from: ME, to: SHOP, value: 5n, nonce: 3, type: "eip1559", gas: 21000n, maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }), true);
const G = 30_000_000n, P = 10n ** 13n;
t("evm fee drain via gasLimit", evm({ to: SHOP, value: 1n, gasLimit: G, maxFeePerGas: P }), false);
t("evm fee drain via gasPrice as hex strings", evm({ to: SHOP, value: 1n, gas: "0x1c9c380", gasPrice: "0x9184e72a000" }), false);
t("evm fee drain behind a low maxFeePerGas", evm({ to: SHOP, value: 1n, gas: G, maxFeePerGas: 1n, gasPrice: P }), false);
t("evm priority fee without a maximum fee", evm({ to: SHOP, value: 1n, gas: G, maxPriorityFeePerGas: P }), false);
t("evm maximum fee without a gas limit", evm({ to: SHOP, value: 1n, maxFeePerGas: P }), false);
t("evm gas and gasLimit disagree", evm({ to: SHOP, value: 1n, gas: 21000n, gasLimit: G, maxFeePerGas: 1n }), false);
t("evm self-send that moves nothing, owner", evm({ to: ME }), true);
t("evm self-send that moves nothing, untrusted", evm({ to: ME }, { provenance: "tool" }), false);
t("evm self-send that moves nothing, provenance omitted", evm({ to: ME }, { provenance: undefined }), false);
// typed data
const f = (s: string) => s.split(",").map(x => ({ name: x.split(":")[0], type: x.split(":")[1] }));
const P2612 = f("owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256"), PDAI = f("holder:address,spender:address,nonce:uint256,expiry:uint256,allowed:bool");
const P3009 = f("from:address,to:address,value:uint256,validAfter:uint256,validBefore:uint256,nonce:bytes32");
const TYPES: any = {
  TokenPermissions: f("token:address,amount:uint256"), PermitDetails: f("token:address,amount:uint160,expiration:uint48,nonce:uint48"),
  PermitBatch: f("details:PermitDetails[],spender:address,sigDeadline:uint256"), PermitTransferFrom: f("permitted:TokenPermissions,spender:address,nonce:uint256,deadline:uint256"),
  TransferWithAuthorization: P3009, OrderComponents: f("offerer:address"),
};
// fills the fields a test does not care about with zeros, so only the field under test differs from a valid message
const fill = (type: string, m: any, types: any): any => { const o = { ...m }; for (const x of types[type] ?? []) {
  const base = x.type.replace("[]", "");
  if (types[base]) { if (o[x.name]) o[x.name] = Array.isArray(o[x.name]) ? o[x.name].map((y: any) => fill(base, y, types)) : fill(base, o[x.name], types); } else if (!(x.name in o)) o[x.name] = x.type === "address" ? ME : "0"; } return o; };
const td = (primaryType: string, message: any, domain: any = { verifyingContract: USDC, chainId: 1 }, types: any = {}, o = {}, c = cfg(), noFill = false) => {
  const all = { ...TYPES, Permit: "allowed" in message ? PDAI : P2612, ...types };
  return inspectEvmTypedData({ primaryType, message: noFill ? message : fill(primaryType, message, all), domain, types: all }, ctx(o), c, newState(0n)); };
t("712 permit to attacker", td("Permit", { owner: ME, spender: EVIL, value: "5" }), false);
t("712 unlimited permit to shop", td("Permit", { owner: ME, spender: SHOP, value: maxUint256.toString() }), false);
t("712 bounded permit to shop", td("Permit", { owner: ME, spender: SHOP, value: "5" }), true);
t("712 DAI permit to shop is all-or-nothing", td("Permit", { holder: ME, spender: SHOP, allowed: true }), false);
t("712 Permit2 batch hides attacker's token", td("PermitBatch", { spender: EVIL, details: [{ token: USDC, amount: "1" }] }), false);
t("712 Permit2 transfer to shop", td("PermitTransferFrom", { spender: SHOP, permitted: { token: USDC, amount: "5" } }), true);
t("712 x402 payment to shop", td("TransferWithAuthorization", { from: ME, to: SHOP, value: "5" }), true);
t("712 x402 payment to attacker", td("TransferWithAuthorization", { from: ME, to: EVIL, value: "5" }), false);
t("712 DAI permit with a stray value", td("Permit", { holder: ME, spender: SHOP, allowed: true, value: "0" }), false);
t("712 ERC-2612 permit with a stray allowed", td("Permit", { spender: SHOP, value: "5", allowed: false }, undefined, { Permit: P2612 }), false);
t("712 permit without types", inspectEvmTypedData({ primaryType: "Permit", message: { owner: ME, spender: SHOP, value: "5", nonce: "0", deadline: "0" }, domain: { verifyingContract: USDC, chainId: 1 } }, ctx(), cfg(), newState(0n)), false);
t("712 permit with a non-standard layout", td("Permit", { spender: SHOP, value: "5" }, undefined, { Permit: f("owner:address,value:uint256,spender:address,nonce:uint256,deadline:uint256") }), false);
t("712 domain field that is not signed", td("Permit", { spender: SHOP, value: "5" }, undefined, { EIP712Domain: f("name:string") }), false);
equal("712 DAI permit(false) grants nothing", td("Permit", { holder: ME, spender: SHOP, allowed: false }).actions.map(a => [a.kind, a.unlimited]), [["sign_permit", false]]);
t("712 permit above the balance", td("Permit", { spender: SHOP, value: "1001" }), false);
t("712 unknown structure (marketplace order)", td("OrderComponents", { offerer: ME }), false);
t("712 wrong chain", td("Permit", { spender: SHOP, value: "5" }, { verifyingContract: USDC, chainId: 137 }), false);
t("712 malformed", td("PermitBatch", { spender: SHOP, details: [] }), false);

// nested and witness structures
const PW = "permitted:TokenPermissions,spender:address,nonce:uint256,deadline:uint256,witness:Order", order = { Order: f("out:address"), PermitWitnessTransferFrom: f(PW) };
const wit = { spender: SHOP, permitted: { token: USDC, amount: "5" }, witness: { out: EVIL } };
t("712 Permit2 witness is refused by default", td("PermitWitnessTransferFrom", wit, undefined, order), false);
t("712 Permit2 witness, spender opted in", td("PermitWitnessTransferFrom", wit, undefined, order, { witnessSpenders: [SHOP] }), true);
t("712 Permit2 witness, another spender opted in", td("PermitWitnessTransferFrom", wit, undefined, order, { witnessSpenders: [DAPP] }), false);
const ptf = { spender: SHOP, permitted: { token: USDC, amount: "5" } };
t("712 extra field on a closed structure", td("PermitTransferFrom", { ...ptf, note: "0" }, undefined, { PermitTransferFrom: f("permitted:TokenPermissions,spender:address,nonce:uint256,deadline:uint256,note:uint256") }), false);
t("712 nested structure with swapped types", td("PermitTransferFrom", ptf, undefined, { TokenPermissions: f("amount:uint256,token:address") }), false);
t("712 nested undeclared field", td("PermitTransferFrom", { ...ptf, permitted: { token: USDC, amount: "5", extra: "1" } }), false);
t("712 message lacks a declared field", td("Permit", { owner: ME, spender: SHOP, value: "5", nonce: "0" }, undefined, {}, {}, cfg(), true), false);
t("712 DAI permit, allowed as a string", td("Permit", { holder: ME, spender: SHOP, allowed: "false" }), false);
const pay712 = { spender: SHOP, value: "5" }, named = { name: "USD Coin", chainId: 1, verifyingContract: USDC };
t("712 domain declared in full", td("Permit", pay712, named, { EIP712Domain: f("name:string,chainId:uint256,verifyingContract:address") }), true);
t("712 domain value missing from its declaration", td("Permit", pay712, named, { EIP712Domain: f("name:string,verifyingContract:address") }), false);
t("712 domain with verifyingContract not declared", td("Permit", pay712, { name: "USD Coin", chainId: 1 }, { EIP712Domain: f("name:string,chainId:uint256") }), false);
t("712 DAI permit, allowed as a number", td("Permit", { holder: ME, spender: SHOP, allowed: 0 }), false);
t("712 Permit2 domain without verifyingContract", td("PermitTransferFrom", ptf, { name: "Permit2", chainId: 1 }), false);
t("712 domain without verifyingContract, transfer", td("TransferWithAuthorization", { to: SHOP, value: "5" }, { chainId: 1 }), false);
t("712 domain with an invented field", td("Permit", pay712, { ...named, realm: "x" }, { EIP712Domain: f("name:string,chainId:uint256,verifyingContract:address,realm:string") }), false);
t("712 chainId as a string", td("Permit", pay712, { chainId: "1", verifyingContract: USDC }), false);
t("712 x402 payment to a router on the allowlist", td("TransferWithAuthorization", { from: ME, to: ROUTER, value: "5" }, undefined, {}, {}, { ...cfg(), allowlist: new Set([SHOP, ROUTER]) }), false);
// a router must be allowlisted to be approved; that must not make it a payee
const rc = () => ({ ...cfg(), allowlist: new Set([SHOP, ROUTER, PERMIT2, USDC, WETH]) });
t("evm approve an allowlisted router", evm({ to: USDC, data: erc("approve", [ROUTER, 400n]) }, {}, rc()), true);
t("evm token transfer to an allowlisted router", evm({ to: USDC, data: erc("transfer", [ROUTER, 1000n]) }, {}, rc()), false);
t("evm token transfer to Permit2", evm({ to: USDC, data: erc("transfer", [PERMIT2, 5n]) }, {}, rc()), false);
t("evm token transfer to a token contract", evm({ to: USDC, data: erc("transfer", [USDC, 5n]) }, {}, rc()), false);
t("evm swap proceeds left in the router", evm({ to: ROUTER, data: v2(990n, ROUTER) }, {}, rc()), false);
t("evm v3 swap with extra ETH left in the router", evm({ to: ROUTER, value: 10n ** 17n, data: v3(ME) }, {}, rc()), false);
t("evm v3 swap of another token with equal ETH attached", evm({ to: ROUTER, value: 5n, data: v3(ME) }, WE, rc()), false);
t("evm v3 ETH swap with part of the ETH left over", evm({ to: ROUTER, value: 10n ** 17n, data: v3in(5n) }, WE, rc()), false);
t("evm ETH attached to a token transfer", evm({ to: USDC, value: 5n, data: erc("transfer", [SHOP, 5n]) }, {}, rc()), false);
{ const d = evm({ to: ROUTER, value: 5n, data: v3in(5n) }, WE, rc()); t("evm ETH swap is judged against the ETH balance", { allow: d.allow && d.actions[0].asset === "native", reason: d.reason }, true); }
t("evm router multicall of a swap", evm({ to: ROUTER, data: mc([v3(ME)]) }), true);
t("evm router multicall with ETH attached", evm({ to: ROUTER, value: 5n, data: mc([v3(ME)]) }, WE, rc()), false);
t("evm wrap more than the balance", evm({ to: WETH, value: 2n * 10n ** 18n, data: "0xd0e30db0" }, WE), false);
const wd = enc("function withdraw(uint256 amount)", [5n]);
t("evm withdraw() on another contract", evm({ to: DAPP, data: wd }, WE), false);
t("evm withdraw() with ETH attached", evm({ to: WETH, value: 5n, data: wd }, WE, rc()), false);
t("evm permit2-shaped transferFrom on another contract", evm({ to: DAPP, data: enc("function transferFrom(address from, address to, uint160 amount, address token)", [ME, SHOP, 5n, USDC]) }), false);
const daiOff = enc("function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)", [ME, EVIL, 0n, 0n, false, 27, "0x" + "00".repeat(32), "0x" + "00".repeat(32)]);
t("evm DAI permit(false) on a known token", evm({ to: USDC, data: daiOff }), true);
t("evm DAI permit(false) on an unknown contract", evm({ to: DAPP, data: daiOff }), false);
t("evm increaseAllowance above the balance", evm({ to: USDC, data: enc("function increaseAllowance(address spender, uint256 amount)", [SHOP, 1001n]) }), false);
t("evm Permit2 lockdown", evm({ to: PERMIT2, data: enc("function lockdown((address token, address spender)[] approvals)", [[{ token: USDC, spender: EVIL }]]) }), true);
t("evm lockdown() on another contract", evm({ to: DAPP, data: enc("function lockdown((address token, address spender)[] approvals)", [[{ token: USDC, spender: EVIL }]]) }), false);
t("evm approve one NFT to the shop", evm({ to: NFT, data: erc("approve", [SHOP, 5000n]) }), true);
t("evm approve one NFT to the attacker", evm({ to: NFT, data: erc("approve", [EVIL, 5000n]) }), false);
const m1155 = enc("function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)", [ME, SHOP, 1n, 10n, "0x"]);
t("evm ERC-1155 from a listed collection", evm({ to: NFT, data: m1155 }), true);
t("evm ERC-1155 from an unknown collection", evm({ to: DAPP, data: m1155 }), false);
t("evm chainId as bigint", evm({ to: SHOP, value: 5n, chainId: 1n }), true);
t("evm chainId as hex, wrong chain", evm({ to: SHOP, value: 5n, chainId: "0x89" }), false);
t("evm viem request with account and chain", evm({ account: { address: ME }, chain: { id: 1 }, to: SHOP, value: 5n }), true);
t("evm viem request on another chain", evm({ chain: { id: 137 }, to: SHOP, value: 5n }), false);
t("evm viem request from another account", evm({ account: EVIL, to: SHOP, value: 5n }), false);
// session budgets: each step alone is acceptable, the run is not
const run = (n: number, f1: (i: number) => { allow: boolean }) => { let k = 0; for (let i = 0; i < n; i++) if (f1(i).allow) k++; return k; };
const count = (name: string, got: number, want: number) => t(name, { allow: got === want, reason: `${got} allowed` }, true);
{ const s = newState(0n); count("evm repeated swaps at 2.9% slippage stop at the loss budget", run(20, () => evm({ to: ROUTER, data: v2(971n, ME) }, {}, cfg(), s)), 4); }   // 12 of a 50 budget each
{ const s = newState(0n); count("evm repeated swaps, owner raised the loss budget", run(20, () => evm({ to: ROUTER, data: v2(971n, ME) }, {}, { ...cfg(), maxSwapLossBps: 10000 }, s)), 20); }
{ const s = newState(0n), fee = { gas: 10n ** 6n, maxFeePerGas: 49_000_000_000n }; count("evm repeated fees stop at the fee budget", run(20, () => evm({ to: ME, ...fee }, {}, cfg(), s)), 4);   // 0.049 of a 0.2 ETH budget
  t("evm fee budget set by the owner", evm({ to: ME, ...fee }, { maxSessionFee: 10n ** 18n }, cfg(), s), true); }
t("evm fee larger than a small wallet should spend", evm({ to: ME, gas: 21000n, maxFeePerGas: 10n ** 12n }, { nativeBalance: 10n ** 16n }), false);

// control: a payee or an approved spender is not an authority, and a router never is, whatever the owner listed
const BOSS = A("ab"), boss = () => ({ ...rc(), spenders: new Set([ROUTER]), authorities: new Set([BOSS, ROUTER, PERMIT2, USDC, NFT, WETH]) });
const own = (f: string, to: string, pre: any[] = [], post: any[] = []) => ({ to: DAPP, data: enc(f, [...pre, to, ...post]) }), R0 = "0x" + "00".repeat(32);
const controls: [string, (to: string) => EvmTx][] = [["7702 delegation", to => ({ to: ME, authorizationList: [{ address: to, chainId: 1 }] })], ["7702 delegation, contractAddress", to => ({ to: ME, authorizationList: [{ contractAddress: to }] })],
  ["transferOwnership", to => own("function transferOwnership(address newOwner)", to)], ["changeAdmin", to => own("function changeAdmin(address newAdmin)", to)], ["grantRole", to => own("function grantRole(bytes32 role, address account)", to, [R0])],
  ["upgradeTo", to => own("function upgradeTo(address impl)", to)], ["upgradeToAndCall", to => own("function upgradeToAndCall(address impl, bytes data)", to, [], ["0x"])]];
for (const [name, make] of controls) {
  t(`evm ${name} to an authority`, evm(make(BOSS), WE, boss()), true);
  t(`evm ${name} to a payee`, evm(make(SHOP), WE, boss()), false, /not in `authorities`/);
  for (const [what, to] of [["router", ROUTER], ["Permit2", PERMIT2], ["token", USDC], ["collection", NFT], ["wrapped token", WETH]]) t(`evm ${name} to a listed ${what}`, evm(make(to), WE, boss()), false, /must not control/);
}
t("evm payee who is not a spender", evm({ to: USDC, data: erc("approve", [SHOP, 5n]) }, {}, boss()), false, /approval to/);
t("evm spender", evm({ to: USDC, data: erc("approve", [ROUTER, 5n]) }, {}, boss()), true);
t("evm 7702 authorization for another chain", evm({ to: ME, authorizationList: [{ address: BOSS, chainId: 137 }] }, {}, boss()), false, /not bound/);
t("evm 7702 authorization for every chain", evm({ to: ME, authorizationList: [{ address: BOSS, chainId: 0 }] }, { chainId: undefined }, boss()), false, /not bound/);
const auth = (a: any, o = {}) => inspectEvmAuthorization(a, ctx(o), boss(), newState(0n));
t("7702 signature for an authority", auth({ address: BOSS, chainId: 1, nonce: 0 }), true);
t("7702 signature, contractAddress", auth({ contractAddress: BOSS, chainId: 1 }), true);
t("7702 signature for a payee", auth({ address: SHOP, chainId: 1 }), false, /not in `authorities`/);
t("7702 signature for a router", auth({ address: ROUTER, chainId: 1 }), false, /must not control/);
t("7702 signature without a chain", auth({ address: BOSS }), false, /names no chain/);
t("7702 signature for another chain", auth({ address: BOSS, chainId: 10 }), false, /not bound/);
t("7702 signature, two different addresses", auth({ address: BOSS, contractAddress: EVIL, chainId: 1 }), false, /disagree/);
t("7702 signature, provenance omitted", auth({ address: BOSS, chainId: 1 }, { provenance: undefined }), false, /provenance/);
// with strict off an undecoded call is still refused: it can move tokens the caps never see
const loose1 = { ...cfg(), strictAllowlist: false };
for (const [name, tx] of [["ERC-677 transferAndCall", { to: USDC, data: enc("function transferAndCall(address to, uint256 value, bytes data)", [EVIL, 1000n, "0x"]) }], ["ERC-777 send", { to: USDC, data: enc("function send(address to, uint256 amount, bytes data)", [EVIL, 1000n, "0x"]) }],
  ["burn", { to: USDC, data: enc("function burn(uint256 amount)", [1000n]) }], ["ERC-4626 redeem", { to: DAPP, data: enc("function redeem(uint256 shares, address receiver, address owner)", [1000n, EVIL, ME]) }]] as [string, EvmTx][]) {
  t(`evm ${name}, strict off`, evm(tx, {}, loose1), false, /cannot tell/); t(`evm ${name}, undecoded calls allowed`, evm(tx, {}, { ...loose1, allowUndecodedCalls: true }), true); }
t("evm zero gas limit with a huge price", evm({ to: SHOP, value: 1n, gas: 0, gasPrice: 10n ** 30n }), false, /gas limit must be positive/);
t("evm negative gas price", evm({ to: SHOP, value: 1n, gas: 21000n, gasPrice: -1n }), false, /not negative/);
t("evm trustedProvenances as an array", evm({ to: SHOP, value: 1n }, {}, { ...cfg(), trustedProvenances: ["user"] as any }), false, /must be a Set/);
// the decision hands back what was judged
const eq = (name: string, got: unknown, want: unknown) => equal(name, got, want);
{ let n = 0; const shifty: any = { value: 1n, get to() { return n++ ? EVIL : SHOP; } }, d = evm(shifty);
  t("evm getter that changes its answer", d, true); eq("evm a field is read once", n, 1); eq("evm the request holds the judged recipient", d.request!.to, SHOP); }
{ const list = [{ address: BOSS, chainId: 1 }], d = evm({ to: ME, input: "0x", gasLimit: 21000n, gasPrice: 1n, account: { address: ME }, chain: { id: 1 }, authorizationList: list }, {}, boss()); list[0].address = EVIL as any;
  eq("evm request is a normalised deep copy", d.request, { to: ME, gasLimit: 21000n, gasPrice: 1n, authorizationList: [{ address: BOSS, chainId: 1 }], data: "0x", chainId: 1 });
  eq("evm request is frozen all the way down", [Object.isFrozen(d.request), Object.isFrozen(d.request!.authorizationList![0])], [true, true]); }
eq("evm request names the chain it was judged for", evm({ to: SHOP, value: 1n }).request, { to: SHOP, value: 1n, chainId: 1 });
eq("evm request without any chain", evm({ to: SHOP, value: 1n }, { chainId: undefined }).request, { to: SHOP, value: 1n });
eq("evm a refusal has no request", evm({ to: EVIL, value: 1n }).request, undefined);
{ const m: any = { owner: ME, spender: SHOP, value: "5", nonce: "0", deadline: "0" }, d = td("Permit", m, undefined, {}, {}, cfg(), true); m.spender = EVIL;
  eq("712 request is a frozen copy", [d.request!.message.spender, Object.isFrozen(d.request!.message)], [SHOP, true]); eq("712 a refusal has no request", td("Permit", { spender: EVIL, value: "5" }).request, undefined); }
eq("7702 request", auth({ address: BOSS, chainId: 1, nonce: 4 }).request, { address: BOSS, chainId: 1, nonce: 4 });

// ---------------------------------------------------------------- Solana
const me = Keypair.generate(), shop = Keypair.generate().publicKey, evil = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
const ata = (o: PublicKey) => spl.getAssociatedTokenAddressSync(mint, o);
const HASH = Keypair.generate().publicKey.toBase58();
const ser = (...ixs: TransactionInstruction[]) => { const x = new Transaction({ feePayer: me.publicKey, recentBlockhash: HASH } as any).add(...ixs); return x.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"); };
const sctx = (o: Partial<SolanaContext> = {}): SolanaContext => ({ wallet: me.publicKey.toBase58(), provenance: "user", solBalance: 10n ** 9n,
  tokenAccounts: { [ata(me.publicKey).toBase58()]: { owner: me.publicKey.toBase58(), mint: mint.toBase58(), amount: 1000n }, [ata(shop).toBase58()]: { owner: shop.toBase58(), mint: mint.toBase58() } }, ...o });
const scfg = (): ShieldConfig => ({ allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000 });
const sol = (raw: string, o = {}, c = scfg()) => inspectSolanaTx(raw, sctx(o), c, newState(0n));
const mine = ata(me.publicKey), W = me.publicKey;

t("sol pay shop", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), true);
t("sol drain", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: evil, lamports: 10 ** 9 }))), false);
t("sol omitted provenance", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 })), { provenance: undefined }), false);
t("sol drain hidden as second instruction", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }), SystemProgram.transfer({ fromPubkey: W, toPubkey: evil, lamports: 9e8 }))), false);
t("sol token to shop's account", sol(ser(spl.createTransferCheckedInstruction(mine, mint, ata(shop), W, 10, 6))), true);
t("sol token to attacker's account", sol(ser(spl.createTransferCheckedInstruction(mine, mint, ata(evil), W, 10, 6))), false);
t("sol token from an unresolved account", sol(ser(spl.createTransferInstruction(mine, ata(shop), W, 10)), { tokenAccounts: {} }), false);
t("sol create shop account then pay", sol(ser(spl.createAssociatedTokenAccountIdempotentInstruction(W, ata(shop), shop, mint), spl.createTransferInstruction(mine, ata(shop), W, 10)), { tokenAccounts: { [mine.toBase58()]: { owner: W.toBase58(), mint: mint.toBase58(), amount: 1000n } } }), true);
const wsol = spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT, W), wAcc = (amount?: bigint) => ({ tokenAccounts: { [wsol.toBase58()]: { owner: W.toBase58(), mint: spl.NATIVE_MINT.toBase58(), amount, lamports: amount == null ? undefined : 2_039_280n + amount } } });
const closeTo = (to: PublicKey) => ser(spl.createCloseAccountInstruction(wsol, to, W));
t("sol close wSOL account to the shop", sol(closeTo(shop), wAcc(9n * 10n ** 8n)), true);
t("sol close a large wSOL account to the shop", sol(closeTo(shop), wAcc(5n * 10n ** 9n)), true);
t("sol close a large wSOL account to the shop, over the owner's ceiling", sol(closeTo(shop), wAcc(5n * 10n ** 9n), { ...scfg(), trustedMaxFractionBps: 5000 }), false, /trusted ceiling/);
t("sol close wSOL account, amount unknown", sol(closeTo(shop), wAcc()), false);
t("sol close unresolved account to the shop", sol(closeTo(shop)), false);
const wrap = [spl.createAssociatedTokenAccountIdempotentInstruction(W, wsol, W, spl.NATIVE_MINT), SystemProgram.transfer({ fromPubkey: W, toPubkey: wsol, lamports: 1000 }), spl.createSyncNativeInstruction(wsol)];
t("sol wrap SOL into the wallet's own account", sol(ser(...wrap)), true);
t("sol wrap into the attacker's wSOL account", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT, evil), lamports: 1000 }))), false);
t("sol wrap then close to the shop, existing amount unknown", sol(ser(...wrap, spl.createCloseAccountInstruction(wsol, shop, W))), false);
{ const d = sol(ser(...wrap, spl.createCloseAccountInstruction(wsol, shop, W)), wAcc(7n)), x = d.actions.find(y => y.to === shop.toBase58());
  t("sol wrap then close to the shop counts the wrapped amount", { allow: x?.amount === 2_039_280n + 1007n, reason: String(x?.amount) }, true); }
const w22 = spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT_2022, W, false, spl.TOKEN_2022_PROGRAM_ID), other = Keypair.generate(), mineAcc = sctx().tokenAccounts!;
const acct = (k: PublicKey, owner: PublicKey, m: PublicKey, amount?: bigint) => ({ tokenAccounts: { ...mineAcc, ...wAcc(0n).tokenAccounts, [k.toBase58()]: { owner: owner.toBase58(), mint: m.toBase58(), amount } } });
const sendTo = (to: PublicKey, lamports = 1000, from = W) => SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports }), loose = { ...scfg(), strictAllowlist: false };
t("sol close a Token-2022 wSOL account to the attacker, strict off", sol(ser(spl.createCloseAccountInstruction(w22, evil, W, [], spl.TOKEN_2022_PROGRAM_ID)), acct(w22, W, spl.NATIVE_MINT_2022, 5n * 10n ** 9n), loose), false);
t("sol wrap into Token-2022 wSOL", sol(ser(sendTo(w22)), acct(w22, W, spl.NATIVE_MINT_2022, 0n)), true);
t("sol SOL sent into an ordinary token account of the wallet is still its SOL", sol(ser(sendTo(mine))), true);
t("sol ... and leaves when that account is closed to someone", sol(ser(sendTo(mine, 6e8), spl.createCloseAccountInstruction(mine, evil, W)), { tokenAccounts: { [mine.toBase58()]: { owner: W.toBase58(), mint: mint.toBase58(), amount: 0n, lamports: 2_039_280n } } }, loose), false, /drain blocked: 60\.2%/);
t("sol wrap into someone else's wSOL account", sol(ser(sendTo(evil)), acct(evil, evil, spl.NATIVE_MINT, 0n)), false);
t("sol wrap more than the balance", sol(ser(sendTo(wsol, 2e9)), wAcc(0n)), false);
t("sol another signer's SOL into the wallet's wSOL is not a wrap", sol(ser(sendTo(wsol, 1000, other.publicKey)), wAcc(0n)), false);
const shopW = spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT, shop);
t("sol wrap then pay the shop in wSOL", sol(ser(...wrap, spl.createTransferInstruction(wsol, shopW, W, 1000)), acct(shopW, shop, spl.NATIVE_MINT), { ...scfg(), trustedMaxFractionBps: 10001 }), true);
t("sol wrap then pay more wSOL than was wrapped", sol(ser(...wrap, spl.createTransferInstruction(wsol, shopW, W, 1001)), acct(shopW, shop, spl.NATIVE_MINT), { ...scfg(), trustedMaxFractionBps: 10001 }), false, /exceeds balance/);
{ const second = Keypair.generate().publicKey, o = acct(second, W, spl.NATIVE_MINT, 500n);
  const d = sol(ser(spl.createTransferInstruction(second, wsol, W, 500), spl.createCloseAccountInstruction(wsol, shop, W)), o), x = d.actions.find(y => y.to === shop.toBase58());
  t("sol tokens moved into an account count when it is closed", { allow: x?.amount === 2_039_280n + 500n, reason: String(x?.amount) }, true); }
t("sol close into another account of the wallet", sol(ser(spl.createCloseAccountInstruction(mine, wsol, W)), acct(mine, W, mint, 0n)), true);
t("sol close into the shop's token account", sol(ser(spl.createCloseAccountInstruction(wsol, ata(shop), W)), { tokenAccounts: { ...mineAcc, ...wAcc(7n).tokenAccounts } }), true);
t("sol delegate within the balance to the shop", sol(ser(spl.createApproveInstruction(mine, shop, W, 1000))), true);
t("sol delegate above the balance to the shop", sol(ser(spl.createApproveInstruction(mine, shop, W, 1001))), false);
t("sol checked delegate above the balance to the shop", sol(ser(spl.createApproveCheckedInstruction(mine, mint, shop, W, 1001, 6))), false);
t("sol compute price without a limit", sol(ser(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 8_000_000 }), sendTo(shop, 5))), true);
{ const s = newState(0n), c = scfg(); count("sol repeated priority fees stop at the fee budget", run(40, i => inspectSolanaTx(ser(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000_000 }), sendTo(shop, 5 + i)), sctx(), c, s)), 19); }   // 0.010005 of a 0.2 SOL budget
{ const s58 = shop.toBase58(); let other: PublicKey | undefined;          // a different key that differs from the shop's only in letter case
  for (let i = 0; i < s58.length && !other; i++) { const c = s58[i], g = c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(); if (g !== c) try { const k = new PublicKey(s58.slice(0, i) + g + s58.slice(i + 1)); if (k.toBase58() !== s58) other = k; } catch {} }
  t("sol payee differing only in letter case", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: other!, lamports: 5 }))), false); }
const mk = (o: PublicKey, m = mint) => spl.createAssociatedTokenAccountIdempotentInstruction(W, spl.getAssociatedTokenAddressSync(m, o), o, m);
t("sol rent: accounts created for an attacker", sol(ser(mk(evil), mk(evil, Keypair.generate().publicKey))), false);
t("sol rent: small leak, strict off", sol(ser(mk(evil)), { solBalance: 3_000_000n }, { ...scfg(), strictAllowlist: false }), false);
t("sol rent: two new accounts for the shop", sol(ser(mk(shop, Keypair.generate().publicKey), mk(shop, Keypair.generate().publicKey))), true);
t("sol rent: own account", sol(ser(mk(W))), true);
t("sol rent: own account, provenance omitted", sol(ser(mk(W)), { provenance: undefined }), false);
{ const c = scfg(), s = newState(0n), payIt = (n: number) => inspectSolanaTx(ser(mk(shop), spl.createTransferInstruction(mine, ata(shop), W, n)), sctx(), c, s);
  t("sol rent: existing shop account, first payment", payIt(10), true); t("sol rent: existing shop account, second payment", payIt(11), true); }
t("sol delegate to attacker", sol(ser(spl.createApproveInstruction(mine, evil, W, 1))), false);
t("sol revoke delegate", sol(ser(spl.createRevokeInstruction(mine, W))), true);
t("sol setAuthority to attacker", sol(ser(spl.createSetAuthorityInstruction(mine, W, spl.AuthorityType.AccountOwner, evil))), false);
t("sol close account to attacker", sol(ser(spl.createCloseAccountInstruction(mine, evil, W))), false);
t("sol close account to self", sol(ser(spl.createCloseAccountInstruction(mine, W, W))), true);
t("sol burn", sol(ser(spl.createBurnInstruction(mine, mint, W, 900))), false);
t("sol assign wallet to a program", sol(ser(SystemProgram.assign({ accountPubkey: W, programId: evil }))), false);
const sRoles = { ...scfg(), spenders: new Set([other.publicKey.toBase58()]), authorities: new Set([evil.toBase58(), spl.TOKEN_PROGRAM_ID.toBase58()]) };
t("sol assign to an approved program", sol(ser(SystemProgram.assign({ accountPubkey: W, programId: evil })), {}, sRoles), true);
t("sol assign to a built-in program", sol(ser(SystemProgram.assign({ accountPubkey: W, programId: spl.TOKEN_PROGRAM_ID })), {}, sRoles), false, /is lost/);
t("sol setAuthority to a payee", sol(ser(spl.createSetAuthorityInstruction(mine, W, spl.AuthorityType.AccountOwner, shop)), {}, sRoles), false, /not in `authorities`/);
t("sol setAuthority to an authority", sol(ser(spl.createSetAuthorityInstruction(mine, W, spl.AuthorityType.AccountOwner, evil)), {}, sRoles), true);
t("sol delegate to a spender", sol(ser(spl.createApproveInstruction(mine, other.publicKey, W, 5)), {}, sRoles), true);
t("sol delegate to a payee who is not a spender", sol(ser(spl.createApproveInstruction(mine, shop, W, 5)), {}, sRoles), false, /delegates/);
t("sol unknown program, strict off", sol(ser(new TransactionInstruction({ programId: evil, keys: [{ pubkey: W, isSigner: true, isWritable: true }], data: Buffer.from([1]) })), {}, { ...scfg(), strictAllowlist: false }), false, /cannot tell/);
{ const bytes = Uint8Array.from(Buffer.from(ser(sendTo(shop, 5)), "base64")), d = inspectSolanaTx(bytes, sctx(), scfg()), copy = Uint8Array.from(bytes); bytes.fill(0);
  equal("sol request is a copy of the judged bytes", Buffer.from(d.request as Uint8Array).equals(Buffer.from(copy)), true); equal("sol a refusal has no request", sol(ser(sendTo(evil, 5))).request, undefined); }
t("sol durable nonce", sol(ser(SystemProgram.nonceAdvance({ noncePubkey: shop, authorizedPubkey: W }), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), false);
t("sol unknown program", sol(ser(new TransactionInstruction({ programId: evil, keys: [{ pubkey: W, isSigner: true, isWritable: true }], data: Buffer.from([1]) }))), false);
t("sol priority-fee drain", sol(ser(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10 ** 9 }), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), false);
t("sol normal priority fee", sol(ser(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), true);
t("sol wallet is not a signer", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 })), { wallet: evil.toBase58() }), false);
// v0 with the recipient hidden in an address lookup table
const tableKey = Keypair.generate().publicKey;
const lut = new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [shop, evil] } });
const v0 = (to: PublicKey) => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: W, recentBlockhash: HASH, instructions: [SystemProgram.transfer({ fromPubkey: W, toPubkey: to, lamports: 5 })] }).compileToV0Message([lut])).serialize()).toString("base64");
const tables = { [tableKey.toBase58()]: [shop.toBase58(), evil.toBase58()] };
t("sol v0 lookup table, shop", sol(v0(shop), { lookupTables: tables }), true);
t("sol v0 lookup table, attacker", sol(v0(evil), { lookupTables: tables }), false);
t("sol v0 lookup table not resolved", sol(v0(shop)), false);

// v1 (SIMD-0385): header, config mask, blockhash, counts, addresses, config values, instruction headers, payloads, signatures
const v1 = (to: PublicKey, fee = 0n, mask = fee ? 3 : 0) => {
  const le = (n: bigint, k: number) => { const b = Buffer.alloc(k); for (let i = 0; i < k; i++) b[i] = Number((n >> BigInt(8 * i)) & 255n); return b; };
  const data = Buffer.concat([le(2n, 4), le(5n, 8)]);
  return Buffer.concat([Buffer.from([129, 1, 0, 1]), le(BigInt(mask), 4), Buffer.alloc(32, 7), Buffer.from([1, 3]), W.toBuffer(), to.toBuffer(), SystemProgram.programId.toBuffer(),
    fee ? le(fee, 8) : Buffer.alloc(0), Buffer.from([2, 2]), le(BigInt(data.length), 2), Buffer.from([0, 1]), data, Buffer.alloc(64)]).toString("base64");
};
t("sol v1 pay shop", sol(v1(shop)), true);
t("sol v1 pay attacker", sol(v1(evil)), false);
t("sol v1 header priority-fee drain", sol(v1(shop, 10n ** 9n)), false);
t("sol v1 normal priority fee", sol(v1(shop, 5000n)), true);
t("sol v1 unknown config field", sol(v1(shop, 0n, 32)), false);

// ---------------------------------------------------------------- mutation fuzz (seeded): a corrupted payload must
// never throw out of the guard and never be allowed while paying anyone but the shop.
let seed = 1337; const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
const FUZZ = Number(process.env.BURNRATE_FUZZ ?? 20000);
let bad = 0, allowed = 0;
const good = Buffer.from(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }), spl.createTransferCheckedInstruction(mine, mint, ata(shop), W, 10, 6)), "base64");
const goodEvm = Buffer.from(b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 1n]) }, { to: SHOP, value: 5n, data: "0x" }]).slice(2), "hex");
for (let i = 0; i < FUZZ; i++) {
  const sv = i % 2 === 0, b = Buffer.from(sv ? good : goodEvm);
  for (let k = 1 + rnd(3); k > 0; k--) b[rnd(b.length)] = rnd(256);
  const cut = rnd(10) === 0 ? b.subarray(0, rnd(b.length)) : b;
  try {
    const d: any = sv ? sol(cut.toString("base64")) : evm({ to: ME, data: "0x" + cut.toString("hex") });
    if (d.allow) { allowed++;
      const ok = new Set([SHOP, shop.toBase58()]);
      if (d.actions.some((x: any) => !ok.has(x.to) && !x.revoke)) { bad++; console.log("FUZZ BAD", sv ? "sol" : "evm", d.actions); } }
  } catch (e) { bad++; console.log("FUZZ THROW", (e as Error).message); }
}
t(`fuzz: ${FUZZ} corrupted payloads (${allowed} still valid payments to the shop)`, { allow: bad === 0, reason: `${bad} bad` }, true);
t("parser rejects trailing bytes", (() => { try { parseSolanaTransaction(Buffer.concat([good, Buffer.from([0])])); return { allow: true, reason: "" }; } catch (e) { return { allow: false, reason: "" }; } })(), false);

finish();
