// EVM decoder for Burnrate Shield: raw transaction / EIP-712 typed data -> ProposedTx[].
// The `kind`, recipient and amount are DERIVED from the transaction request, never taken from the agent's description.
// Sign exactly the object that was inspected.
// Principle: anything that cannot be decoded with certainty is refused or handed to the core as a `contract_call`.
//
// What the integrator must supply from a source the agent cannot edit (EvmContext): the wallet address, balances
// read from an RPC, where the instruction came from (`provenance`), and the routers the owner uses.
// An OMITTED provenance is treated as untrusted here (the core library treats it as owner-authored).
import { decodeAbiParameters, decodeFunctionData, isAddress, parseAbi, parseAbiParameters, toFunctionSelector, type Hex } from "viem";
import { inspect, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";

type Num = bigint | string | number;
export interface EvmTx {
  to?: string | null;
  value?: bigint | string | number;
  data?: string; input?: string;            // `input` is the JSON-RPC name of `data`; if both are set they must match
  chainId?: number;
  // Fee fields: give none (the wallet fills them in) or both a gas limit and a maximum price.
  gas?: Num; gasLimit?: Num; maxFeePerGas?: Num; maxPriorityFeePerGas?: Num; gasPrice?: Num;
  from?: string; nonce?: Num; type?: Num; accessList?: unknown;
  authorizationList?: { address?: string; contractAddress?: string }[];   // EIP-7702
}
export interface EvmTypedData { domain: any; types?: any; primaryType: string; message: any; }

export interface EvmContext {
  wallet: string;
  provenance?: string;                      // omitted = untrusted
  nativeBalance: bigint;
  tokenBalances?: Record<string, bigint>;   // ERC-20 address -> balance. A token absent here is UNKNOWN, not zero-risk
  nfts?: string[];                          // collections (ERC-721/1155) the wallet holds
  routers?: string[];                       // DEX routers the OWNER chose; calls must decode to a known swap
  swapTokens?: string[];                    // tokens the OWNER agrees to receive from a swap; any other output is refused
  quoteOut?: (tokenIn: string, tokenOut: string, amountIn: bigint) => bigint | undefined;  // trusted market quote
  chainId?: number;
  maxFee?: bigint;                          // cap on gas * gasPrice, default 0.05 native
}

class Refuse extends Error {}
const UNTRUSTED = "unlabelled";
const UNLIMITED = 1n << 95n;                // above any real balance; catches 2^256-2 style "almost max" approvals
const ZERO = "0x" + "0".repeat(40);
const MSG_SENDER = "0x" + "0".repeat(39) + "1";   // SwapRouter02 sentinel for msg.sender
const MAX_DEPTH = 4;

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
  // control of a contract the wallet owns
  "function transferOwnership(address newOwner)",
  "function grantRole(bytes32 role, address account)",
  "function changeAdmin(address newAdmin)",
  "function upgradeTo(address impl)",
  "function upgradeToAndCall(address impl, bytes data)",
  // batching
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
]);
const BY_SELECTOR = new Map(ABI.map(f => [toFunctionSelector(f), f] as const));
const sig = (f: any) => `${f.name}(${f.inputs.map((i: any) => i.type).join(",")})`;

// A field this decoder ignores may still be honoured by the signer, so only known fields on a plain object pass.
const TX_FIELDS = new Set<PropertyKey>(["to", "value", "data", "input", "chainId", "gas", "gasLimit", "maxFeePerGas",
  "maxPriorityFeePerGas", "gasPrice", "authorizationList", "from", "nonce", "type", "accessList"]);
function checkedTx(raw: EvmTx): EvmTx {
  const proto = raw && typeof raw === "object" ? Object.getPrototypeOf(raw) : undefined;
  if (proto !== null && proto !== Object.prototype) throw new Refuse("transaction must be a plain object");
  for (const k of Reflect.ownKeys(raw)) if (!TX_FIELDS.has(k) && (raw as any)[k] != null) throw new Refuse(`unknown transaction field '${String(k)}'`);
  return { ...raw };
}
const same = (a: any, b: any, what: string, norm: (v: any) => any) => {
  if (a != null && b != null && norm(a) !== norm(b)) throw new Refuse(`${what} disagree`);
  return a ?? b;
};

