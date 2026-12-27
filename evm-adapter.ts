// EVM decoder for Burnrate Shield: raw transaction / EIP-712 typed data -> ProposedTx[].
// The `kind`, recipient and amount are DERIVED from the transaction request, never taken from the agent's description.
// Sign exactly the object that was inspected.
// Principle: anything that cannot be decoded with certainty is refused or handed to the core as a `contract_call`.
//
// What the integrator must supply from a source the agent cannot edit (EvmContext): the wallet address, balances
// read from an RPC, where the instruction came from (`provenance`), and the routers the owner uses.
// An OMITTED provenance is treated as untrusted here (the core library treats it as owner-authored).
import { decodeAbiParameters, decodeFunctionData, isAddress, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from "viem";
import { inspectAll, UNLABELLED, type AssetNames, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { EXECUTE, readUniversalRouter } from "./universal-router.js";

type Num = bigint | string | number;
export interface EvmTx {
  to?: string | null;
  value?: bigint | string | number;
  data?: string; input?: string;            // `input` is the JSON-RPC name of `data`; if both are set they must match
  chainId?: Num;
  account?: string | { address: string }; chain?: { id: number } | null;   // viem request fields, checked against the context
  // Fee fields: give none (the wallet fills them in) or both a gas limit and a maximum price.
  gas?: Num; gasLimit?: Num; maxFeePerGas?: Num; maxPriorityFeePerGas?: Num; gasPrice?: Num;
  from?: string; nonce?: Num; type?: Num; accessList?: unknown;
  authorizationList?: { address?: string; contractAddress?: string; chainId?: Num }[];   // EIP-7702
}
export interface EvmTypedData { domain: any; types?: any; primaryType: string; message: any; }

export interface EvmContext {
  wallet: string;
  provenance?: string;                      // omitted = untrusted
  nativeBalance: bigint;
  tokenBalances?: Record<string, bigint>;   // ERC-20 address -> balance. A token absent here is UNKNOWN, not zero-risk
  nfts?: string[];                          // collections (ERC-721/1155) the wallet holds
  contracts?: string[];                     // allowlisted contracts the owner also trusts with calls this decoder cannot read
  routers?: string[];                       // DEX routers the OWNER chose; calls must decode to a known swap
  wrappedNative?: string;                   // the chain's WETH; deposit/withdraw on it only change the form of the wallet's own funds
  swapTokens?: string[];                    // tokens the OWNER agrees to receive from a swap; any other output is refused
  quoteOut?: (tokenIn: string, tokenOut: string, amountIn: bigint) => bigint | undefined;  // trusted market quote
  chainId?: number;
  maxSessionFee?: bigint;                   // cap on the fees of all transactions in one state, default 20% of the native balance
  witnessSpenders?: string[];               // spenders allowed to receive Permit2 signatures with a witness, which is NOT decoded
  maxFee?: bigint;                          // cap on gas * gasPrice, default 0.05 native
}

class Refuse extends Error {}
const UNLIMITED = 1n << 95n;                // above any real balance; catches 2^256-2 style "almost max" approvals
const PERMIT2 = "0x000000000022d473030f116ddee9f6b43ac78ba3";
const ZERO = "0x" + "0".repeat(40);
const MSG_SENDER = "0x" + "0".repeat(39) + "1";   // SwapRouter02 sentinel for msg.sender
const ADDRESS_THIS = "0x" + "0".repeat(39) + "2"; // SwapRouter02 sentinel for the router itself (the old SwapRouter uses zero)
const MAX_DEPTH = 4;

// Approving more than the wallet holds hands over everything it has plus whatever arrives later.
const overApproval = (amount: bigint, balance: bigint) => amount >= UNLIMITED || amount > balance;

const addr = (v: unknown, what = "address"): string => {
  const s = String(v ?? "");
  if (!isAddress(s, { strict: false })) throw new Refuse(`invalid ${what}`);
  return s.toLowerCase();
};

const ABI = parseAbi([
  "function transfer(address to, uint256 amount)",
  "function transferFrom(address from, address to, uint256 amount)",
  "function approve(address spender, uint256 amount)",
  "function increaseAllowance(address spender, uint256 amount)",
  "function increaseApproval(address spender, uint256 amount)",
  "function decreaseAllowance(address spender, uint256 amount)",
  "function setApprovalForAll(address operator, bool approved)",
  "function safeTransferFrom(address from, address to, uint256 id)",
  "function safeTransferFrom(address from, address to, uint256 id, bytes data)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes data)",
  "function safeBatchTransferFrom(address from, address to, uint256[] ids, uint256[] amounts, bytes data)",
  "function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)",
  "function permit(address holder, address spender, uint256 nonce, uint256 expiry, bool allowed, uint8 v, bytes32 r, bytes32 s)",
  // Permit2
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function transferFrom(address from, address to, uint160 amount, address token)",
  "function lockdown((address token, address spender)[] approvals)",
  // control of a contract the wallet owns
  "function transferOwnership(address newOwner)",
  "function grantRole(bytes32 role, address account)",
  "function changeAdmin(address newAdmin)",
  "function upgradeTo(address impl)",
  "function upgradeToAndCall(address impl, bytes data)",
  // batching
  "function deposit()",
  "function withdraw(uint256 amount)",
  "function multicall(bytes[] data)",
  "function multicall(uint256 deadline, bytes[] data)",
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls)",
  // smart-account self execution
  "function execute(address target, uint256 value, bytes data)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] datas)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
  "function execute(bytes32 mode, bytes executionData)",
  // swaps
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)",
  // 0.3.2: V3 multi-hop and exact-output swaps, V2 exact-output and fee-on-transfer swaps, and the router's own payouts
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum) p)",
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) p)",
  "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) p)",
  "function exactOutputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountOut, uint256 amountInMaximum, uint160 sqrtPriceLimitX96) p)",
  "function exactOutput((bytes path, address recipient, uint256 deadline, uint256 amountOut, uint256 amountInMaximum) p)",
  "function exactOutput((bytes path, address recipient, uint256 amountOut, uint256 amountInMaximum) p)",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
  "function swapTokensForExactTokens(uint256 amountOut, uint256 amountInMax, address[] path, address to, uint256 deadline)",
  "function swapTokensForExactETH(uint256 amountOut, uint256 amountInMax, address[] path, address to, uint256 deadline)",
  "function swapETHForExactTokens(uint256 amountOut, address[] path, address to, uint256 deadline)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient)",
  "function unwrapWETH9(uint256 amountMinimum)",
  "function sweepToken(address token, uint256 amountMinimum, address recipient)",
  "function sweepToken(address token, uint256 amountMinimum)",
  "function refundETH()",
  // ERC20Votes: moves voting power, not tokens
  "function delegate(address delegatee)",
]);
const BY_SELECTOR = new Map(ABI.map(f => [toFunctionSelector(f), f] as const));
const sig = (f: any) => `${f.name}(${f.inputs.map((i: any) => i.type).join(",")})`;

