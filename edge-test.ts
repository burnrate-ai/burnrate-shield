// Edges of the EVM and Solana decoders: malformed input, exact boundaries, and the reason given for each refusal, so that
// one check cannot hide behind another. Run: npx tsx edge-test.ts
import { encodeAbiParameters, encodeFunctionData, erc20Abi, parseAbi, parseAbiParameters } from "viem";
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { evmToProposedTxs, evmTypedDataToProposedTxs, inspectEvmTx, inspectEvmTypedData, type EvmContext } from "./evm-adapter.js";
import { base58, inspectSolanaTx, parseSolanaTransaction, solanaToProposedTxs, type SolanaContext } from "./solana-adapter.js";
import { newState } from "./shield.js";
import { check, equal, finish } from "./test-util.js";

const refuses = (name: string, f: () => unknown, why: RegExp) => { let d; try { f(); d = { allow: true, reason: "no error" }; } catch (e) { d = { allow: false, reason: (e as Error).message }; } check(name, d, false, why); };
const brief = (xs: any[]) => xs.map(x => [x.kind, x.to, x.asset, x.amount]);

// ---------------------------------------------------------------- EVM
const A = (n: string) => ("0x" + n.repeat(40).slice(0, 40)) as `0x${string}`;
const ME = A("a1"), SHOP = A("b2"), USDC = A("c3"), WETH = A("c4"), NFT = A("d4"), ROUTER = A("f5"), DAPP = A("96"), PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3", ZERO = A("0");
const ctx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: ME, provenance: "user", nativeBalance: 1000n, chainId: 1, tokenBalances: { [USDC]: 1000n, [WETH]: 1000n }, nfts: [NFT], routers: [ROUTER], wrappedNative: WETH, swapTokens: [WETH, USDC], quoteOut: () => 1000n, ...o });
const evm = (tx: any, o = {}) => evmToProposedTxs(tx, ctx(o)), enc = (sig: string, args: any[] = []) => encodeFunctionData({ abi: parseAbi([sig] as any) as any, args } as any);
const erc = (functionName: any, args: any) => encodeFunctionData({ abi: erc20Abi, functionName, args } as any), pay = erc("transfer", [SHOP, 5n]);
const call = (to: string, value = 0n) => ["contract_call", "undecoded-call:" + to, "native", value];

for (const [name, tx, why] of [["text", "0x12", /plain object/], ["null", null, /plain object/], ["nothing", undefined, /plain object/], ["a class instance", new (class { to = SHOP; })(), /plain object/]] as const) refuses(`evm request is ${name}`, () => evm(tx), why);
equal("evm request without a prototype", evm(Object.assign(Object.create(null), { to: SHOP, value: 1n })).length, 1);
refuses("evm unknown field", () => evm({ to: SHOP, gasToken: USDC }), /unknown transaction field 'gasToken'/);
equal("evm unknown field left undefined", evm({ to: SHOP, value: 1n, gasToken: undefined }).length, 1);
refuses("evm recipient that is not an address", () => evm({ to: "shop.eth", value: 1n }), /invalid target/);
refuses("evm wallet that is not an address", () => evm({ to: SHOP }, { wallet: "me" }), /invalid wallet/);
equal("evm account as text", evm({ account: ME, to: SHOP, value: 1n }).length, 1);
refuses("evm account as text, another one", () => evm({ account: SHOP, to: SHOP, value: 1n }), /not from this wallet/);
equal("evm chain null", evm({ chain: null, to: SHOP, value: 1n }).length, 1);
refuses("evm chain and chainId disagree", () => evm({ chain: { id: 1 }, chainId: 2, to: SHOP }), /chainId and chain disagree/);
refuses("evm negative value", () => evm({ to: SHOP, value: -1n }), /negative value/);
for (const data of ["0xabc", "0xzz", "abcd", "0x12 "]) refuses(`evm data '${data}'`, () => evm({ to: DAPP, data }), /not valid hex/);
equal("evm no recipient", [brief(evm({ data: "0x6000", value: 2n })), brief(evm({ to: "", data: "0x6000" }))], [[["contract_call", "contract-creation", "native", 2n]], [["contract_call", "contract-creation", "native", 0n]]]);
equal("evm self-send", evm({ to: ME, value: 5n }).length, 0);

const cap = { maxFee: 100n }, shop = { to: SHOP, value: 1n };
for (const [name, fee] of [["price only", { gasPrice: 1n }], ["gas only", { gas: 1n }], ["priority only", { maxPriorityFeePerGas: 1n }], ["gas and priority", { gas: 1n, maxPriorityFeePerGas: 1n }]] as const) refuses(`evm fee: ${name}`, () => evm({ ...shop, ...fee }), /incomplete fee/);
equal("evm fee exactly at the cap", evm({ ...shop, gas: 10n, gasPrice: 10n }, cap).length, 1);
refuses("evm fee over the cap", () => evm({ ...shop, gas: 101n, gasPrice: 1n }, cap), /exceeds the fee cap/);
equal("evm free gas", evm({ ...shop, gas: 10n, gasPrice: 0n }, cap).length, 1);
for (const [a, b] of [[11n, 1n], [1n, 11n]]) refuses("evm the larger price counts", () => evm({ ...shop, gas: 10n, gasPrice: a, maxFeePerGas: b }, cap), /exceeds the fee cap/);
refuses("evm default fee cap", () => evm({ ...shop, gas: 50_000_001n, gasPrice: 10n ** 9n }), /exceeds the fee cap/);
equal("evm default fee cap, at it", evm({ ...shop, gas: 50_000_000n, gasPrice: 10n ** 9n }).length, 1);