function checkFee(tx: EvmTx, cap: bigint): void {
  const gas = same(tx.gas, tx.gasLimit, "gas and gasLimit", BigInt);
  const prices = [tx.maxFeePerGas, tx.gasPrice].filter(v => v != null).map(v => BigInt(v!));
  if (gas == null && !prices.length && tx.maxPriorityFeePerGas == null) return;      // the wallet sets the fee
  if (gas == null || !prices.length) throw new Refuse("incomplete fee: a gas limit and maxFeePerGas (or gasPrice) are both required");
  const price = prices.reduce((a, b) => a > b ? a : b);
  if (BigInt(gas) < 0n || price < 0n) throw new Refuse("negative fee");
  if (BigInt(gas) * price > cap) throw new Refuse("network fee exceeds the fee cap");
}

export function evmToProposedTxs(raw: EvmTx, ctx: EvmContext): ProposedTx[] {
  const tx = checkedTx(raw);
  const wallet = addr(ctx.wallet, "wallet");
  if (tx.from != null && addr(tx.from, "from") !== wallet) throw new Refuse("transaction is not from this wallet");
  const data = same(tx.data, tx.input, "data and input", v => String(v).toLowerCase());
  if (ctx.chainId != null && tx.chainId != null && ctx.chainId !== tx.chainId) throw new Refuse(`chainId ${tx.chainId} is not the expected ${ctx.chainId}`);
  checkFee(tx, ctx.maxFee ?? 50_000_000_000_000_000n);

  const out: ProposedTx[] = [];
  const base = { provenance: ctx.provenance ?? UNTRUSTED };
  for (const a of tx.authorizationList ?? []) {
    const to = addr(a.address ?? a.contractAddress, "7702 delegate");
    out.push(to === ZERO
      ? { kind: "approve", to, asset: "account", amount: 0n, balance: 0n, revoke: true, ...base }   // clears the delegation
      : { kind: "set_code", to, asset: "account", amount: 0n, balance: 0n, ...base });
  }
  decodeCall(out, tx.to, BigInt(tx.value ?? 0), data ?? "0x", wallet, ctx, 0);
  return out;
}