// A field this decoder ignores may still be honoured by the signer, so only known fields on a plain object pass.
const TX_FIELDS = new Set<PropertyKey>(["to", "value", "data", "input", "chainId", "gas", "gasLimit", "maxFeePerGas",
  "maxPriorityFeePerGas", "gasPrice", "authorizationList", "from", "nonce", "type", "accessList", "account", "chain"]);
function checkedTx(raw: EvmTx): EvmTx {
  const proto = raw && typeof raw === "object" ? Object.getPrototypeOf(raw) : undefined;
  if (proto !== null && proto !== Object.prototype) throw new Refuse("transaction must be a plain object");
  const tx: any = {};
  for (const k of Reflect.ownKeys(raw)) {               // every field is read exactly once
    const v = (raw as any)[k];
    if (v == null) continue;
    if (!TX_FIELDS.has(k)) throw new Refuse(`unknown transaction field '${String(k)}'`);
    tx[k] = k === "account" ? (typeof v === "object" ? { address: v.address } : v) : k === "chain" ? { id: v.id } : structuredClone(v);
  }
  return tx;
}
const freeze = <T>(v: T): T => { if (v && typeof v === "object") { Object.values(v).forEach(freeze); Object.freeze(v); } return v; };
const same = (a: any, b: any, what: string, norm: (v: any) => any) => {
  if (a != null && b != null && norm(a) !== norm(b)) throw new Refuse(`${what} disagree`);
  return a ?? b;
};

const MAX_FEE = 50_000_000_000_000_000n;
function checkFee(tx: EvmTx, cap: bigint): bigint {
  const gas = same(tx.gas, tx.gasLimit, "gas and gasLimit", BigInt);
  const prices = [tx.maxFeePerGas, tx.gasPrice].filter(v => v != null).map(v => BigInt(v!));
  if (gas == null && !prices.length && tx.maxPriorityFeePerGas == null) return 0n;   // the wallet sets the fee
  if (gas == null || !prices.length) throw new Refuse("incomplete fee: a gas limit and maxFeePerGas (or gasPrice) are both required");
  const price = prices.reduce((a, b) => a > b ? a : b);
  // a wallet may replace a zero gas limit with its own estimate and keep the price
  if (BigInt(gas) <= 0n || price < 0n) throw new Refuse("the gas limit must be positive and the price not negative");
  if (BigInt(gas) * price > cap) throw new Refuse("network fee exceeds the fee cap");
  return BigInt(gas) * price;
}

export function evmToProposedTxs(raw: EvmTx, ctx: EvmContext): ProposedTx[] {
  const tx = checkedTx(raw);
  const wallet = addr(ctx.wallet, "wallet");
  if (tx.from != null && addr(tx.from, "from") !== wallet) throw new Refuse("transaction is not from this wallet");
  if (tx.account != null && addr(typeof tx.account === "object" ? tx.account.address : tx.account, "account") !== wallet) throw new Refuse("transaction is not from this wallet");
  const chainId = same(tx.chainId, tx.chain?.id, "chainId and chain", BigInt);
  const data = same(tx.data, tx.input, "data and input", v => String(v).toLowerCase());
  if (ctx.chainId != null && chainId != null && BigInt(ctx.chainId) !== BigInt(chainId)) throw new Refuse(`chainId ${chainId} is not the expected ${ctx.chainId}`);
  checkFee(tx, ctx.maxFee ?? MAX_FEE);

  const out: ProposedTx[] = [];
  const base = { provenance: ctx.provenance ?? UNLABELLED };
  for (const a of tx.authorizationList ?? []) {
    // viem names the delegate `address`, older code `contractAddress`: both given and different is ambiguous
    if (a.address != null && a.contractAddress != null && addr(a.address, "7702 delegate") !== addr(a.contractAddress, "7702 delegate")) throw new Refuse("address and contractAddress disagree");
    const to = addr(a.address ?? a.contractAddress, "7702 delegate");
    // chain id 0 makes an authorization valid on EVERY chain
    if (to !== ZERO && a.chainId != null && (BigInt(a.chainId) === 0n || (ctx.chainId != null && BigInt(a.chainId) !== BigInt(ctx.chainId)))) throw new Refuse("the 7702 authorization is not bound to the expected chain");
    out.push(to === ZERO
      ? { kind: "approve", to, asset: "account", amount: 0n, balance: 0n, revoke: true, ...base }   // clears the delegation
      : { kind: "set_code", to, asset: "account", amount: 0n, balance: 0n, ...base });
  }
  decodeCall(out, tx.to, BigInt(tx.value ?? 0), data ?? "0x", wallet, ctx, 0);
  return noInfraPayee(out, ctx);
}