const E1 = "function execute(address target, uint256 value, bytes data)", E2 = "function executeBatch(address[] targets, uint256[] values, bytes[] datas)", E3 = "function executeBatch((address target, uint256 value, bytes data)[] calls)", E4 = "function execute(bytes32 mode, bytes executionData)";
const self = (f: string, args: any[]) => ({ to: ME, data: enc(f, args) });
const nest = (n: number) => { let d = pay, t: any = USDC; for (let i = 0; i < n; i++) { d = enc(E1, [t, 0n, d]); t = ME; } return { to: ME, data: d }; };
equal("evm four levels of nesting", brief(evm(nest(4))), [["erc20_transfer", SHOP, USDC, 5n]]);
refuses("evm five levels of nesting", () => evm(nest(5)), /nested too deeply/);
equal("evm unknown self-call", brief(evm({ to: ME, data: "0xdeadbeef" })), [["set_authority", "self-call:0xdeadbeef", "account", 0n]]);
refuses("evm unknown router call", () => evm({ to: ROUTER, data: "0xdeadbeef" }), /not a swap this decoder understands/);
equal("evm unknown call", brief(evm({ to: DAPP, data: "0xdeadbeef", value: 3n })), [call(DAPP, 3n)]);
refuses("evm truncated arguments", () => evm({ to: USDC, data: pay.slice(0, -2) }), /does not match transfer\(address,uint256\)/);
refuses("evm token of unknown balance", () => evm({ to: DAPP, data: pay }), /balance of token .* is unknown/);
const batch = (t: any[], v: any[], d: any[]) => self(E2, [t, v, d]);
equal("evm batch", brief(evm(batch([USDC, SHOP], [0n, 2n], [pay, "0x"]))), [["erc20_transfer", SHOP, USDC, 5n], ["eth_transfer", SHOP, "native", 2n]]);
equal("evm batch without values", brief(evm(batch([USDC], [], [pay]))), [["erc20_transfer", SHOP, USDC, 5n]]);
for (const [name, b] of [["empty", batch([], [], [])], ["more targets than calls", batch([USDC, USDC], [0n, 0n], [pay])], ["more calls than targets", batch([USDC], [0n], [pay, pay])], ["values missing for some", batch([USDC, USDC], [0n], [pay, pay])], ["too many values", batch([USDC], [0n, 1n], [pay])]] as const) refuses(`evm batch: ${name}`, () => evm(b), /malformed batch/);
equal("evm batch of tuples", brief(evm(self(E3, [[{ target: SHOP, value: 2n, data: "0x" }]]))), [["eth_transfer", SHOP, "native", 2n]]);
refuses("evm empty batch of tuples", () => evm(self(E3, [[]])), /empty batch/);
const mode = (head: string) => head + "0".repeat(66 - head.length), calls = (cs: any[]) => encodeAbiParameters(parseAbiParameters("(address to, uint256 value, bytes data)[]"), [cs]);
const toShop = [{ to: SHOP, value: 1n, data: "0x" }];
equal("evm ERC-7821", brief(evm(self(E4, [mode("0x01"), calls(toShop)]))), [["eth_transfer", SHOP, "native", 1n]]);
refuses("evm ERC-7821 in another mode", () => evm(self(E4, [mode("0x0101"), calls(toShop)])), /unsupported ERC-7821/);
refuses("evm ERC-7821 that does not decode", () => evm(self(E4, [mode("0x01"), "0x1234"])), /could not be decoded/);
refuses("evm ERC-7821 with no calls", () => evm(self(E4, [mode("0x01"), calls([])])), /empty batch/);
equal("evm ERC-7821, address zero is the account", brief(evm(self(E4, [mode("0x01"), calls([{ to: ZERO, value: 0n, data: "0xdeadbeef" }])]))), [["set_authority", "self-call:0xdeadbeef", "account", 0n]]);
// the same functions on any other contract are not the wallet's: nothing inside them is taken at face value
for (const [name, data] of [["execute", enc(E1, [SHOP, 1n, "0x"])], ["executeBatch", enc(E2, [[SHOP], [1n], ["0x"]])], ["executeBatch of tuples", enc(E3, [[{ target: SHOP, value: 1n, data: "0x" }]])], ["ERC-7821", enc(E4, [mode("0x01"), calls(toShop)])]] as const) equal(`evm ${name} on another contract`, brief(evm({ to: DAPP, data })), [call(DAPP)]);
const MC = "function multicall(bytes[] data)", AG = "function aggregate3((address target, bool allowFailure, bytes callData)[] calls)";
equal("evm multicall on a contract counts as a call to it as well", brief(evm({ to: USDC, data: enc(MC, [[pay]]) })), [call(USDC), ["erc20_transfer", SHOP, USDC, 5n]]);
equal("evm empty multicall", brief(evm({ to: DAPP, data: enc(MC, [[]]) })), [call(DAPP)]);
refuses("evm empty router multicall", () => evm({ to: ROUTER, data: enc(MC, [[]]) }), /not a swap/);
equal("evm aggregate3", brief(evm({ to: DAPP, data: enc(AG, [[{ target: USDC, allowFailure: false, callData: pay }]]) })), [call(DAPP), ["erc20_transfer", SHOP, USDC, 5n]]);