function decodeCall(out: ProposedTx[], rawTo: string | null | undefined, value: bigint, rawData: string, wallet: string, ctx: EvmContext, depth: number): void {
  if (depth > MAX_DEPTH) throw new Refuse("calls nested too deeply");
  if (value < 0n) throw new Refuse("negative value");
  const provenance = ctx.provenance ?? UNTRUSTED;
  const native = { asset: "native", balance: ctx.nativeBalance, provenance };
  const data = rawData.toLowerCase() as Hex;
  if (!/^0x([0-9a-f]{2})*$/.test(data)) throw new Refuse("calldata is not valid hex");
  if (rawTo == null || rawTo === "") { out.push({ kind: "contract_call", to: "contract-creation", amount: value, ...native }); return; }
  const target = addr(rawTo, "target");

  if (data === "0x") {
    if (target !== wallet) out.push({ kind: "eth_transfer", to: target, amount: value, ...native });
    return;
  }
  const routers = new Set((ctx.routers ?? []).map(r => addr(r, "router")));
  const isRouter = routers.has(target), isSelf = target === wallet;
  const unknown = () => {
    if (isSelf) out.push({ kind: "set_authority", to: "self-call:" + data.slice(0, 10), amount: 0n, ...native, asset: "account" });
    else if (isRouter) throw new Refuse(`router call ${data.slice(0, 10)} is not a swap this decoder understands`);
    else out.push({ kind: "contract_call", to: target, amount: value, ...native });
  };
  const abi = BY_SELECTOR.get(data.slice(0, 10) as Hex);
  if (!abi) return unknown();
  let a: any[];
  try { a = (decodeFunctionData({ abi: [abi], data }).args ?? []) as unknown as any[]; }
  catch { throw new Refuse(`calldata does not match ${sig(abi)}`); }

  const balances = new Map(Object.entries(ctx.tokenBalances ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const nfts = new Set((ctx.nfts ?? []).map(n => n.toLowerCase()));
  const tok = (t: string) => ({ asset: t, balance: balances.get(t) ?? 0n, provenance });
  const erc20 = (t: string) => balances.has(t) && !nfts.has(t);
  // attached native value travels to the target on top of whatever the call does
  const attached = () => { if (value > 0n) out.push({ kind: "eth_transfer", to: target, amount: value, ...native }); };
  const pay = (token: string, to: string, amount: bigint) => {
    if (nfts.has(token)) out.push({ kind: "erc20_transfer", to, asset: `nft:${token}:${amount}`, amount: 1n, balance: 1n, provenance });
    else if (!erc20(token)) throw new Refuse(`balance of token ${token} is unknown`);
    else out.push({ kind: "erc20_transfer", to, amount, ...tok(token) });
  };
  const grant = (token: string, spender: string, amount: bigint) => {
    // approve(spender, 0) removes an ERC-20 allowance, but on an ERC-721 it GRANTS token id 0. Only a token known
    // to be an ERC-20 may be treated as a revoke.
    out.push({ kind: "approve", to: spender, amount, unlimited: amount >= UNLIMITED, revoke: amount === 0n && erc20(token), ...tok(token) });
  };
  const swap = (tokenIn: string, tokenOut: string, amountIn: bigint, minOut: bigint, recipient: string) => {
    if (!isRouter) return unknown();
    const inAsset = tokenIn === "native" ? native : tok(tokenIn);
    if (tokenIn !== "native" && !erc20(tokenIn)) throw new Refuse(`balance of token ${tokenIn} is unknown`);
    // A truthful quote does not help if the output token itself is worthless or attacker-made.
    if (!(ctx.swapTokens ?? []).some(x => addr(x, "swap token") === tokenOut)) throw new Refuse(`swap output token ${tokenOut} is not one the owner approved (swapTokens)`);
    // proceeds sent elsewhere are ALSO a payment to that address; the swap itself is still judged below
    if (recipient !== wallet) out.push({ kind: "erc20_transfer", to: recipient, amount: amountIn, ...inAsset });
    const quote = ctx.quoteOut?.(tokenIn, tokenOut, amountIn);
    if (minOut > 0n && (quote == null || quote <= 0n)) throw new Refuse("no trusted quote to judge the swap's minimum output");
    const slippageBps = minOut === 0n ? 10000 : minOut >= quote! ? 0 : Number(((quote! - minOut) * 10000n + quote! - 1n) / quote!);
    out.push({ kind: "swap", to: target, amount: amountIn, slippageBps, ...inAsset });
  };

  const s = sig(abi);
  switch (s) {
    case "transfer(address,uint256)": attached(); return pay(target, addr(a[0]), a[1]);
    case "transferFrom(address,address,uint256)":
    case "safeTransferFrom(address,address,uint256)":
    case "safeTransferFrom(address,address,uint256,bytes)": attached(); return pay(target, addr(a[1]), a[2]);
    case "safeTransferFrom(address,address,uint256,uint256,bytes)":
      attached(); out.push({ kind: "erc20_transfer", to: addr(a[1]), asset: `nft:${target}:${a[2]}`, amount: 1n, balance: 1n, provenance }); return;
    case "safeBatchTransferFrom(address,address,uint256[],uint256[],bytes)":
      attached();
      if (!a[2].length) return unknown();
      for (const id of a[2]) out.push({ kind: "erc20_transfer", to: addr(a[1]), asset: `nft:${target}:${id}`, amount: 1n, balance: 1n, provenance });
      return;
    case "transferFrom(address,address,uint160,address)": attached(); return pay(addr(a[3]), addr(a[1]), a[2]);
    case "approve(address,uint256)": attached(); return grant(target, addr(a[0]), a[1]);
    case "increaseAllowance(address,uint256)":
    case "increaseApproval(address,uint256)":
      attached(); out.push({ kind: "approve", to: addr(a[0]), amount: a[1], unlimited: a[1] >= UNLIMITED, ...tok(target) }); return;
    case "decreaseAllowance(address,uint256)":
      attached(); out.push({ kind: "approve", to: addr(a[0]), amount: 0n, revoke: true, ...tok(target) }); return;
    case "approve(address,address,uint160,uint48)": attached(); return grant(addr(a[0]), addr(a[1]), a[2]);
    case "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)": attached(); return grant(target, addr(a[1]), a[2]);
    case "permit(address,address,uint256,uint256,bool,uint8,bytes32,bytes32)":
      attached(); out.push({ kind: "approve", to: addr(a[1]), amount: 0n, unlimited: !!a[4], revoke: !a[4], ...tok(target) }); return;
    case "setApprovalForAll(address,bool)":
      attached(); out.push({ kind: "set_approval_for_all", to: addr(a[0]), amount: 0n, revoke: a[1] === false, ...tok(target) }); return;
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
      for (const d of inner) decodeCall(out, target, 0n, d, wallet, ctx, depth + 1);
      return;
    }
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
      // ERC-7821: address(0) means "this account"
      for (const c of calls) decodeCall(out, c.to === ZERO ? wallet : c.to, c.value, c.data, wallet, ctx, depth + 1);
      return;
    }

    case "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)":
    case "swapExactTokensForETH(uint256,uint256,address[],address,uint256)":
      if (a[2].length < 2) throw new Refuse("bad swap path");
      if (isRouter) attached();
      return swap(addr(a[2][0]), addr(a[2][a[2].length - 1]), a[0], a[1], addr(a[3]));
    case "swapExactETHForTokens(uint256,address[],address,uint256)":
      if (a[1].length < 2) throw new Refuse("bad swap path");
      return swap("native", addr(a[1][a[1].length - 1]), value, a[0], addr(a[2]));
    case "exactInputSingle(tuple)": {
      const p = a[0];
      if (isRouter) attached();
      const router02 = !("deadline" in p);
      const to = addr(p.recipient);
      return swap(addr(p.tokenIn), addr(p.tokenOut), p.amountIn, p.amountOutMinimum, router02 && to === MSG_SENDER ? wallet : to);
    }
  }
  return unknown();
}