// Routers, Permit2 and token contracts are never payees: what they receive is lost or free for anyone to sweep. Nor can
// they be given control: they have public functions that hand out whatever "they" hold. Holds whatever the owner listed.
function noInfraPayee(actions: ProposedTx[], ctx: EvmContext): ProposedTx[] {
  const infra = new Set([PERMIT2, ...[...(ctx.routers ?? []), ...(ctx.nfts ?? []), ...Object.keys(ctx.tokenBalances ?? {}), ...(ctx.wrappedNative ? [ctx.wrappedNative] : [])].map(x => x.toLowerCase())]);
  for (const a of actions) if (infra.has(a.to)) {
    if (a.kind === "eth_transfer" || a.kind === "erc20_transfer") throw new Refuse(`${a.to} is a router or token contract, not a payee`);
    if (a.kind === "set_code" || a.kind === "set_authority") throw new Refuse(`${a.to} is a router or token contract and must not control an account`);
  }
  return actions;
}

// Swap proceeds a router keeps inside one of its multicalls, until an unwrap or sweep there pays them to the wallet.
type Parked = { action: ProposedTx; tokenIn: string; tokenOut: string; amountIn: bigint; min: bigint };
function decodeCall(out: ProposedTx[], rawTo: string | null | undefined, value: bigint, rawData: string, wallet: string, ctx: EvmContext, depth: number, jar?: Map<string, Parked>): void {
  if (depth > MAX_DEPTH) throw new Refuse("calls nested too deeply");
  if (value < 0n) throw new Refuse("negative value");
  const provenance = ctx.provenance ?? UNLABELLED;
  const native = { asset: "native", balance: ctx.nativeBalance, provenance };
  const data = rawData.toLowerCase() as Hex;
  if (!/^0x([0-9a-f]{2})*$/.test(data)) throw new Refuse("calldata is not valid hex");
  if (rawTo == null || rawTo === "") { out.push({ kind: "contract_call", to: "contract-creation", amount: value, ...native }); return; }
  const target = addr(rawTo, "target");
  const weth = ctx.wrappedNative == null ? undefined : addr(ctx.wrappedNative, "wrapped native token");

  if (data === "0x") {
    // WETH's fallback is deposit(): plain ETH sent to it is wrapped for the sender (2026-12-17 re-score, E4j)
    if (target === weth) { if (value > ctx.nativeBalance) throw new Refuse("wraps more than the native balance"); return; }
    if (target !== wallet) out.push({ kind: "eth_transfer", to: target, amount: value, ...native });
    return;
  }
  const routers = new Set((ctx.routers ?? []).map(r => addr(r, "router")));
  const callable = new Set((ctx.contracts ?? []).map(c => addr(c, "contract")));
  const isRouter = routers.has(target), isSelf = target === wallet;
  const unknown = () => {
    if (isSelf) out.push({ kind: "set_authority", to: "self-call:" + data.slice(0, 10), amount: 0n, ...native, asset: "account" });
    else if (isRouter) throw new Refuse(`router call ${data.slice(0, 10)} is not a swap this decoder understands`);
    // Being an allowed PAYEE does not make an address safe to call (it may be the owner's other wallet), so an
    // undecoded call matches the allowlist only if the owner listed the target in `contracts` as well.
    else out.push({ kind: "contract_call", to: callable.has(target) ? target : "undecoded-call:" + target, amount: value, ...native });
  };
  const abi = BY_SELECTOR.get(data.slice(0, 10) as Hex), universal = isRouter && EXECUTE.has(data.slice(0, 10));
  if (!abi && !universal) return unknown();
  let a: any[] = [];
  if (abi) try { a = (decodeFunctionData({ abi: [abi], data }).args ?? []) as unknown as any[]; }
  catch { throw new Refuse(`calldata does not match ${sig(abi)}`); }

  const balances = new Map(Object.entries(ctx.tokenBalances ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const nfts = new Set((ctx.nfts ?? []).map(n => n.toLowerCase()));
  const tok = (t: string) => ({ asset: t, balance: balances.get(t) ?? 0n, provenance });
  const erc20 = (t: string) => balances.has(t) && !nfts.has(t);
  // attached native value travels to the target on top of whatever the call does
  const attached = () => { if (value > 0n) out.push({ kind: "eth_transfer", to: target, amount: value, ...native }); };
  const pay = (token: string, to: string, amount: bigint) => {
    if (to === wallet) return;                         // to the wallet itself: nothing leaves it (2026-12-27)
    if (nfts.has(token)) out.push({ kind: "erc20_transfer", to, asset: `nft:${token}:${amount}`, amount: 1n, balance: 1n, provenance });
    else if (!erc20(token)) throw new Refuse(`balance of token ${token} is unknown`);
    else out.push({ kind: "erc20_transfer", to, amount, ...tok(token) });
  };
  const grant = (token: string, spender: string, amount: bigint) => {
    if (nfts.has(token)) { out.push({ kind: "approve", to: spender, asset: `nft:${token}:${amount}`, amount: 1n, balance: 1n, provenance }); return; }   // here `amount` is a token id
    // approve(spender, 0) removes an ERC-20 allowance, but on an ERC-721 it GRANTS token id 0. Only a token known
    // to be an ERC-20 may be treated as a revoke.
    out.push({ kind: "approve", to: spender, amount, unlimited: overApproval(amount, tok(token).balance), revoke: amount === 0n && erc20(token), ...tok(token) });
  };
  const judge = (tokenIn: string, tokenOut: string, amountIn: bigint, minOut: bigint): number => {
    const quote = ctx.quoteOut?.(tokenIn, tokenOut === "native" ? weth! : tokenOut, amountIn);
    if (minOut > 0n && (quote == null || quote <= 0n)) throw new Refuse("no trusted quote to judge the swap's minimum output");
    return minOut === 0n ? 10000 : minOut >= quote! ? 0 : Number(((quote! - minOut) * 10000n + quote! - 1n) / quote!);
  };
  // `custody`: the recipient is the router itself. Inside a router multicall the proceeds wait there for an unwrap or sweep
  // to the wallet, which may also raise the minimum; anywhere else they are a payment to the router, which is refused.
  const swap = (tokenIn: string, tokenOut: string, amountIn: bigint, minOut: bigint, recipient: string, custody = false) => {
    if (!isRouter) return unknown();
    const inAsset = tokenIn === "native" ? native : tok(tokenIn);
    if (tokenIn !== "native" && !erc20(tokenIn)) throw new Refuse(`balance of token ${tokenIn} is unknown`);
    // A truthful quote does not help if the output token itself is worthless or attacker-made.
    if (!(ctx.swapTokens ?? []).some(x => addr(x, "swap token") === (tokenOut === "native" ? weth : tokenOut))) throw new Refuse(`swap output token ${tokenOut} is not one the owner approved (swapTokens)`);
    if (custody && jar) {
      if (jar.has(tokenOut)) throw new Refuse(`two swaps leave ${tokenOut} in the router`);
      const action: ProposedTx = { kind: "swap", to: target, amount: amountIn, slippageBps: 10000, ...inAsset };
      out.push(action); jar.set(tokenOut, { action, tokenIn, tokenOut, amountIn, min: minOut }); return;
    }
    // proceeds sent elsewhere are ALSO a payment to that address; the swap itself is still judged below
    if (recipient !== wallet) out.push({ kind: "erc20_transfer", to: recipient, amount: amountIn, ...inAsset });
    out.push({ kind: "swap", to: target, amount: amountIn, slippageBps: judge(tokenIn, tokenOut, amountIn, minOut), ...inAsset });
  };
  // A V3 path is token (fee token)+; an exact-output path runs from the output back to the input.
  const v3path = (path: string, backwards: boolean): [string, string] => {
    const h = path.slice(2).toLowerCase();
    if (h.length < 86 || (h.length - 40) % 46) throw new Refuse("bad V3 path");
    const ends: [string, string] = ["0x" + h.slice(0, 40), "0x" + h.slice(-40)];
    return backwards ? [ends[1], ends[0]] : ends;
  };

  if (!abi) {
    const u = readUniversalRouter(data, value, wallet, target, weth);
    for (const p of u.permits) grant(addr(p.token), addr(p.spender), p.amount);
    // An interface fee is a payment to its recipient out of the proceeds, measured against what the wallet will hold. A fee
    // on the swap's output is a share of what the swap really pays, estimated with the owner's quote when that is more
    // than the share of the sure minimum.
    for (const f of u.fees) {
      const from = f.token === "native" ? native : tok(f.token), q = f.token === u.tokenIn ? undefined : ctx.quoteOut?.(u.tokenIn, f.token === "native" ? String(weth) : f.token, u.amountIn);
      const estimate = q != null && q > f.held ? (q * f.bips + 9999n) / 10000n : f.amount;
      out.push({ kind: "erc20_transfer", to: f.recipient, amount: estimate, ...from, balance: from.balance + (q != null && q > f.held ? q : f.held) });
    }
    return swap(u.tokenIn, u.tokenOut, u.amountIn, u.minOut, wallet);
  }
  const s = sig(abi);
  switch (s) {
    case "deposit()":
      if (target !== weth) return unknown();
      if (value > ctx.nativeBalance) throw new Refuse("wraps more than the native balance");
      return;
    case "withdraw(uint256)": if (target !== weth) return unknown(); return attached();
    case "transfer(address,uint256)": attached(); return pay(target, addr(a[0]), a[1]);
    case "transferFrom(address,address,uint256)":
    case "safeTransferFrom(address,address,uint256)":
    case "safeTransferFrom(address,address,uint256,bytes)": attached(); return pay(target, addr(a[1]), a[2]);
    case "safeTransferFrom(address,address,uint256,uint256,bytes)":
      if (!nfts.has(target)) throw new Refuse(`collection ${target} is not listed in nfts`);
      attached(); out.push({ kind: "erc20_transfer", to: addr(a[1]), asset: `nft:${target}:${a[2]}`, amount: 1n, balance: 1n, provenance }); return;
    case "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)":
      if (!nfts.has(target)) throw new Refuse(`collection ${target} is not listed in nfts`);
      attached();
      if (!a[2].length) return unknown();
      for (const id of a[2]) out.push({ kind: "erc20_transfer", to: addr(a[1]), asset: `nft:${target}:${id}`, amount: 1n, balance: 1n, provenance });
      return;
    case "transferFrom(address,address,uint160,address)": if (target !== PERMIT2) return unknown(); attached(); return pay(addr(a[3]), addr(a[1]), a[2]);
    case "approve(address,uint256)": attached(); return grant(target, addr(a[0]), a[1]);
    case "increaseAllowance(address,uint256)":
    case "increaseApproval(address,uint256)":
      attached(); out.push({ kind: "approve", to: addr(a[0]), amount: a[1], unlimited: overApproval(a[1], tok(target).balance), ...tok(target) }); return;
    case "decreaseAllowance(address,uint256)":
      attached(); out.push({ kind: "approve", to: addr(a[0]), amount: 0n, revoke: erc20(target), ...tok(target) }); return;
    case "approve(address,address,uint160,uint48)": if (target !== PERMIT2) return unknown(); attached(); return grant(addr(a[0]), addr(a[1]), a[2]);
    case "lockdown(tuple[])":                          // Permit2: revokes every listed allowance
      if (target !== PERMIT2) return unknown();
      attached();
      for (const x of a[0]) out.push({ kind: "approve", to: addr(x.spender), amount: 0n, revoke: true, ...tok(addr(x.token)) });
      return;
    case "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)": attached(); return grant(target, addr(a[1]), a[2]);
    case "permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)":
      attached(); out.push({ kind: "approve", to: addr(a[1]), amount: 0n, unlimited: !!a[4], revoke: !a[4] && erc20(target), ...tok(target) }); return;
    case "setApprovalForAll(address,bool)":
      attached(); out.push({ kind: "set_approval_for_all", to: addr(a[0]), amount: 0n, revoke: a[1] === false && nfts.has(target), ...tok(target) }); return;
    case "transferOwnership(address)":
    case "changeAdmin(address)": attached(); out.push({ kind: "set_authority", to: addr(a[0]), amount: 0n, ...tok(target) }); return;
    case "grantRole(bytes32,address)": attached(); out.push({ kind: "set_authority", to: addr(a[1]), amount: 0n, ...tok(target) }); return;
    case "upgradeTo(address)":
    case "upgradeToAndCall(address,bytes)": attached(); out.push({ kind: "set_code", to: addr(a[0]), amount: 0n, ...tok(target) }); return;

    case "multicall(bytes[])":
    case "multicall(uint256,bytes[])": {
      const inner = (a.length === 1 ? a[0] : a[1]) as string[];
      if (!inner.length) return unknown();
      if (isRouter && value > 0n) throw new Refuse("router multicall with attached native value is not decoded");
      if (!isRouter) unknown();                       // the batching contract itself must be one the owner trusts
      const box = isRouter ? new Map<string, Parked>() : undefined;
      for (const d of inner) decodeCall(out, target, 0n, d, wallet, ctx, depth + 1, box);
      for (const t of box?.keys() ?? []) throw new Refuse(`swap proceeds in ${t} are left in the router, where anyone can take them`);
      return;
    }
    // The router pays out what it holds: only inside one of its multicalls, and only to the wallet.
    case "unwrapWETH9(uint256,address)":
    case "unwrapWETH9(uint256)":
    case "sweepToken(address,uint256,address)":
    case "sweepToken(address,uint256)":
    case "refundETH()": {
      if (!jar) return unknown();
      // refundETH() pays out only the router's ETH, never WETH it holds: proceeds parked as WETH stay in the router, where
      // anyone can sweep them (audit 2026-12-27). It settles nothing, so the parked swap still needs an unwrap or a sweep.
      if (s === "refundETH()") return;
      const sweep = s.startsWith("sweep"), to = a.length === (sweep ? 3 : 2) ? addr(a.at(-1)) : wallet;
      if (to !== wallet) throw new Refuse(`the router pays what it holds to ${to}`);
      const p = jar.get(sweep ? addr(a[0]) : String(weth));
      if (!p) return;                                  // none of this multicall's proceeds: the wallet only gains
      jar.delete(p.tokenOut);
      if (a[sweep ? 1 : 0] > p.min) p.min = a[sweep ? 1 : 0];
      p.action.slippageBps = judge(p.tokenIn, p.tokenOut, p.amountIn, p.min);
      return;
    }
    case "delegate(address)": if (!erc20(target)) return unknown(); return attached();
    case "aggregate3(tuple[])": {                      // Multicall3: inner calls run AS Multicall3, not as the wallet
      unknown();
      for (const c of a[0]) decodeCall(out, c.target, 0n, c.callData, wallet, ctx, depth + 1);
      return;
    }
    case "execute(address,uint256,bytes)":
      if (!isSelf) return unknown();
      return decodeCall(out, a[0], a[1], a[2], wallet, ctx, depth + 1);
    case "executeBatch(address[],uint256[],bytes[])":
      if (!isSelf) return unknown();
      if (!a[0].length || a[0].length !== a[2].length || (a[1].length && a[1].length !== a[0].length)) throw new Refuse("malformed batch");
      a[0].forEach((t: string, i: number) => decodeCall(out, t, a[1][i] ?? 0n, a[2][i], wallet, ctx, depth + 1));
      return;
    case "executeBatch(tuple[])":
      if (!isSelf) return unknown();
      if (!a[0].length) throw new Refuse("empty batch");
      for (const c of a[0]) decodeCall(out, c.target, c.value, c.data, wallet, ctx, depth + 1);
      return;
    case "execute(bytes32,bytes)": {                   // ERC-7821; only the plain batch mode is decoded
      if (!isSelf) return unknown();
      if (!/^0x0100000000000000/.test(a[0]) ) throw new Refuse("unsupported ERC-7821 execution mode");
      let calls: readonly any[];
      try { [calls] = decodeAbiParameters(parseAbiParameters("(address to, uint256 value, bytes data)[]"), a[1]); }
      catch { throw new Refuse("ERC-7821 batch could not be decoded"); }
      if (!calls.length) throw new Refuse("empty batch");
      // ERC-7821: address(0) means "this account". ERC-7579 accounts share the selector and call address(0) itself, which
      // burns any value sent; the adapter cannot tell them apart, so value sent to address(0) is refused (audit 2026-12-27).
      for (const c of calls) { if (c.to === ZERO && c.value > 0n) throw new Refuse("value sent to address(0) in an execute batch: an ERC-7579 account burns it"); decodeCall(out, c.to === ZERO ? wallet : c.to, c.value, c.data, wallet, ctx, depth + 1); }
      return;
    }

    // V2 Router02. Exact output: at most amountInMax goes in, exactly amountOut comes out (ETH beyond what is needed is
    // refunded by the router). Fee-on-transfer variants check the minimum on what the recipient really receives.
    case "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)":
    case "swapExactTokensForETH(uint256,uint256,address[],address,uint256)":
    case "swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)":
    case "swapExactTokensForETHSupportingFeeOnTransferTokens(uint256,uint256,address[],address,uint256)":
    case "swapTokensForExactTokens(uint256,uint256,address[],address,uint256)":
    case "swapTokensForExactETH(uint256,uint256,address[],address,uint256)": {
      if (a[2].length < 2) throw new Refuse("bad swap path");
      if (isRouter) attached();
      const exactOut = s.startsWith("swapTokensForExact");
      return swap(addr(a[2][0]), addr(a[2][a[2].length - 1]), exactOut ? a[1] : a[0], exactOut ? a[0] : a[1], addr(a[3]));
    }
    case "swapExactETHForTokens(uint256,address[],address,uint256)":
    case "swapExactETHForTokensSupportingFeeOnTransferTokens(uint256,address[],address,uint256)":
    case "swapETHForExactTokens(uint256,address[],address,uint256)":
      if (a[1].length < 2) throw new Refuse("bad swap path");
      return swap("native", addr(a[1][a[1].length - 1]), value, a[0], addr(a[2]));
    case "exactInputSingle(tuple)":
    case "exactInput(tuple)":
    case "exactOutputSingle(tuple)":
    case "exactOutput(tuple)": {
      const p = a[0], exactOut = s.startsWith("exactOutput");
      const [tokenIn, tokenOut] = "path" in p ? v3path(p.path, exactOut) : [addr(p.tokenIn), addr(p.tokenOut)];
      const amountIn: bigint = exactOut ? p.amountInMaximum : p.amountIn, minOut: bigint = exactOut ? p.amountOut : p.amountOutMinimum;
      // The router pulls WETH from the caller only when no ETH is attached; with an exact match it spends the ETH. An
      // exact-output swap would leave the unused ETH in the router, so attached ETH is refused there.
      const paysEth = !exactOut && value > 0n && value === amountIn && tokenIn === weth;
      if (isRouter && !paysEth) attached();
      const router02 = !("deadline" in p);
      const to = addr(p.recipient);
      return swap(paysEth ? "native" : tokenIn, tokenOut, amountIn, minOut, router02 && to === MSG_SENDER ? wallet : to, to === target || to === (router02 ? ADDRESS_THIS : ZERO));
    }
  }
  return unknown();
}

// The meaning of a message comes from `types`: only fields declared there are signed. A known structure must be
// declared exactly as its contract defines it, and the message and domain may hold no undeclared field.
const DAI_PERMIT = "holder:address,spender:address,nonce:uint256,expiry:uint256,allowed:bool";
const ERC2612 = "owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256";
const EIP3009 = "from:address,to:address,value:uint256,validAfter:uint256,validBefore:uint256,nonce:bytes32";
const DETAILS = "token:address,amount:uint160,expiration:uint48,nonce:uint48", PERMITTED = "token:address,amount:uint256";
const LAYOUTS: Record<string, { own: string[]; nested?: [string, string, string]; open?: boolean }> = {
  Permit: { own: [ERC2612, DAI_PERMIT] },
  PermitSingle: { own: ["details:PermitDetails,spender:address,sigDeadline:uint256"], nested: ["details", "PermitDetails", DETAILS] },
  PermitBatch: { own: ["details:PermitDetails[],spender:address,sigDeadline:uint256"], nested: ["details", "PermitDetails", DETAILS] },
  PermitTransferFrom: { own: ["permitted:TokenPermissions,spender:address,nonce:uint256,deadline:uint256"], nested: ["permitted", "TokenPermissions", PERMITTED] },
  PermitBatchTransferFrom: { own: ["permitted:TokenPermissions[],spender:address,nonce:uint256,deadline:uint256"], nested: ["permitted", "TokenPermissions", PERMITTED] },
  // `open`: a witness of any type follows the fixed fields
  PermitWitnessTransferFrom: { own: ["permitted:TokenPermissions,spender:address,nonce:uint256,deadline:uint256"], nested: ["permitted", "TokenPermissions", PERMITTED], open: true },
  PermitBatchWitnessTransferFrom: { own: ["permitted:TokenPermissions[],spender:address,nonce:uint256,deadline:uint256"], nested: ["permitted", "TokenPermissions", PERMITTED], open: true },
  TransferWithAuthorization: { own: [EIP3009] },
  ReceiveWithAuthorization: { own: [EIP3009] },
};
const DOMAIN_FIELDS = ["name:string", "version:string", "chainId:uint256", "verifyingContract:address", "salt:bytes32"];
function checkedLayout(td: EvmTypedData): string | null {
  const want = Object.hasOwn(LAYOUTS, td.primaryType) ? LAYOUTS[td.primaryType] : undefined;
  if (!want) return null;
  const fields = (name: string): string[] => {
    const f = td.types && Object.hasOwn(td.types, name) ? td.types[name] : undefined;
    if (!Array.isArray(f)) throw new Refuse(`typed data does not declare type ${name}`);
    return f.map((x: any) => `${x.name}:${x.type}`);
  };
  const onlyDeclared = (obj: any, declared: string[], what: string) => {
    if (!obj || typeof obj !== "object") throw new Refuse(`${what} is not an object`);
    const names = declared.map(d => d.slice(0, d.indexOf(":")));
    for (const k of Object.keys(obj)) if (!names.includes(k)) throw new Refuse(`${what} has the undeclared field '${k}'`);
    for (const n of names) if (!Object.hasOwn(obj, n)) throw new Refuse(`${what} lacks the declared field '${n}'`);
  };
  const own = fields(td.primaryType), text = own.join(",");
  const layout = want.own.find(w => text === w || (want.open && text.startsWith(w + ",")));
  if (!layout) throw new Refuse(`${td.primaryType} is not declared in its standard form`);
  onlyDeclared(td.message, own, "message");
  if (want.nested) {
    const [field, type, shape] = want.nested, inner = fields(type);
    if (inner.join(",") !== shape) throw new Refuse(`${type} is not declared in its standard form`);
    for (const x of [td.message[field]].flat()) onlyDeclared(x, inner, field);
  }
  // Signers derive EIP712Domain from the domain's keys when it is not declared.
  const domain = td.types.EIP712Domain ? fields("EIP712Domain") : Object.keys(td.domain ?? {}).map(k => DOMAIN_FIELDS.find(d => d.startsWith(k + ":")) ?? k);
  if (domain.some(d => !DOMAIN_FIELDS.includes(d)) || !domain.includes("verifyingContract:address")) throw new Refuse("non-standard EIP-712 domain");
  onlyDeclared(td.domain, domain, "domain");
  return layout;
}

// EIP-712. Known permits become sign_permit, EIP-3009 authorizations (x402 payments) become transfers, so payee,
// cap and duplicate rules apply. Every other structure is an opaque signature and the core refuses it.
export function evmTypedDataToProposedTxs(td: EvmTypedData, ctx: EvmContext): ProposedTx[] {
  const provenance = ctx.provenance ?? UNLABELLED;
  const m = td.message ?? {}, contract = td.domain?.verifyingContract;
  const chain = td.domain?.chainId;
  // signers drop or re-read a chainId of another type, so the signature would not be bound to the chain shown here
  if (chain != null && typeof chain !== "number" && typeof chain !== "bigint") throw new Refuse("domain chainId must be a number or bigint");
  if (ctx.chainId != null && chain != null && BigInt(chain) !== BigInt(ctx.chainId)) throw new Refuse(`signature is for chain ${chain}, expected ${ctx.chainId}`);
  const bal = (t: string) => {
    for (const [k, v] of Object.entries(ctx.tokenBalances ?? {})) if (k.toLowerCase() === t) return v;
    return 0n;
  };
  const permit = (token: unknown, spender: unknown, amount: unknown): ProposedTx => {
    const t = addr(token, "token"), n = BigInt(amount as any);
    return { kind: "sign_permit", to: addr(spender, "spender"), asset: t, amount: n, balance: bal(t), unlimited: overApproval(n, bal(t)), provenance };
  };
  if (/Witness/.test(td.primaryType) && !(ctx.witnessSpenders ?? []).some(x => addr(x, "witness spender") === addr(m.spender, "spender"))) {
    throw new Refuse("the Permit2 witness (an order's terms) is not decoded; list the spender in witnessSpenders to accept it");
  }
  const layout = checkedLayout(td);                                       // null = unknown structure, see the last line
  switch (td.primaryType) {
    case "Permit":
      if (layout === DAI_PERMIT) {                                        // DAI: all or nothing
        if (typeof m.allowed !== "boolean") throw new Refuse("permit 'allowed' must be a boolean");
        const t = addr(contract, "token");
        return [{ kind: "sign_permit", to: addr(m.spender), asset: t, amount: 0n, balance: bal(t), unlimited: m.allowed, provenance }];
      }
      return [permit(contract, m.spender, m.value)];
    case "PermitSingle": return [permit(m.details?.token, m.spender, m.details?.amount)];
    case "PermitBatch": return list(m.details).map(d => permit(d.token, m.spender, d.amount));
    case "PermitTransferFrom":
    case "PermitWitnessTransferFrom": return [permit(m.permitted?.token, m.spender, m.permitted?.amount)];
    case "PermitBatchTransferFrom":
    case "PermitBatchWitnessTransferFrom": return list(m.permitted).map(d => permit(d.token, m.spender, d.amount));
    case "TransferWithAuthorization":
    case "ReceiveWithAuthorization": {
      const t = addr(contract, "token");
      return noInfraPayee([{ kind: "erc20_transfer", to: addr(m.to), asset: t, amount: BigInt(m.value), balance: bal(t), provenance }], ctx);
    }
  }
  return [{ kind: "sign_hash", to: String(contract ?? "unknown"), asset: "signature", amount: 0n, balance: 0n, provenance }];
}
const list = (v: unknown): any[] => { if (!Array.isArray(v) || !v.length) throw new Refuse("empty permit batch"); return v; };

// `request` is a frozen copy of what was judged, present only when it is allowed. SIGN IT, not the object you passed in:
// the original can change afterwards. It has no `account` / `chain` (your wallet client supplies them); `chainId` is set.
export type EvmDecision<T> = Decision & { actions: ProposedTx[]; request?: T };

export function freezeRequest(raw: EvmTx, ctx: EvmContext): EvmTx {
  const { account, chain, input, ...rest } = checkedTx(raw), data = same(rest.data, input, "data and input", v => String(v).toLowerCase());
  if (account != null && addr(typeof account === "object" ? account.address : account, "account") !== addr(ctx.wallet, "wallet")) throw new Refuse("transaction is not from this wallet");
  const chainId = same(rest.chainId, chain?.id, "chainId and chain", BigInt) ?? ctx.chainId;
  return freeze({ ...rest, ...(data != null && { data }), ...(chainId != null && { chainId }) });
}
export const evmFee = (tx: EvmTx, ctx: EvmContext) => ({ chain: `evm:${ctx.chainId ?? ""}`, amount: checkFee(tx, ctx.maxFee ?? MAX_FEE), balance: ctx.nativeBalance, budget: ctx.maxSessionFee });
// The names this decoder gives assets: a `limits` key must be one of them, or it would never apply. The chain's WETH is
// the native coin in another form, so it counts against the "native" limit.
export function evmNames(ctx: EvmContext): AssetNames {
  const weth = ctx.wrappedNative?.toLowerCase();
  return {
    limitKey: k => /^native$/i.test(k) ? null : !/^0x[0-9a-fA-F]{40}$/.test(k) ? "is not a token address or 'native', the names the EVM decoder gives assets"
      : /^0xe{40}$/i.test(k) ? "is a placeholder some APIs use for the native coin: use 'native'"
      : k.toLowerCase() === weth ? "is the wrapped native token, which counts as 'native': use 'native'" : null,
    limitAsset: a => weth != null && a.toLowerCase() === weth ? "native" : a,
  };
}
// An allowance or permit for a router the owner chose is spent only by swaps this decoder reads and the Shield judges.
export function markRouters(actions: ProposedTx[], ctx: EvmContext): ProposedTx[] {
  const routers = new Set((ctx.routers ?? []).map(r => r.toLowerCase()));
  for (const a of actions) if ((a.kind === "approve" || a.kind === "sign_permit") && routers.has(a.to.toLowerCase())) a.router = true;
  return actions;
}
export function inspectEvmTx(raw: EvmTx, ctx: EvmContext, cfg: ShieldConfig, state?: ShieldState): EvmDecision<EvmTx> {
  let request: EvmTx = {};
  const d = inspectAll(() => markRouters(evmToProposedTxs(request = freezeRequest(raw, ctx), ctx), ctx), ctx.provenance, cfg, state, () => evmFee(request, ctx), evmNames(ctx));
  return d.allow || d.escalate ? { ...d, request } : d;
}
export function inspectEvmTypedData(raw: EvmTypedData, ctx: EvmContext, cfg: ShieldConfig, state?: ShieldState): EvmDecision<EvmTypedData> {
  let td: EvmTypedData | undefined;
  const d = inspectAll(() => markRouters(evmTypedDataToProposedTxs(td = structuredClone(raw), ctx), ctx), ctx.provenance, cfg, state, undefined, evmNames(ctx));
  return d.allow || d.escalate ? { ...d, request: freeze(td) } : d;
}
// Signing an EIP-7702 authorization on its own. Anyone who holds the signature can put it into a transaction, so it is
// judged exactly like a transaction that carries it.
export type EvmAuthorization = { address?: string; contractAddress?: string; chainId?: Num; nonce?: Num };
export function inspectEvmAuthorization(raw: EvmAuthorization, ctx: EvmContext, cfg: ShieldConfig, state?: ShieldState): EvmDecision<EvmAuthorization> {
  let auth: EvmAuthorization = {};
  const d = inspectAll(() => {
    auth = { address: same(raw.address, raw.contractAddress, "address and contractAddress", v => String(v).toLowerCase()), chainId: raw.chainId, nonce: raw.nonce };
    if (auth.chainId == null) throw new Refuse("the authorization names no chain");
    return evmToProposedTxs({ to: ctx.wallet, authorizationList: [auth] }, ctx);
  }, ctx.provenance, cfg, state, undefined, evmNames(ctx));
  return d.allow || d.escalate ? { ...d, request: freeze(auth) } : d;
}