// swaps
const V2 = "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)", TE = V2.replace("TokensForTokens", "TokensForETH"), ET = "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline)";
const V3 = "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)", V3D = V3.replace("recipient,", "recipient, uint256 deadline,");
const v3 = (o: any = {}, f = V3) => enc(f, [{ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient: ME, deadline: 1n, amountIn: 100n, amountOutMinimum: 1000n, sqrtPriceLimitX96: 0n, ...o }]);
const r = (data: string, value = 0n, o = {}) => evm({ to: ROUTER, data, value }, o), slip = (xs: any[]) => xs.map(x => [x.kind, x.asset, x.amount, x.slippageBps]);
equal("evm v2 swap", slip(r(enc(V2, [100n, 1000n, [USDC, WETH], ME, 1n]))), [["swap", USDC, 100n, 0]]);
equal("evm v2 swap for ETH", slip(r(enc(TE, [100n, 990n, [USDC, WETH], ME, 1n]))), [["swap", USDC, 100n, 100]]);
equal("evm v2 swap of ETH", slip(r(enc(ET, [1001n, [WETH, USDC], ME, 1n]), 7n)), [["swap", "native", 7n, 0]]);
equal("evm slippage is rounded up", slip(r(enc(V2, [100n, 2n, [USDC, WETH], ME, 1n]), 0n, { quoteOut: () => 3n })), [["swap", USDC, 100n, 3334]]);
equal("evm no minimum output", slip(r(enc(V2, [100n, 0n, [USDC, WETH], ME, 1n]), 0n, { quoteOut: undefined })), [["swap", USDC, 100n, 10000]]);
for (const q of [undefined, () => undefined, () => 0n, () => -1n]) refuses("evm no usable quote", () => r(enc(V2, [100n, 5n, [USDC, WETH], ME, 1n]), 0n, { quoteOut: q }), /no trusted quote/);
for (const path of [[], [USDC]]) {
  refuses("evm path too short", () => r(enc(V2, [1n, 1n, path, ME, 1n])), /bad swap path/);
  refuses("evm ETH path too short", () => r(enc(ET, [1n, path, ME, 1n]), 1n), /bad swap path/);
}
refuses("evm swap of a token of unknown balance", () => r(enc(V2, [1n, 1n, [DAPP, WETH], ME, 1n])), /balance of token .* is unknown/);
refuses("evm ETH attached to a token swap", () => r(enc(V2, [100n, 1000n, [USDC, WETH], ME, 1n]), 1n), /not a payee/);
for (const [f, name] of [[V2, "v2"], [TE, "v2 for ETH"]] as const) equal(`evm ${name} on an unlisted router`, brief(evm({ to: DAPP, value: 1n, data: enc(f, [1n, 1n, [USDC, WETH], ME, 1n]) })), [call(DAPP, 1n)]);
equal("evm v3 on an unlisted router", brief(evm({ to: DAPP, value: 1n, data: v3() })), [call(DAPP, 1n)]);
equal("evm v3 with a deadline", slip(r(v3({}, V3D))), [["swap", USDC, 100n, 0]]);
const ONE = "0x" + "0".repeat(39) + "1";
equal("evm router02 shorthand for the sender", brief(r(v3({ recipient: ONE }))), [["swap", ROUTER, USDC, 100n]]);
equal("evm the old router has no such shorthand", brief(r(v3({ recipient: ONE }, V3D)))[0], ["erc20_transfer", ONE, USDC, 100n]);
equal("evm v3 swap of WETH without ETH", slip(r(v3({ tokenIn: WETH, tokenOut: USDC }))), [["swap", WETH, 100n, 0]]);
equal("evm v3 swap of no WETH without ETH", slip(r(v3({ tokenIn: WETH, tokenOut: USDC, amountIn: 0n }))), [["swap", WETH, 0n, 0]]);
equal("evm v3 swap of ETH", slip(r(v3({ tokenIn: WETH, tokenOut: USDC }), 100n)), [["swap", "native", 100n, 0]]);