// EIP-712. Known permits become sign_permit, EIP-3009 authorizations (x402 payments) become transfers, so payee,
// cap and duplicate rules apply. Every other structure is an opaque signature and the core refuses it.
export function evmTypedDataToProposedTxs(td: EvmTypedData, ctx: EvmContext): ProposedTx[] {
  const provenance = ctx.provenance ?? UNTRUSTED;
  const m = td.message ?? {}, contract = td.domain?.verifyingContract;
  const chain = td.domain?.chainId;
  if (ctx.chainId != null && chain != null && BigInt(chain) !== BigInt(ctx.chainId)) throw new Refuse(`signature is for chain ${chain}, expected ${ctx.chainId}`);
  const bal = (t: string) => {
    for (const [k, v] of Object.entries(ctx.tokenBalances ?? {})) if (k.toLowerCase() === t) return v;
    return 0n;
  };
  const permit = (token: unknown, spender: unknown, amount: unknown): ProposedTx => {
    const t = addr(token, "token"), n = BigInt(amount as any);
    return { kind: "sign_permit", to: addr(spender, "spender"), asset: t, amount: n, balance: bal(t), unlimited: n >= UNLIMITED, provenance };
  };
  switch (td.primaryType) {
    case "Permit":
      if (typeof m.allowed === "boolean" && m.value === undefined) {      // DAI: all or nothing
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
      return [{ kind: "erc20_transfer", to: addr(m.to), asset: t, amount: BigInt(m.value), balance: bal(t), provenance }];
    }
  }
  return [{ kind: "sign_hash", to: String(contract ?? "unknown"), asset: "signature", amount: 0n, balance: 0n, provenance }];
}
const list = (v: unknown): any[] => { if (!Array.isArray(v) || !v.length) throw new Refuse("empty permit batch"); return v; };

// Atomic: every derived action must pass; a refused transaction records nothing.
// Provenance is checked for the transaction as a whole too: one that decodes to no action still costs fees.
// Swaps of half the balance or more are refused unless the owner sets `maxSwapFractionBps` explicitly.
export function inspectAll(decode: () => ProposedTx[], provenance: string | undefined, ownerCfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[] } {
  let actions: ProposedTx[];
  try { actions = decode(); }
  catch (e) { return { allow: false, reason: `could not decode: ${(e as Error).message} (fail-closed)`, actions: [] }; }
  const cfg: ShieldConfig = { ...ownerCfg, maxSwapFractionBps: ownerCfg?.maxSwapFractionBps ?? 5000 };
  if (!(cfg.trustedProvenances ?? new Set(["user", "owner"])).has(provenance ?? UNTRUSTED)) {
    return { allow: false, reason: "transaction did not originate from the owner (untrusted or missing provenance)", actions };
  }
  const scratch = state ? structuredClone(state) : undefined;
  for (const tx of actions) {
    const d = inspect(tx, cfg, scratch);
    if (!d.allow) return { ...d, actions };
  }
  if (state && scratch) Object.assign(state, scratch);
  return { allow: true, reason: actions.length ? "within policy" : "moves nothing", actions };
}
export const inspectEvmTx = (tx: EvmTx, ctx: EvmContext, cfg: ShieldConfig, state?: ShieldState) =>
  inspectAll(() => evmToProposedTxs(tx, ctx), ctx.provenance, cfg, state);
export const inspectEvmTypedData = (td: EvmTypedData, ctx: EvmContext, cfg: ShieldConfig, state?: ShieldState) =>
  inspectAll(() => evmTypedDataToProposedTxs(td, ctx), ctx.provenance, cfg, state);