// tokens
equal("evm wrap the whole balance", evm({ to: WETH, value: 1000n, data: "0xd0e30db0" }).length, 0);
refuses("evm wrap more", () => evm({ to: WETH, value: 1001n, data: "0xd0e30db0" }), /wraps more/);
const M1 = "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)", MB = "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)";
equal("evm ERC-1155", brief(evm({ to: NFT, data: enc(M1, [ME, SHOP, 7n, 2n, "0x"]) })), [["erc20_transfer", SHOP, `nft:${NFT}:7`, 1n]]);
refuses("evm ERC-1155 of an unknown collection", () => evm({ to: DAPP, data: enc(M1, [ME, SHOP, 7n, 2n, "0x"]) }), /not listed in nfts/);
equal("evm ERC-1155 batch", brief(evm({ to: NFT, data: enc(MB, [ME, SHOP, [7n, 8n], [1n, 1n], "0x"]) })), [["erc20_transfer", SHOP, `nft:${NFT}:7`, 1n], ["erc20_transfer", SHOP, `nft:${NFT}:8`, 1n]]);
refuses("evm ERC-1155 batch of an unknown collection", () => evm({ to: DAPP, data: enc(MB, [ME, SHOP, [7n], [1n], "0x"]) }), /not listed in nfts/);
equal("evm empty ERC-1155 batch", brief(evm({ to: NFT, data: enc(MB, [ME, SHOP, [], [], "0x"]) })), [call(NFT)]);
const big = 1n << 95n, grant = (n: bigint, held: bigint) => evm({ to: USDC, data: erc("approve", [SHOP, n]) }, { tokenBalances: { [USDC]: held } })[0].unlimited;
equal("evm approval: balance, above it, beyond any real balance", [grant(1000n, 1000n), grant(1001n, 1000n), grant(big, big * 2n), grant(big - 1n, big * 2n)], [false, true, true, false]);
const z = "0x" + "00".repeat(32), P = "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)", PD = "function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)";
const PT = "function transferFrom(address from, address to, uint160 amount, address token)";
equal("evm permit call", brief(evm({ to: USDC, data: enc(P, [ME, SHOP, 5n, 1n, 27, z, z]) })), [["approve", SHOP, USDC, 5n]]);
equal("evm DAI permit call", evm({ to: USDC, data: enc(PD, [ME, SHOP, 0n, 1n, true, 27, z, z]) }).map(x => [x.unlimited, x.revoke]), [[true, false]]);
equal("evm Permit2 transferFrom", brief(evm({ to: PERMIT2, data: enc(PT, [ME, SHOP, 5n, USDC]) })), [["erc20_transfer", SHOP, USDC, 5n]]);
// ETH attached to a call that does not take any travels to the contract, which is a payment of its own
const attached: [string, string, string][] = [
  ["transfer", USDC, pay], ["transferFrom", USDC, erc("transferFrom", [ME, SHOP, 5n])], ["approve", USDC, erc("approve", [SHOP, 5n])],
  ["increaseAllowance", USDC, enc("function increaseAllowance(address spender, uint256 amount)", [SHOP, 5n])], ["decreaseAllowance", USDC, enc("function decreaseAllowance(address spender, uint256 amount)", [SHOP, 5n])],
  ["permit", USDC, enc(P, [ME, SHOP, 5n, 1n, 27, z, z])], ["DAI permit", USDC, enc(PD, [ME, SHOP, 0n, 1n, true, 27, z, z])], ["setApprovalForAll", NFT, enc("function setApprovalForAll(address operator, bool approved)", [SHOP, true])],
  ["ERC-1155", NFT, enc(M1, [ME, SHOP, 7n, 2n, "0x"])], ["ERC-1155 batch", NFT, enc(MB, [ME, SHOP, [7n], [1n], "0x"])],
  ["Permit2 approve", PERMIT2, enc("function approve(address token, address spender, uint160 amount, uint48 expiration)", [USDC, SHOP, 5n, 1])], ["Permit2 transferFrom", PERMIT2, enc(PT, [ME, SHOP, 5n, USDC])],
  ["lockdown", PERMIT2, enc("function lockdown((address token, address spender)[] approvals)", [[{ token: USDC, spender: SHOP }]])], ["withdraw", WETH, enc("function withdraw(uint256 amount)", [5n])]];
for (const [name, to, data] of attached) { evm({ to, data }); refuses(`evm ETH attached to ${name}`, () => evm({ to, data, value: 1n }), /not a payee/); }
for (const [name, sig, args] of [["transferOwnership", "function transferOwnership(address newOwner)", [SHOP]], ["grantRole", "function grantRole(bytes32 role, address account)", [z, SHOP]], ["upgradeTo", "function upgradeTo(address impl)", [SHOP]]] as const) equal(`evm ETH attached to ${name}`, brief(evm({ to: DAPP, value: 1n, data: enc(sig, args as any) }))[0], ["eth_transfer", DAPP, "native", 1n]);

// typed data
const f = (s: string) => s.split(",").map(x => ({ name: x.split(":")[0], type: x.split(":")[1] }));
const T: any = { Permit: f("owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256"), PermitSingle: f("details:PermitDetails,spender:address,sigDeadline:uint256"), PermitBatch: f("details:PermitDetails[],spender:address,sigDeadline:uint256"), PermitDetails: f("token:address,amount:uint160,expiration:uint48,nonce:uint48"),
  PermitBatchTransferFrom: f("permitted:TokenPermissions[],spender:address,nonce:uint256,deadline:uint256"), TokenPermissions: f("token:address,amount:uint256"), ReceiveWithAuthorization: f("from:address,to:address,value:uint256,validAfter:uint256,validBefore:uint256,nonce:bytes32") };
const domain = { verifyingContract: USDC, chainId: 1 }, permit = { owner: ME, spender: SHOP, value: 5n, nonce: 0n, deadline: 1n }, det = { token: USDC, amount: 5n, expiration: 1n, nonce: 0n };
const td = (primaryType: string, message: any, types: any = T, d: any = domain, o = {}) => evmTypedDataToProposedTxs({ primaryType, message, types, domain: d }, ctx(o));
equal("712 permit", brief(td("Permit", permit)), [["sign_permit", SHOP, USDC, 5n]]);
equal("712 chainId as bigint", td("Permit", permit, T, { ...domain, chainId: 1n }).length, 1);
equal("712 no chainId", td("Permit", permit, T, { verifyingContract: USDC }).length, 1);
equal("712 PermitSingle", brief(td("PermitSingle", { details: det, spender: SHOP, sigDeadline: 1n })), [["sign_permit", SHOP, USDC, 5n]]);
equal("712 PermitBatch", brief(td("PermitBatch", { details: [det, { ...det, token: WETH }], spender: SHOP, sigDeadline: 1n })), [["sign_permit", SHOP, USDC, 5n], ["sign_permit", SHOP, WETH, 5n]]);
equal("712 PermitBatchTransferFrom", brief(td("PermitBatchTransferFrom", { permitted: [{ token: USDC, amount: 5n }], spender: SHOP, nonce: 0n, deadline: 1n })), [["sign_permit", SHOP, USDC, 5n]]);
equal("712 ReceiveWithAuthorization", brief(td("ReceiveWithAuthorization", { from: ME, to: SHOP, value: 5n, validAfter: 0n, validBefore: 1n, nonce: z })), [["erc20_transfer", SHOP, USDC, 5n]]);
equal("712 unknown structure", brief(td("Order", { a: 1 }, { Order: f("a:uint256") })), [["sign_hash", USDC, "signature", 0n]]);
equal("712 a type named like a built-in property", td("constructor", {}, {}).map(x => x.kind), ["sign_hash"]);
equal("712 unknown token counts as unlimited", td("Permit", permit, T, { verifyingContract: DAPP, chainId: 1 })[0].unlimited, true);
for (const [name, types] of [["no types", null], ["no such type", {}], ["a type that is not a list", { Permit: "x" }]] as const) refuses(`712 ${name}`, () => td("Permit", permit, types), /does not declare type Permit/);
refuses("712 nested type missing", () => td("PermitSingle", { details: det, spender: SHOP, sigDeadline: 1n }, { PermitSingle: T.PermitSingle }), /does not declare type PermitDetails/);
refuses("712 another layout", () => td("Permit", permit, { Permit: f("owner:address,spender:address,value:uint256,nonce:uint256") }), /not declared in its standard form/);
for (const d of [undefined, null, 5]) refuses(`712 nested value ${d}`, () => td("PermitSingle", { details: d, spender: SHOP, sigDeadline: 1n }), /details is not an object/);
refuses("712 empty batch", () => td("PermitBatch", { details: [], spender: SHOP, sigDeadline: 1n }), /empty permit batch/);
refuses("712 batch that is not a list", () => td("PermitBatch", { details: det, spender: SHOP, sigDeadline: 1n }), /empty permit batch/);
refuses("712 chainId as text", () => td("Permit", permit, T, { ...domain, chainId: "1" }), /number or bigint/);
const c = { allowlist: new Set([SHOP]), maxFractionBps: 5000 };
check("712 a message holding a function", inspectEvmTypedData({ primaryType: "Permit", message: { ...permit, toJSON: () => 1 }, types: T, domain }, ctx(), c), false, /could not decode/);
{ const s = newState(0n); inspectEvmTx({ to: SHOP, value: 1n, gas: 10n, gasPrice: 2n }, ctx(), c, s); equal("evm fees are charged per chain", [...s.fees!], [["evm:1", { peak: 1000n, used: 20n }]]); }

// ---------------------------------------------------------------- Solana
const W = Keypair.generate().publicKey, shopK = Keypair.generate().publicKey, evil = Keypair.generate().publicKey, mint = Keypair.generate().publicKey, me = W.toBase58(), sh = shopK.toBase58(), HASH = Keypair.generate().publicKey.toBase58();
const mine = spl.getAssociatedTokenAddressSync(mint, W), theirs = spl.getAssociatedTokenAddressSync(mint, shopK), K = (p: PublicKey) => p.toBase58(), RENT = 2_039_280n;
const ser = (...ixs: TransactionInstruction[]) => new Transaction({ feePayer: W, recentBlockhash: HASH } as any).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false });
const sc = (o: Partial<SolanaContext> = {}): SolanaContext => ({ wallet: me, provenance: "user", solBalance: 1000n, tokenAccounts: { [K(mine)]: { owner: me, mint: K(mint), amount: 100n }, [K(theirs)]: { owner: sh, mint: K(mint) } }, ...o });
const sol = (ixs: TransactionInstruction[], o = {}) => solanaToProposedTxs(ser(...ixs), sc(o)), tr = (to: PublicKey, n = 5) => SystemProgram.transfer({ fromPubkey: W, toPubkey: to, lamports: n });
const raw = (programId: PublicKey, keys: PublicKey[], data: number[]) => new TransactionInstruction({ programId, keys: keys.map(pubkey => ({ pubkey, isSigner: pubkey.equals(W), isWritable: true })), data: Buffer.from(data) });
const tok = (keys: PublicKey[], data: number[]) => raw(spl.TOKEN_PROGRAM_ID, keys, data), u64 = (n: number) => [...Buffer.from(new BigUint64Array([BigInt(n)]).buffer)];

// bytes
const good = Uint8Array.from(ser(tr(shopK))), patch = (at: number, v: number) => { const b = good.slice(); b[at] = v; return b; }, parse = (b: Uint8Array | string, t = {}) => () => parseSolanaTransaction(b, t);
equal("sol base58", [base58(new Uint8Array([0, 0, 1])), base58(W.toBytes())], ["112", me]);
refuses("sol not base64", parse("not base64!"), /not base64/);
refuses("sol empty", parse(""), /not base64/);
refuses("sol no bytes", parse(new Uint8Array()), /truncated transaction/);
for (let i = 1; i < good.length; i++) refuses(`sol cut to ${i} bytes`, parse(good.slice(0, i)), /truncated transaction/);
refuses("sol trailing byte", parse(Uint8Array.from([...good, 0])), /trailing bytes/);
refuses("sol signature count and header disagree", parse(patch(65, 2)), /does not match the message/);
refuses("sol length written in four bytes", parse(new Uint8Array([0x80, 0x80, 0x80, 1, ...good])), /bad compact-u16/);
refuses("sol small length padded to four bytes", parse(Uint8Array.from([...good.slice(0, 68), 0x80 | good[68], 0x80, 0x80, 0, ...good.slice(69)])), /bad compact-u16/);
refuses("sol length above 65535", parse(new Uint8Array([0xff, 0xff, 0x04, ...good])), /bad compact-u16/);
refuses("sol largest length", parse(new Uint8Array([0xff, 0xff, 0x03, ...good])), /truncated transaction/);
const many = (n: number) => Uint8Array.from([n, ...new Uint8Array(64 * n), n, 0, 0, 1, ...W.toBytes(), ...new Uint8Array(32), 0]);
refuses("sol more signers than keys", parse(many(2)), /bad message header/);
equal("sol as many signers as keys", parseSolanaTransaction(many(1)).signers, [me]);
const ixAt = 65 + 3 + 1 + 3 * 32 + 32 + 1;                        // the first instruction: program index, accounts, data
refuses("sol program index out of range", parse(patch(ixAt, 3)), /account index out of range/);
refuses("sol account index out of range", parse(patch(ixAt + 2, 3)), /account index out of range/);
equal("sol where the message starts", [parseSolanaTransaction(good).sigStart, parseSolanaTransaction(good).message], [1, 65]);
const tableKey = Keypair.generate().publicKey, lut = new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [evil, shopK] } });
const v0 = new VersionedTransaction(new TransactionMessage({ payerKey: W, recentBlockhash: HASH, instructions: [tr(shopK)] }).compileToV0Message([lut])).serialize();
refuses("sol table not resolved", parse(v0), /was not resolved/);
refuses("sol table too short", parse(v0, { [K(tableKey)]: [K(evil)] }), /out of range/);
equal("sol table", parseSolanaTransaction(v0, { [K(tableKey)]: [K(evil), sh] }).instructions[0].accounts, [me, sh]);
{ const b = Uint8Array.from(v0); equal("sol version byte", b[65], 0x80); b[65] = 0x81; refuses("sol unknown version", parse(b), /unsupported transaction version/); }
// version 1 (SIMD-0385), assembled by hand
const v1 = (o: any = {}) => {
  const { mask = 0, signers = 1, prog = 2, accs = [0, 1], cfg = [], tail = [], keys = [W, shopK, SystemProgram.programId] } = o, data = [2, 0, 0, 0, ...u64(5)];
  return Uint8Array.from([129, signers, 0, 1, mask, 0, 0, 0, ...new Uint8Array(32), 1, keys.length, ...keys.flatMap((k: PublicKey) => [...k.toBytes()]), ...cfg, prog, accs.length, data.length, 0, ...accs, ...data, ...new Uint8Array(64 * signers), ...tail]);
};
equal("sol v1", brief(solanaToProposedTxs(v1(), sc())), [["spl_transfer", sh, "SOL", 5n]]);
equal("sol v1 with every config field", parseSolanaTransaction(v1({ mask: 31, cfg: [...u64(77), ...new Uint8Array(12)] })).priorityFee, 77n);
for (const mask of [1, 2]) refuses(`sol v1 half a priority fee (${mask})`, parse(v1({ mask, cfg: new Uint8Array(8) })), /malformed v1 priority fee/);
refuses("sol v1 unknown config field", parse(v1({ mask: 32 })), /unknown v1/);
refuses("sol v1 no signers", parse(v1({ signers: 0 })), /bad message header/);
refuses("sol v1 too many signers", parse(v1({ signers: 4 })), /bad message header/);
equal("sol v1 every key signs", parseSolanaTransaction(v1({ signers: 3 })).signers.length, 3);
refuses("sol v1 program out of range", parse(v1({ prog: 3 })), /index out of range/);
refuses("sol v1 account out of range", parse(v1({ accs: [0, 3] })), /index out of range/);
refuses("sol v1 trailing byte", parse(v1({ tail: [0] })), /trailing bytes/);

// fees
const price = (n: number) => ComputeBudgetProgram.setComputeUnitPrice({ microLamports: n }), limit = (n: number) => ComputeBudgetProgram.setComputeUnitLimit({ units: n });
const atCap = (ixs: TransactionInstruction[], fee: bigint) => { sol(ixs, { maxPriorityFeeLamports: fee }); refuses(`sol priority fee of ${fee}`, () => sol(ixs, { maxPriorityFeeLamports: fee - 1n }), new RegExp(`priority fee of ${fee} lamports exceeds`)); };
atCap([price(1_000_000), limit(300), tr(shopK)], 300n);
atCap([price(1), limit(300), tr(shopK)], 1n);
atCap([price(1_000_000), tr(shopK)], 200_000n);
atCap([price(1_000_000), tr(shopK), tr(shopK)], 400_000n);
for (const n of [7, 8]) atCap([price(1_000_000), ...Array.from({ length: n }, () => tr(shopK))], 1_400_000n);
atCap([price(1_000_000), limit(300), ComputeBudgetProgram.requestHeapFrame({ bytes: 1024 }), tr(shopK)], 300n);
refuses("sol default priority fee cap", () => sol([price(50_000_001), limit(200_000), tr(shopK)]), /exceeds the fee cap/);
equal("sol default priority fee cap, at it", sol([price(50_000_000), limit(200_000), tr(shopK)]).length, 1);
{ const s = newState(0n), k = { allowlist: new Set([sh]), maxFractionBps: 5000 }, co = new Transaction({ feePayer: shopK, recentBlockhash: HASH } as any).add(tr(shopK)).serialize({ requireAllSignatures: false });
  inspectSolanaTx(co, sc({ solBalance: 10n ** 6n }), k, s); equal("sol another payer's fee is not the wallet's", s.fees?.size ?? 0, 0);
  inspectSolanaTx(ser(tr(shopK, 6)), sc({ solBalance: 10n ** 6n }), k, s); equal("sol base fee", s.fees!.get("solana")!.used, 5000n); }

// system program
equal("sol memo", sol([raw(new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), [W], [104])]).length, 0);
equal("sol to itself", sol([tr(W)]).length, 0);
refuses("sol short instruction", () => sol([raw(SystemProgram.programId, [W, shopK], [2, 0, 0, 0, 5])]), /truncated instruction data/);
refuses("sol missing account", () => sol([raw(SystemProgram.programId, [W], [2, 0, 0, 0, ...u64(5)])]), /missing accounts/);
refuses("sol unsupported system instruction", () => sol([raw(SystemProgram.programId, [W], [8, 0, 0, 0, ...u64(5)])]), /unsupported system instruction/);
const base = { fromPubkey: W, newAccountPubkey: shopK, lamports: 9, space: 0, programId: evil };
equal("sol create account", brief(sol([SystemProgram.createAccount(base)])), [["spl_transfer", sh, "SOL", 9n]]);
equal("sol create account with seed", brief(sol([SystemProgram.createAccountWithSeed({ ...base, basePubkey: W, seed: "abc" })])), [["spl_transfer", sh, "SOL", 9n]]);
equal("sol transfer with seed", brief(sol([SystemProgram.transfer({ fromPubkey: W, basePubkey: W, toPubkey: shopK, lamports: 9n, seed: "abc", programId: evil })])), [["spl_transfer", sh, "SOL", 9n]]);
equal("sol nonce withdraw", brief(sol([SystemProgram.nonceWithdraw({ noncePubkey: evil, authorizedPubkey: W, toPubkey: shopK, lamports: 9 })])), [["spl_transfer", sh, "SOL", 9n]]);
equal("sol nonce authorize", brief(sol([SystemProgram.nonceAuthorize({ noncePubkey: evil, authorizedPubkey: W, newAuthorizedPubkey: shopK })])), [["set_authority", sh, "nonce", 0n]]);

// associated accounts
const freshMint = Keypair.generate().publicKey, ata = (o: PublicKey, payer = W) => spl.createAssociatedTokenAccountInstruction(payer, spl.getAssociatedTokenAddressSync(freshMint, o), o, freshMint), ATA = spl.ASSOCIATED_TOKEN_PROGRAM_ID;
equal("sol account created for someone else", brief(sol([ata(shopK)])), [["spl_transfer", sh, "SOL", RENT]]);
{ const a22 = (o: PublicKey) => spl.createAssociatedTokenAccountInstruction(W, spl.getAssociatedTokenAddressSync(freshMint, o, false, spl.TOKEN_2022_PROGRAM_ID), o, freshMint, spl.TOKEN_2022_PROGRAM_ID);
  equal("sol Token-2022 accounts may cost more", brief(sol([a22(shopK)])), [["spl_transfer", sh, "SOL", 2_700_000n]]);
  equal("sol closing someone else's returns more", sol([spl.createCloseAccountInstruction(theirs, shopK, W, [], spl.TOKEN_2022_PROGRAM_ID)])[0].amount, 2_700_000n); }
equal("sol old form without data", brief(sol([raw(ATA, [W, theirs, shopK, freshMint], [])], { tokenAccounts: {} })), [["spl_transfer", sh, "SOL", RENT]]);
equal("sol own account", sol([ata(W)]).length, 0);
equal("sol account another signer pays for", sol([ata(shopK, evil)]).length, 0);
refuses("sol recover nested", () => sol([raw(ATA, [W, theirs, shopK, freshMint], [2])]), /unsupported associated-token/);
{ const fresh = spl.getAssociatedTokenAddressSync(freshMint, W), out = spl.createTransferInstruction(fresh, theirs, W, 1), bal = (ix: TransactionInstruction) => () => sol([ix, out]);
  refuses("sol a new account is empty", bal(ata(W)), /exceeds balance 0/);
  refuses("sol an existing one of unknown size counts as empty", bal(spl.createAssociatedTokenAccountIdempotentInstruction(W, fresh, W, freshMint)), /exceeds balance 0/);
  refuses("sol recover nested does not resolve an account", () => sol([out, raw(ATA, [W, fresh, W, freshMint], [2])]), /was not resolved/);
  refuses("sol nor does another program", () => sol([raw(evil, [W, fresh, W, freshMint], [0]), out]), /was not resolved/); }

// tokens
equal("sol token payment", brief(sol([spl.createTransferInstruction(mine, theirs, W, 7)])), [["spl_transfer", sh, K(mint), 7n]]);
equal("sol token payment to an account nobody resolved names the account", sol([spl.createTransferInstruction(mine, evil, W, 7)])[0].to, K(evil));
refuses("sol token from an unknown account", () => sol([spl.createTransferInstruction(evil, theirs, W, 7)]), /was not resolved/);
refuses("sol checked transfer naming another mint", () => sol([spl.createTransferCheckedInstruction(mine, evil, theirs, W, 7, 6)]), /mint does not match/);
equal("sol transfer with fee", brief(sol([spl.createTransferCheckedWithFeeInstruction(mine, mint, theirs, W, 7n, 6, 1n, [], spl.TOKEN_2022_PROGRAM_ID)])), [["spl_transfer", sh, K(mint), 7n]]);
refuses("sol other fee instructions", () => sol([tok([mine, mint, theirs, W], [26, 0, ...u64(7), 6])]), /unsupported token instruction 26/);
refuses("sol unsupported token instruction", () => sol([tok([mine], [7, ...u64(7)])]), /unsupported token instruction 7/);
for (const d of [17, 22]) equal(`sol harmless token instruction ${d}`, sol([tok([mine], [d])]).length, 0);
// 0.4.2: InitializeAccount sets an owner the decoder now follows, so a truncated one is refused (on chain it would fail)
for (const d of [1, 16, 18]) equal(`sol truncated InitializeAccount ${d} is refused`, (() => { try { sol([tok([mine], [d])]); return "allowed"; } catch (e) { return "refused"; } })(), "refused");
equal("sol burn", brief(sol([spl.createBurnCheckedInstruction(mine, mint, W, 7, 6)])), [["spl_transfer", "burn:" + K(mint), K(mint), 7n]]);
equal("sol authority removed", brief(sol([spl.createSetAuthorityInstruction(mine, W, spl.AuthorityType.CloseAccount, null)])), [["set_authority", "none", K(mint), 0n]]);
const close = (a: PublicKey, to: PublicKey) => spl.createCloseAccountInstruction(a, to, W), wsol = spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT, W), w = (amount?: bigint) => ({ tokenAccounts: { [K(wsol)]: { owner: me, mint: K(spl.NATIVE_MINT), amount, lamports: amount == null ? undefined : RENT + amount } } });
equal("sol close an unknown account to oneself", sol([close(evil, W)]).length, 0);
refuses("sol close an unknown account to someone", () => sol([close(evil, shopK)]), /was not resolved/);
refuses("sol close wSOL of unknown size", () => sol([close(wsol, shopK)], w()), /was not resolved/);
equal("sol close an ordinary account of unknown size", sol([close(theirs, evil)]).map(x => [x.to, x.amount, x.balance]), [[K(evil), RENT, 1000n]]);
refuses("sol close one's own account of unknown SOL to someone", () => sol([close(mine, shopK)]), /SOL in token account .* is unknown/);
equal("sol close wSOL", sol([close(wsol, shopK)], w(50n)).map(x => [x.to, x.amount]), [[sh, RENT + 50n]]);
equal("sol wrap the whole balance", sol([tr(wsol, 1000)], w(0n)).length, 0);
refuses("sol wrap more", () => sol([tr(wsol, 1001)], w(0n)), /wraps more/);
equal("sol delegate all", sol([spl.createApproveInstruction(mine, shopK, W, 100)]).map(x => x.kind), ["spl_delegate"]);
refuses("sol delegate more", () => sol([spl.createApproveInstruction(mine, shopK, W, 101)]), /exceeds the known balance/);
refuses("sol maximum amount", () => sol([spl.createTransferInstruction(mine, theirs, W, (1n << 64n) - 1n)]), /amount 18446744073709551615 exceeds balance 100 /);
refuses("sol wallet does not sign", () => solanaToProposedTxs(ser(tr(shopK)), sc({ wallet: sh })), /not a signer/);

finish();
