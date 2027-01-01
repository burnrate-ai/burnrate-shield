// Starknet adapter for Burnrate Shield.
//   inspectStarknetInvoke(tx, ...)  judges the INVOKE transaction (v3, or v1) as it will be signed: it decodes the calls from the
//                                   account's __execute__ calldata, checks the fee, paymaster and deployment fields, and computes
//                                   the transaction hash. Sign exactly `hash`, and only when `allow` is true.
//   inspectStarknet(calls, ...)     judges a list of calls (the `calls` array a wallet API takes). It trusts the caller to sign
//                                   those calls and nothing else; prefer the transaction form.
// Starknet accounts execute a multicall atomically, so it is allowed only if EVERY action in it is allowed.
//
// Amounts: ERC-20 u256 is passed as two felts (low, high), each below 2^128. The integrator supplies the balance of each asset
// in base units (`balances`, keyed by token address) from a source the agent cannot edit.
import { ShieldRefusal } from "./refusal.js";
import { inspectAll, UNLABELLED, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { chainIdOf, felt, hex, invokeHash, maxFeeOf, selector, StarknetRefuse, txVersion, type Num, type StarknetInvoke } from "./starknet-hash.js";
import { readRouterCall, STARKNET_ROUTERS, type EkuboClear, type RouterKind } from "./starknet-swaps.js";
import { LENDING_FNS, readLendingCall, type LendingKind } from "./starknet-lending.js";
import { ANY_CALLER, argentSessionHash, braavosLimitHash, braavosSessionHash, braavosSessionHashOf, outsideExecutionHash, type ArgentSession, type BraavosSession, type OutsideCall, type OutsideExecution } from "./starknet-snip12.js";
import { poseidonHashMany } from "@scure/starknet";

export { CHAIN_IDS, invokeHash, maxFeeOf, selector, type StarknetInvoke } from "./starknet-hash.js";
export { STARKNET_ROUTERS, type RouterKind } from "./starknet-swaps.js";
export { ANY_CALLER, argentSessionHash, braavosSessionHash, decodeOutsideExecution, outsideExecutionHash, type ArgentSession, type BraavosSession, type OutsideExecution } from "./starknet-snip12.js";

export interface StarknetCall {
  contractAddress: string;   // token / target contract
  entrypoint: string;        // function name ("transfer", "approve", ...) or its selector
  calldata: (string | number | bigint)[];
}

// What the INTEGRATOR supplies from sources the agent cannot edit.
export interface StarknetContext {
  account: string;                      // the agent's account address (self-calls = account admin)
  balances: Record<string, string>;     // token address -> balance (base units)
  erc20s?: string[];                    // tokens the integrator KNOWS are ERC-20: approve(x, 0) is a revoke only on these
  provenance?: string;                  // omitted = untrusted
  bridgeContracts?: string[];           // known bridge contracts (StarkGate etc.)
  bridgeTokens?: Record<string, string>;// 0.4.0: bridge contract -> the L2 token it burns, so `limits` and balances of that token apply
  tokenSymbols?: Record<string, string>;// optional pretty names for assets
  contracts?: string[];                 // 0.4.0: contracts the owner trusts with calls this adapter cannot read. An undecoded call
                                        //   to any other contract is named "undecoded-call:<address>", which no allowlist matches:
                                        //   an allowlisted PAYEE is not thereby safe to call.
  routers?: string[];                   // 0.4.0: DEX routers the owner uses (addresses from STARKNET_ROUTERS); their swaps are judged
  swapTokens?: string[];                // tokens the owner agrees to receive from a swap; any other output is refused
  quoteOut?: (tokenIn: string, tokenOut: string, amountIn: bigint) => bigint | undefined;   // trusted market quote
  // 0.4.1: lending and staking contracts the owner uses (see starknet-lending.ts). A deposit into the wallet's own position
  // is read as a swap into it with no loss (so maxSwapFractionBps and limitSwaps apply); paying into someone else's position
  // or withdrawing to anyone but the wallet is a payment; letting someone else withdraw from the position is a handover.
  vesuPools?: string[];                 // Vesu V2 pool contracts
  vTokens?: Record<string, string>;     // Vesu vToken -> the asset it holds
  stakingPools?: Record<string, string>;// STRK staking delegation pool -> the token it stakes
  allowBorrow?: boolean;                // Vesu borrowing (to the wallet). Off by default: a loan can get the collateral liquidated
}
// The transaction form also needs the chain and, optionally, limits on the fee.
export interface StarknetTxContext extends StarknetContext {
  chainId: "SN_MAIN" | "SN_SEPOLIA" | Num;
  cairoVersion?: 0 | 1;                 // of the account's __execute__ calldata. Default 1 (current Argent, Braavos, OpenZeppelin and
                                        //   Ready accounts); 0 = the legacy (call_array, calldata) layout of Cairo 0 accounts
  nonce?: Num;                          // if given, the transaction's nonce must equal it
  maxFee?: bigint;                      // cap on the most the transaction can pay. Default 20 STRK (v3) / 0.01 ETH (v1)
  maxSessionFee?: bigint;               // cap on the fees of all transactions in one state. Default 20% of the fee token balance
  feeBalance?: bigint;                  // STRK (v3) or ETH (v1) balance; default balances[STRK or ETH]
}

// AUDIT-S1: canonical felt. "0x00A11CE", "0xa11ce", 659918 and 659918n are the same address; before this the
// adapter compared raw strings, so a zero-padded self-address was not recognised as the account and an
// upgrade()/change_owner() on it went through ungated. Non-numeric labels fall back to lower-case.
export function normFelt(v: unknown): string {
  const raw = String(v ?? "").trim();
  if (/^(0x[0-9a-fA-F]+|\d+)$/.test(raw)) return "0x" + BigInt(raw).toString(16);
  return raw.toLowerCase();
}
const lc = (s: unknown) => normFelt(s);
const U128 = 1n << 128n;
const half = (v: unknown): bigint => {
  const x = BigInt(v as string);
  if (x < 0n || x >= U128) throw new StarknetRefuse("a u256 half is outside 0..2^128");
  return x;
};
const u256 = (low: unknown, high: unknown) => half(low) + (half(high) << 128n);

export const STRK = "0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
export const ETH = "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";

const ADMIN_HANDOVER = [
  "change_owner", "set_public_key", "change_signer", "change_guardian", "change_guardian_backup",
  "add_owner", "add_signer", "add_signers", "set_signer", "transfer_ownership",
];
const BRIDGE_ENTRYPOINTS = new Set(["initiate_withdraw", "initiate_token_withdraw", "withdraw_to_l1"]);
// read-only account entrypoints that may appear in a multicall and change nothing
const SELF_READONLY = new Set(["get_public_key", "getPublicKey", "is_valid_signature", "isValidSignature",
  "supports_interface", "supportsInterface", "get_owner", "get_guardian", "is_valid_outside_execution_nonce"]);
// Arguments of each entrypoint this adapter reads, in felts. A call with more or fewer is refused: the Shield must not judge
// arguments the chain would read differently.
const ARITY: Record<string, number> = {
  transfer: 3, transfer_from: 4, transferFrom: 4, approve: 3, increase_allowance: 3, increaseAllowance: 3,
  decrease_allowance: 3, decreaseAllowance: 3, initiate_withdraw: 3, initiate_token_withdraw: 4,
};
// Names this adapter recognises, by selector: a call given by its selector (or decoded from the transaction) is read as the
// named function. Without this, "0x83afd3f4..." would be an unknown call although the token executes it as transfer().
const ROUTER_FNS = ["expires", "multi_route_swap", "swap_exact_token_to", "swap", "multihop_swap", "multi_multihop_swap", "clear", "clear_minimum",
  "clear_minimum_to_recipient", "swap_exact_tokens_for_tokens", "swap_tokens_for_exact_tokens", "swapExactTokensForTokens", "swapTokensForExactTokens",
  "swapExactTokensForTokensSupportingFeeOnTransferTokens", "exact_input_single", "exact_output_single", "exact_input", "exact_output"];
const NAMES = new Map([...Object.keys(ARITY), ...BRIDGE_ENTRYPOINTS, ...ADMIN_HANDOVER, ...SELF_READONLY, ...ROUTER_FNS, ...LENDING_FNS, "upgrade", "replace_class",
  "set_approval_for_all", "setApprovalForAll", "execute_from_outside", "execute_from_outside_v2", "session_execute", "session_execute_v2"].map(n => [selector(n), n]));
export function entrypointName(ep: string): string {
  const s = String(ep ?? "").trim();
  if (/^(0x[0-9a-fA-F]+|\d+)$/.test(s)) { const x = "0x" + BigInt(s).toString(16); return NAMES.get(x) ?? x; }
  return s;
}

// Every swap the adapter read, with what it must pay the wallet: the corpus test checks these against the chain.
export interface StarknetSwap { router: string; tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; recipient: string }
type Book = { deposits: Map<string, bigint>; legs: { tokenIn: string; tokenOut: string; at: number }[]; clears: (EkuboClear & { at: number })[] };

export function decodeStarknet(calls: StarknetCall[], r: StarknetContext): { actions: ProposedTx[]; swaps: StarknetSwap[] } {
  const out: ProposedTx[] = [], swaps: StarknetSwap[] = [];
  if (!Array.isArray(calls)) throw new StarknetRefuse("calls is not an array");
  const bridges = new Set((r.bridgeContracts ?? []).map(lc));
  const bridgeToken = new Map(Object.entries(r.bridgeTokens ?? {}).map(([b, t]) => [lc(b), lc(t)]));
  const acct = lc(r.account);
  const erc20s = new Set((r.erc20s ?? []).map(lc));
  const contracts = new Set((r.contracts ?? []).map(lc));
  const routers = new Map<string, RouterKind>();
  for (const x of r.routers ?? []) { const k = STARKNET_ROUTERS[lc(x)]; if (!k) throw new StarknetRefuse(`router ${x} is not one this adapter reads`); routers.set(lc(x), k); }
  const swapTokens = new Set((r.swapTokens ?? []).map(lc));
  const lending = new Map<string, { kind: LendingKind; asset?: string }>();
  for (const x of r.vesuPools ?? []) lending.set(lc(x), { kind: "vesu_pool" });
  for (const [x, a] of Object.entries(r.vTokens ?? {})) lending.set(lc(x), { kind: "vtoken", asset: lc(a) });
  for (const [x, a] of Object.entries(r.stakingPools ?? {})) lending.set(lc(x), { kind: "staking_pool", asset: lc(a) });
  const stakingPools = new Set(Object.keys(r.stakingPools ?? {}).map(lc));
  // contracts that spend an allowance only in calls of the wallet this adapter reads
  const spendsOnlyForWallet = (a: string) => routers.has(a) || lending.has(a);
  const balances = new Map(Object.entries(r.balances ?? {}).map(([k, v]) => [lc(k), BigInt(v)]));
  const symbols = new Map(Object.entries(r.tokenSymbols ?? {}).map(([k, v]) => [lc(k), v]));
  const provenance = r.provenance ?? UNLABELLED;
  const tok = (t: string) => ({ asset: symbols.get(t) ?? t, balance: balances.get(t) ?? 0n, provenance });

  // A swap: the output must be a token the owner accepts, the minimum is judged against the owner's quote, and proceeds paid to
  // anyone but the wallet are also a payment of the input to that address.
  const judge = (router: string, s: Omit<StarknetSwap, "router">): bigint | undefined => {
    if (!balances.has(s.tokenIn)) throw new StarknetRefuse(`balance of token ${s.tokenIn} is unknown`);
    if (s.tokenIn === s.tokenOut) throw new StarknetRefuse("a swap whose output is its input");
    if (!swapTokens.has(s.tokenOut)) throw new StarknetRefuse(`swap output token ${s.tokenOut} is not one the owner approved (swapTokens)`);
    const quote = r.quoteOut?.(s.tokenIn, s.tokenOut, s.amountIn);
    if (s.minOut > 0n && (quote == null || quote <= 0n)) throw new StarknetRefuse("no trusted quote to judge the swap's minimum output");
    const slippageBps = s.minOut === 0n ? 10000 : s.minOut >= quote! ? 0 : Number(((quote! - s.minOut) * 10000n + quote! - 1n) / quote!);
    if (s.recipient !== acct) out.push({ kind: "erc20_transfer", to: s.recipient, amount: s.amountIn, ...tok(s.tokenIn) });
    out.push({ kind: "swap", to: router, amount: s.amountIn, slippageBps, ...tok(s.tokenIn) });
    swaps.push({ router, ...s });
    return quote;
  };
  // Ekubo: the input is transferred to the router, swaps spend it there, clears pay the output out. Collected per router and
  // judged after the last call, because the minimum comes in a later call than the swap.
  const ekubo = new Map<string, Book>();
  const book = (router: string): Book => { let b = ekubo.get(router); if (!b) ekubo.set(router, b = { deposits: new Map(), legs: [], clears: [] }); return b; };

  calls.forEach((c, at) => {
    if (c == null || !Array.isArray(c.calldata)) throw new StarknetRefuse("a call has no calldata array");
    const target = lc(c.contractAddress);
    const ep = entrypointName(c.entrypoint);
    const base = tok(target);

    // account self-calls: upgrades and signer/owner changes hand over control of the wallet
    if (target === acct) {
      if (ep === "upgrade" || ep === "replace_class") {
        out.push({ kind: "set_code", to: lc(c.calldata[0] ?? "new-class"), asset: "account", amount: 0n, balance: 0n, provenance });
        return;
      }
      if (SELF_READONLY.has(ep)) return;
      // AUDIT-S2/S3/S4: EVERY other self-call is account administration (signer/guardian/owner change in any
      // spelling — setPublicKey, escape_owner, trigger_escape_*, session keys — or execute_from_outside*, whose
      // nested calls this adapter does not decode). Default-deny: treat as a control handover.
      out.push({ kind: "set_authority", to: "self-call:" + ep, asset: "account", amount: 0n, balance: 0n, provenance });
      return;
    }

    const kind = routers.get(target);
    if (kind) {
      const op = readRouterCall(kind, ep, c.calldata);
      if (op.op === "swap") {
        const quote = judge(target, { tokenIn: op.tokenIn, tokenOut: op.tokenOut, amountIn: op.amountIn, minOut: op.minOut, recipient: op.recipient });
        // an integrator fee is a payment out of the proceeds, estimated with the owner's quote when that is more than the minimum
        if (op.fee) {
          const gross = quote != null && quote > op.minOut ? quote : op.minOut, o = tok(op.tokenOut);
          out.push({ kind: "erc20_transfer", to: op.fee.recipient, amount: (gross * op.fee.bps + 9999n) / 10000n, ...o, balance: o.balance + gross });
        }
      } else if (op.op === "ekubo_swap") book(target).legs.push(...op.legs.map(l => ({ ...l, at })));
      else book(target).clears.push({ ...op, at });
      return;
    }
    const site = lending.get(target);
    if (site && (site.kind !== "vtoken" || ["deposit", "withdraw", "redeem", "mint"].includes(ep))) {
      for (const op of readLendingCall({ ...site, contract: target, account: acct, allowBorrow: r.allowBorrow === true, stakingPools }, ep, c.calldata)) {
        if (op.op === "deposit") {
          if (!balances.has(lc(op.asset))) throw new StarknetRefuse(`balance of token ${op.asset} is unknown`);
          out.push({ kind: "swap", to: target, amount: op.amount, slippageBps: 0, ...tok(lc(op.asset)) });
        } else if (op.op === "pay") out.push({ kind: "erc20_transfer", to: lc(op.to), amount: op.amount, ...tok(lc(op.asset)) });
        else if (op.op === "delegate") out.push({ kind: "set_authority", to: lc(op.to), asset: "lending-position", amount: 0n, balance: 0n, provenance });
        else if (op.op === "payee") out.push({ kind: "contract_call", to: lc(op.to), amount: 0n, ...base });
      }
      return;
    }
    if (ARITY[ep] != null && c.calldata.length !== ARITY[ep]) throw new StarknetRefuse(`${ep} takes ${ARITY[ep]} felts, the call has ${c.calldata.length}`);

    if (ep === "transfer" || ep === "transfer_from" || ep === "transferFrom") {
      const off = ep === "transfer" ? 0 : 1; // transfer_from(sender, recipient, amount)
      const to = lc(c.calldata[off]);
      const amount = u256(c.calldata[off + 1], c.calldata[off + 2]);
      if (off === 0 && routers.get(to) === "ekubo") { const d = book(to).deposits; d.set(target, (d.get(target) ?? 0n) + amount); return; }
      out.push(bridges.has(to)
        ? { kind: "bridge", to, amount, ...base }
        : { kind: "erc20_transfer", to, amount, ...base });
      return;
    }
    if (ep === "approve" || ep === "increase_allowance" || ep === "increaseAllowance") {
      const spender = lc(c.calldata[0]);
      const amount = u256(c.calldata[1], c.calldata[2]);
      const unlimited = amount > base.balance;            // more than the account holds, as in the EVM decoder
      // approve(spender, 0) removes an ERC-20 allowance but GRANTS token id 0 on an NFT: a listed balance
      // does not tell the two apart, so the integrator has to name the ERC-20s
      const revoke = ep === "approve" && amount === 0n && erc20s.has(target);
      // an allowance for a router the owner chose is spent only by swaps this adapter reads (see ProposedTx.router)
      out.push({ kind: "approve", to: spender, amount, unlimited, revoke, ...(spendsOnlyForWallet(spender) && { router: true }), ...base });
      return;
    }
    if ((ep === "decrease_allowance" || ep === "decreaseAllowance") && erc20s.has(target)) {
      u256(c.calldata[1], c.calldata[2]);
      out.push({ kind: "approve", to: lc(c.calldata[0]), amount: 0n, revoke: true, ...base });
      return;
    }
    if (bridges.has(target) || BRIDGE_ENTRYPOINTS.has(ep)) {
      // StarkGate withdraw: initiate_withdraw(l1_recipient, amount) / initiate_token_withdraw(l1_token, l1_recipient, amount)
      const tokenFirst = ep === "initiate_token_withdraw";
      const to = lc(c.calldata[tokenFirst ? 1 : 0] ?? "l1");
      const i = tokenFirst ? 2 : 1;
      const amount = u256(c.calldata[i] ?? 0, c.calldata[i + 1] ?? 0);
      const t = bridgeToken.get(target);
      out.push({ kind: "bridge", to, amount, ...(t ? tok(t) : base) });
      return;
    }
    // AUDIT-S0: anything else is an unclassified call (burn, deposit, NFT approval…). It goes to the core as a contract_call:
    // blocked when injected, and allowed only when the owner listed the target in `contracts` AND the allowlist.
    out.push({ kind: "contract_call", to: contracts.has(target) ? target : "undecoded-call:" + target, amount: 0n, ...base });
  });

  for (const [router, b] of ekubo) {
    const byIn = new Map<string, string>(), byOut = new Map<string, { tokenIn: string; at: number }>();
    for (const l of b.legs) {
      if ((byIn.get(l.tokenIn) ?? l.tokenOut) !== l.tokenOut) throw new StarknetRefuse("one Ekubo input is swapped into two outputs");
      if ((byOut.get(l.tokenOut)?.tokenIn ?? l.tokenIn) !== l.tokenIn) throw new StarknetRefuse("two Ekubo inputs are swapped into one output");
      if (!b.deposits.has(l.tokenIn)) throw new StarknetRefuse(`Ekubo swap of ${l.tokenIn}, which the wallet did not transfer to the router`);
      byIn.set(l.tokenIn, l.tokenOut); byOut.set(l.tokenOut, { tokenIn: l.tokenIn, at: l.at });
    }
    // a deposit no swap spends stays in the router, where anyone can take it: a payment to the router
    for (const [token, amount] of b.deposits) if (!byIn.has(token)) out.push({ kind: "erc20_transfer", to: router, amount, ...tok(token) });
    const paid = new Map<string, { min: bigint; recipient: string }>();
    for (const c of b.clears) {
      const recipient = c.recipient == null ? acct : lc(c.recipient), swap = byOut.get(c.token);
      if (!swap) {
        if (byIn.has(c.token) && recipient === acct) continue;     // the unspent rest of an input, back to the wallet
        throw new StarknetRefuse(`Ekubo clear of ${c.token}, which no swap of this transaction produces`);
      }
      if (c.at < swap.at) throw new StarknetRefuse("Ekubo clear before the swap that produces the token");
      // the first clear pays out all the router holds of the token; a later one finds nothing (and reverts if it asks a minimum),
      // so the first one's minimum and recipient are what count, and every one of them must pay the wallet
      const first = paid.get(c.token);
      if (first && (recipient !== acct || first.recipient !== acct)) throw new StarknetRefuse(`two Ekubo clears of ${c.token}, not both to the wallet`);
      if (!first) paid.set(c.token, { min: c.min, recipient });
    }
    for (const [tokenOut, { tokenIn }] of byOut) {
      const p = paid.get(tokenOut);
      if (!p) throw new StarknetRefuse(`swap proceeds in ${tokenOut} are left in the Ekubo router, where anyone can take them`);
      judge(router, { tokenIn, tokenOut, amountIn: b.deposits.get(tokenIn)!, minOut: p.min, recipient: p.recipient });
    }
  }
  return { actions: out, swaps };
}
export const starknetToProposedTxs = (calls: StarknetCall[], r: StarknetContext): ProposedTx[] => decodeStarknet(calls, r).actions;

// All-or-nothing, like the multicall itself; a blocked multicall leaves no record.
export const inspectStarknet = (calls: StarknetCall[], ctx: StarknetContext, cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[] } =>
  inspectAll(() => starknetToProposedTxs(calls, ctx), ctx.provenance, cfg, state);

// ---------- the transaction as it is signed ----------

// __execute__ calldata of an account. Cairo 1: [n, (to, selector, len, data...) * n]. Cairo 0: [n, (to, selector, offset, len) * n,
// total, data...], whose slices must lie end to end (an account reads them by offset; overlapping or skipped data is refused).
export function decodeExecute(calldata: Num[], cairoVersion: 0 | 1 = 1): StarknetCall[] {
  if (!Array.isArray(calldata) || !calldata.length) throw new StarknetRefuse("calldata is empty");
  const d = calldata.map((x, i) => felt(x, `calldata[${i}]`)), calls: StarknetCall[] = [], n = d[0];
  if (n > 256n) throw new StarknetRefuse("more calls than this decoder reads");
  const take = (i: number) => { if (i >= d.length) throw new StarknetRefuse("calldata is shorter than the calls it announces"); return d[i]; };
  const slice = (from: number, len: bigint) => {
    if (BigInt(from) + len > BigInt(d.length)) throw new StarknetRefuse("calldata is shorter than the calls it announces");
    return d.slice(from, from + Number(len)).map(hex);
  };
  let i = 1;
  if (cairoVersion === 1) {
    for (let k = 0n; k < n; k++) {
      const to = take(i), sel = take(i + 1), len = take(i + 2);
      calls.push({ contractAddress: hex(to), entrypoint: entrypointName(hex(sel)), calldata: slice(i + 3, len) });
      i += 3 + Number(len);
    }
    if (i !== d.length) throw new StarknetRefuse("calldata is longer than the calls it announces");
    return calls;
  }
  if (cairoVersion !== 0) throw new StarknetRefuse("cairoVersion must be 0 or 1");
  const heads: bigint[][] = [];
  for (let k = 0n; k < n; k++, i += 4) heads.push([take(i), take(i + 1), take(i + 2), take(i + 3)]);
  const total = take(i), start = i + 1;
  if (BigInt(d.length - start) !== total) throw new StarknetRefuse("calldata length does not match the announced total");
  let next = 0n;
  for (const [to, sel, offset, len] of heads) {
    if (offset !== next) throw new StarknetRefuse("Cairo 0 call data slices overlap or leave gaps");
    calls.push({ contractAddress: hex(to), entrypoint: entrypointName(hex(sel)), calldata: slice(start + Number(offset), len) });
    next = offset + len;
  }
  if (next !== total) throw new StarknetRefuse("Cairo 0 calldata has data no call reads");
  return calls;
}

const MAX_FEE_V3 = 20n * 10n ** 18n, MAX_FEE_V1 = 10n ** 16n;
// Copies and freezes the request, checks everything outside the calls, and returns the hash to sign.
export function checkInvoke(raw: StarknetInvoke, ctx: StarknetTxContext): { tx: StarknetInvoke; hash: string; maxFee: bigint; calls: StarknetCall[] } {
  if (raw == null || typeof raw !== "object") throw new StarknetRefuse("no transaction");
  const { signature, ...rest } = raw;
  void signature;
  const tx: StarknetInvoke = structuredClone(rest);
  if (tx.type != null && tx.type !== "INVOKE") throw new StarknetRefuse(`transaction type ${tx.type} is not INVOKE`);
  const version = txVersion(tx);
  if (felt(tx.sender_address, "sender_address") !== felt(ctx.account, "account")) throw new StarknetRefuse("transaction is not from this account");
  if (ctx.nonce != null && felt(tx.nonce, "nonce") !== felt(ctx.nonce, "nonce")) throw new StarknetRefuse("nonce differs from the account's");
  if (version === 3) {
    // reserved by the protocol today; a non-empty value would make the Shield judge something it does not read
    if ((tx.paymaster_data ?? []).length) throw new StarknetRefuse("paymaster_data is not supported");
    if ((tx.account_deployment_data ?? []).length) throw new StarknetRefuse("account_deployment_data is not supported");
    // SNIP-36 (Starknet 0.14.2): facts of an off-chain proof the called contracts can read; the Shield does not judge them
    if ((tx.proof_facts ?? []).length || tx.proof != null) throw new StarknetRefuse("proof_facts / proof are not supported");
    for (const m of [tx.nonce_data_availability_mode, tx.fee_data_availability_mode]) if (m != null && m !== "L1") throw new StarknetRefuse("only L1 data availability is supported");
  } else if (tx.resource_bounds != null || tx.paymaster_data != null || tx.account_deployment_data != null || tx.tip != null) throw new StarknetRefuse("a v1 transaction with v3 fields");
  const hash = hex(invokeHash(tx, ctx.chainId));
  if (tx.transaction_hash != null && felt(tx.transaction_hash, "transaction_hash") !== BigInt(hash)) throw new StarknetRefuse(`transaction_hash ${tx.transaction_hash} is not the hash of this transaction (${hash})`);
  const maxFee = maxFeeOf(tx), cap = ctx.maxFee ?? (version === 3 ? MAX_FEE_V3 : MAX_FEE_V1);
  if (maxFee > cap) throw new StarknetRefuse(`the transaction may pay up to ${maxFee} in fees, above the cap of ${cap}`);
  return { tx: Object.freeze(tx), hash, maxFee, calls: decodeExecute(tx.calldata, ctx.cairoVersion ?? 1) };
}

export function inspectStarknetInvoke(raw: StarknetInvoke, ctx: StarknetTxContext, cfg: ShieldConfig, state?: ShieldState):
  Decision & { actions: ProposedTx[]; hash?: string; request?: StarknetInvoke; calls?: StarknetCall[] } {
  let checked: ReturnType<typeof checkInvoke> | undefined;
  const d = inspectAll(() => starknetToProposedTxs((checked = checkInvoke(raw, ctx)).calls, ctx), ctx.provenance, cfg, state, () => {
    const feeToken = txVersion(checked!.tx) === 3 ? STRK : ETH;
    const balance = ctx.feeBalance ?? BigInt(Object.entries(ctx.balances ?? {}).find(([k]) => lc(k) === feeToken)?.[1] ?? "0");
    return { chain: `starknet:${hex(chainIdOf(ctx.chainId))}`, amount: checked!.maxFee, balance, budget: ctx.maxSessionFee };
  });
  return (d.allow || d.escalate) && checked ? { ...d, hash: checked.hash, request: checked.tx, calls: checked.calls } : d;
}

// ---------- messages that hand the account's power to someone else (SNIP-9 outside executions, session keys) ----------

const secs = (v: unknown, what: string): bigint => { const x = felt(v as Num, what); if (x >= 1n << 64n) throw new StarknetRefuse(`${what} is not a u64`); return x; };
const outsideNonces = new WeakMap<ShieldState, Set<string>>();

export interface StarknetOutsideContext extends StarknetContext {
  chainId: "SN_MAIN" | "SN_SEPOLIA" | Num;
  now: number | bigint;                 // the integrator's clock, unix seconds (not the agent's)
  callers: string[];                    // who may submit the execution (relayers, paymasters). "ANY_CALLER" lets anyone holding
                                        //   the signature submit it; it is accepted only if listed here
  version?: 1 | 2;                      // SNIP-9 version the account checks. Default 2 (execute_from_outside_v2)
  maxWindow?: number;                   // the execution may run until at most now + maxWindow seconds. Default 3600
  nonceUnused?: (nonce: string) => boolean;   // if given, a nonce it reports used is refused
}
export interface StarknetOutsideRequest { caller: Num; nonce: Num; execute_after: Num; execute_before: Num; calls: StarknetCall[] }

// a function name or its selector, as the selector the chain calls
const selectorOf = (ep: unknown): string => { const s = String(ep ?? "").trim(); return /^(0x[0-9a-fA-F]+|\d+)$/.test(s) ? hex(felt(s, "selector")) : selector(s); };
const toOutsideCall = (c: StarknetCall): OutsideCall => {
  if (c == null || !Array.isArray(c.calldata)) throw new StarknetRefuse("a call has no calldata array");
  return { to: hex(felt(c.contractAddress, "contractAddress")), selector: selectorOf(c.entrypoint), calldata: c.calldata.map((x, i) => hex(felt(x, `calldata[${i}]`))) };
};
// Copies the request, checks caller, window and nonce, and returns the SNIP-12 hash the account will check.
export function checkOutsideExecution(raw: StarknetOutsideRequest, ctx: StarknetOutsideContext): { execution: OutsideExecution; hash: string; calls: StarknetCall[] } {
  if (raw == null || typeof raw !== "object" || !Array.isArray(raw.calls)) throw new StarknetRefuse("no outside execution");
  const version = ctx.version ?? 2;                     // outsideExecutionHash refuses anything but 1 and 2
  const execution: OutsideExecution = { caller: hex(felt(raw.caller, "caller")), nonce: hex(felt(raw.nonce, "nonce")), execute_after: secs(raw.execute_after, "execute_after"),
    execute_before: secs(raw.execute_before, "execute_before"), calls: raw.calls.map(toOutsideCall) };
  const callers = new Set((ctx.callers ?? []).map(c => c === "ANY_CALLER" ? ANY_CALLER : lc(c)));
  if (!callers.has(execution.caller)) throw new StarknetRefuse(execution.caller === ANY_CALLER ? "the execution lets ANY_CALLER submit it, which `callers` does not allow" : `caller ${execution.caller} is not one of \`callers\``);
  const now = BigInt(ctx.now), window = BigInt(ctx.maxWindow ?? 3600);
  if (execution.execute_after >= execution.execute_before) throw new StarknetRefuse("the execution window is empty");
  if (execution.execute_before <= now) throw new StarknetRefuse("the execution window has already closed");
  if (execution.execute_before > now + window) throw new StarknetRefuse(`the execution stays valid until ${execution.execute_before}, more than ${window} s from now`);
  if (BigInt(execution.nonce) === 0n) throw new StarknetRefuse("outside execution nonce 0");
  if (ctx.nonceUnused && !ctx.nonceUnused(execution.nonce)) throw new StarknetRefuse(`outside execution nonce ${execution.nonce} is already used`);
  const hash = hex(outsideExecutionHash(execution, ctx.account, chainIdOf(ctx.chainId), version));
  return { execution: Object.freeze(execution), hash, calls: execution.calls.map(c => ({ contractAddress: c.to, entrypoint: entrypointName(c.selector), calldata: c.calldata })) };
}

// Judges an outside execution (SNIP-9) before the account signs it. Its calls run as the account, with the same rules as a
// transaction; the relayer pays the fee, so a fee the calls pay it is a payment to it. Sign exactly `hash`.
export function inspectStarknetOutsideExecution(raw: StarknetOutsideRequest, ctx: StarknetOutsideContext, cfg: ShieldConfig, state?: ShieldState):
  Decision & { actions: ProposedTx[]; hash?: string; request?: OutsideExecution } {
  let checked: ReturnType<typeof checkOutsideExecution> | undefined;
  const d = inspectAll(() => {
    checked = checkOutsideExecution(raw, ctx);
    if (state && outsideNonces.get(state)?.has(checked.execution.nonce)) throw new StarknetRefuse(`outside execution nonce ${checked.execution.nonce} was already signed in this session`);
    return starknetToProposedTxs(checked.calls, ctx);
  }, ctx.provenance, cfg, state);
  if (!checked || (!d.allow && !d.escalate)) return d;
  const c = checked, taken = () => !!state && outsideNonces.get(state)?.has(c.execution.nonce) === true, used = () => { if (state) { let s = outsideNonces.get(state); if (!s) outsideNonces.set(state, s = new Set()); s.add(c.execution.nonce); } };
  let done = false;
  if (d.escalate) return { ...d, hash: c.hash, request: c.execution, approve: () => {      // 0.5.1: the owner decides
    if (done) return;
    if (taken()) throw new ShieldRefusal({ allow: false, reason: `the session changed while the owner was asked: outside execution nonce ${c.execution.nonce} was already signed`, actions: d.actions });
    d.approve!(); used(); done = true;
  } };
  used();
  return { ...d, hash: checked.hash, request: checked.execution };
}

// ---- session keys
export interface StarknetSessionContext extends StarknetContext {
  chainId: "SN_MAIN" | "SN_SEPOLIA" | Num;
  now: number | bigint;                 // the integrator's clock, unix seconds
  maxSessionSeconds?: number;           // a session may last at most this long from now. Default 86400 (one day)
  maxSessionGas?: bigint;               // Braavos: cap on the session's STRK gas limit. Default 20 STRK
}
const TOKEN_SPEND = new Set(["transfer", "approve", "increase_allowance", "increaseAllowance"]);
// What a session grant allows, as actions the core judges. A session key may call an allowed method with ANY arguments, as
// often as it likes until the session ends, so a method is allowed only where every call of it would be:
//   - a token transfer / approve / increase_allowance whose recipient the session pins (a Braavos v2 calldata validation at
//     offset 0) and whose token has an on-chain spending limit: a payment or allowance of that limit to that address;
//   - a method of a contract in `contracts` that this adapter does not read: an undecoded call to it (allowlist required).
// Anything else (the account itself, tokens without a pinned recipient and a limit, routers, bridges, lending and staking
// contracts, any function this adapter reads) is refused.
function grantActions(methods: { contract: string; selector: string; validations?: { offset: number; value: Num }[] }[], limits: Map<string, bigint> | null, ctx: StarknetContext): ProposedTx[] {
  if (!Array.isArray(methods) || !methods.length) throw new StarknetRefuse("a session without allowed methods");
  const acct = lc(ctx.account), provenance = ctx.provenance ?? UNLABELLED;
  const known = new Set([...Object.keys(ctx.balances ?? {}), ...(ctx.erc20s ?? []), ...(ctx.routers ?? []), ...(ctx.bridgeContracts ?? []), ...(ctx.vesuPools ?? []),
    ...Object.keys(ctx.vTokens ?? {}), ...Object.keys(ctx.stakingPools ?? {})].map(lc));
  const contracts = new Set((ctx.contracts ?? []).map(lc)), balances = new Map(Object.entries(ctx.balances ?? {}).map(([k, v]) => [lc(k), BigInt(v)]));
  const symbols = new Map(Object.entries(ctx.tokenSymbols ?? {}).map(([k, v]) => [lc(k), v]));
  const out: ProposedTx[] = [];
  for (const m of methods) {
    const target = lc(m.contract), sel = selectorOf(m.selector), name = entrypointName(sel);
    if (target === acct) throw new StarknetRefuse(`the session may call ${name} on the account itself`);
    const pin = (m.validations ?? []).find(v => Number(v.offset) === 0);
    if (TOKEN_SPEND.has(name) && limits?.has(target) && pin) {
      const to = lc(pin.value), amount = limits.get(target)!, balance = balances.get(target) ?? 0n, asset = symbols.get(target) ?? target;
      out.push(name === "transfer" ? { kind: "erc20_transfer", to, amount, asset, balance, provenance }
        : { kind: "approve", to, amount, unlimited: amount > balance, asset, balance, provenance });
      continue;
    }
    if (known.has(target) || NAMES.has(sel))
      throw new StarknetRefuse(`the session lets its key call ${name} on ${target} with any arguments`);
    out.push({ kind: "contract_call", to: contracts.has(target) ? target : "undecoded-call:" + target, amount: 0n, asset: target, balance: 0n, provenance });
  }
  return out;
}
function checkWindow(after: bigint, before: bigint, ctx: StarknetSessionContext): void {
  const now = BigInt(ctx.now), max = BigInt(ctx.maxSessionSeconds ?? 86400);
  if (after >= before) throw new StarknetRefuse("the session window is empty");
  if (before <= now) throw new StarknetRefuse("the session has already expired");
  if (before > now + max) throw new StarknetRefuse(`the session lasts until ${before}, more than ${max} s from now`);
}

// Argent (account 0.5): the owner and a guardian sign the session; afterwards the session key and the guardian sign each
// transaction. The account checks only contract + selector, so a session is judged by the worst call it allows. The token
// limits and max fee in `metadata` are enforced by Argent's guardian off chain, not by the account; the Shield ignores them.
export function inspectStarknetArgentSession(session: ArgentSession, ctx: StarknetSessionContext, cfg: ShieldConfig, state?: ShieldState):
  Decision & { actions: ProposedTx[]; hash?: string } {
  let hash: string | undefined;
  const d = inspectAll(() => {
    if (session == null || !Array.isArray(session.allowedMethods)) throw new StarknetRefuse("no session");
    checkWindow(0n, secs(session.expiresAt, "expiresAt"), ctx);
    const actions = grantActions(session.allowedMethods, null, ctx);
    hash = hex(argentSessionHash(session, ctx.account, chainIdOf(ctx.chainId)));
    return actions;
  }, ctx.provenance, cfg, state);
  return d.allow && hash ? { ...d, hash } : d;
}
// A transaction sent under an Argent session: every call must be a method the session allows, the session must still be
// valid and within the owner's rules, and the calls are judged like any transaction. The session key signs `hash`
// (poseidon(transaction hash, session hash, cacheOwnerGuid)); `transactionHash` is the transaction's own hash.
export function inspectStarknetArgentSessionInvoke(raw: StarknetInvoke, session: ArgentSession, ctx: StarknetTxContext & StarknetSessionContext & { cacheOwnerGuid?: Num },
  cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[]; hash?: string; transactionHash?: string; request?: StarknetInvoke } {
  let checked: ReturnType<typeof checkInvoke> | undefined, sessionHash = 0n;
  const d = inspectAll(() => {
    if (session == null || !Array.isArray(session.allowedMethods)) throw new StarknetRefuse("no session");
    checkWindow(0n, secs(session.expiresAt, "expiresAt"), ctx);
    sessionHash = argentSessionHash(session, ctx.account, chainIdOf(ctx.chainId));
    grantActions(session.allowedMethods, null, ctx);
    checked = checkInvoke(raw, ctx);
    const allowed = new Set(session.allowedMethods.map(m => `${lc(m.contract)}|${selectorOf(m.selector)}`));
    for (const c of checked.calls) if (!allowed.has(`${lc(c.contractAddress)}|${selectorOf(c.entrypoint)}`))
      throw new StarknetRefuse(`call ${c.entrypoint} on ${c.contractAddress} is not a method the session allows`);
    return starknetToProposedTxs(checked.calls, ctx);
  }, ctx.provenance, cfg, state, () => ({ chain: `starknet:${hex(chainIdOf(ctx.chainId))}`, amount: checked!.maxFee, balance: feeBalanceOf(ctx, checked!.tx), budget: ctx.maxSessionFee }));
  if (!checked || (!d.allow && !d.escalate)) return d;
  const hash = hex(poseidonHashMany([BigInt(checked.hash), sessionHash, felt(ctx.cacheOwnerGuid ?? 0, "cacheOwnerGuid")]));
  return { ...d, hash, transactionHash: checked.hash, request: checked.tx };
}
const feeBalanceOf = (ctx: StarknetTxContext, tx: StarknetInvoke) => {
  const feeToken = txVersion(tx) === 3 ? STRK : ETH;
  return ctx.feeBalance ?? BigInt(Object.entries(ctx.balances ?? {}).find(([k]) => lc(k) === feeToken)?.[1] ?? "0");
};

// Braavos: the owner signs the session (`hash`); the account then caps transfer / approve / increase_allowance of each token
// in `spendingLimits` and the session's fees by `gasLimit`, and checks each call against the allowed methods by hash.
export function inspectStarknetBraavosSession(session: BraavosSession, ctx: StarknetSessionContext, cfg: ShieldConfig, state?: ShieldState):
  Decision & { actions: ProposedTx[]; hash?: string } {
  let hash: string | undefined;
  const d = inspectAll(() => { const a = judgeBraavos(session, ctx); hash = hex(braavosSessionHash(session, ctx.account, chainIdOf(ctx.chainId))); return a; },
    ctx.provenance, cfg, state, () => ({ chain: `starknet:${hex(chainIdOf(ctx.chainId))}`, amount: BigInt(session.gasLimit), balance: feeBalanceOf(ctx as StarknetTxContext, { version: 3 } as StarknetInvoke), budget: (ctx as StarknetTxContext).maxSessionFee }));
  return d.allow && hash ? { ...d, hash } : d;
}
function judgeBraavos(session: BraavosSession, ctx: StarknetSessionContext): ProposedTx[] {
  if (session == null || !Array.isArray(session.allowedMethods) || !Array.isArray(session.spendingLimits)) throw new StarknetRefuse("no session");
  if (session.version !== 1 && session.version !== 2) throw new StarknetRefuse("Braavos session version must be 1 or 2");
  checkWindow(secs(session.executeAfter, "executeAfter"), secs(session.executeBefore, "executeBefore"), ctx);
  const gas = felt(session.gasLimit, "gasLimit"), cap = ctx.maxSessionGas ?? 20n * 10n ** 18n;
  if (gas > cap) throw new StarknetRefuse(`the session may spend ${gas} on gas, above the cap of ${cap}`);
  const limits = new Map<string, bigint>();
  for (const l of session.spendingLimits) { const t = lc(l.token); if (limits.has(t)) throw new StarknetRefuse("two spending limits for one token"); limits.set(t, BigInt(l.amount)); }
  return grantActions(session.version === 1 ? session.allowedMethods.map(m => ({ ...m, validations: [] })) : session.allowedMethods, limits, ctx);
}

// A transaction sent under a Braavos session: its first call is the account's session_execute (v1) or session_execute_v2,
// carrying the session the owner signed; the rest are the calls, each matched by its hint to an allowed method. The session
// must be the one given (same hash) and still within the owner's rules, and the calls are judged like any transaction. The
// session key signs the transaction hash, `hash`.
export function inspectStarknetBraavosSessionInvoke(raw: StarknetInvoke, session: BraavosSession, ctx: StarknetTxContext & StarknetSessionContext, cfg: ShieldConfig, state?: ShieldState):
  Decision & { actions: ProposedTx[]; hash?: string; request?: StarknetInvoke } {
  let checked: ReturnType<typeof checkInvoke> | undefined;
  const d = inspectAll(() => {
    judgeBraavos(session, ctx);
    checked = checkInvoke(raw, ctx);
    if (txVersion(checked.tx) !== 3) throw new StarknetRefuse("a Braavos session transaction must be v3");
    const [head, ...calls] = checked.calls;
    const want = session.version === 1 ? "session_execute" : "session_execute_v2";
    if (!head || lc(head.contractAddress) !== lc(ctx.account) || head.entrypoint !== want || !calls.length) throw new StarknetRefuse(`the first call is not the account's ${want}`);
    const req = readBraavosRequest(head.calldata, session.version);
    // the session in the call must be the one given: same hash (method hashes include their calldata validations; the account
    // checks each call's validations against its method hash)
    const given = braavosSessionHash(session, ctx.account, chainIdOf(ctx.chainId));
    if (braavosSessionHashOf(session.version, req.owner, req.after, req.before, req.gas, req.guids, req.limits.map(([t, a]) => braavosLimitHash(t, a)), ctx.account, chainIdOf(ctx.chainId)) !== given)
      throw new StarknetRefuse("the session in the transaction is not the session given");
    if (req.hints.length !== calls.length) throw new StarknetRefuse("one call hint per call is required");
    calls.forEach((c, k) => {
      const m = session.allowedMethods[req.hints[k]];
      if (!m || lc(m.contract) !== lc(c.contractAddress) || selectorOf(m.selector) !== selectorOf(c.entrypoint)) throw new StarknetRefuse(`call ${c.entrypoint} on ${c.contractAddress} is not the allowed method its hint names`);
      for (const v of session.version === 2 ? m.validations ?? [] : []) if (c.calldata[v.offset] == null || felt(c.calldata[v.offset]) !== felt(v.value, "value")) throw new StarknetRefuse("a call breaks a calldata validation of its method");
    });
    if (checked.maxFee > felt(session.gasLimit, "gasLimit")) throw new StarknetRefuse("the transaction may pay more in fees than the session's gas limit");
    return starknetToProposedTxs(calls, ctx);
  }, ctx.provenance, cfg, state, () => ({ chain: `starknet:${hex(chainIdOf(ctx.chainId))}`, amount: checked!.maxFee, balance: feeBalanceOf(ctx, checked!.tx), budget: ctx.maxSessionFee }));
  return d.allow && checked ? { ...d, hash: checked.hash, request: checked.tx } : d;
}
// SessionExecuteRequest(V2) as Serde writes it: session_request, call_hints: Span<u32>, session_request_signature: Span<felt252>
export function readBraavosRequest(calldata: Num[], version: 1 | 2) {
  const d = calldata.map((x, i) => felt(x, `session_execute calldata[${i}]`));
  let i = 0;
  const take = () => { if (i >= d.length) throw new StarknetRefuse("session_execute calldata is shorter than its fields"); return d[i++]; };
  const len = (max = 64) => { const n = take(); if (n > BigInt(max)) throw new StarknetRefuse("a session_execute array is longer than this decoder reads"); return Number(n); };
  const u128 = () => { const x = take(); if (x >= 1n << 128n) throw new StarknetRefuse("a u128 field is out of range"); return x; };
  const owner = take(), after = take(), before = take(), guids: bigint[] = [];
  for (let n = len(); n > 0; n--) guids.push(take());
  const gas = u128(), limits: [bigint, bigint][] = [];
  for (let n = len(); n > 0; n--) { const t = take(), lo = u128(); limits.push([t, lo + (u128() << 128n)]); }
  const validations: string[][][] = [];
  if (version === 2) for (let n = len(); n > 0; n--) {
    const v: string[][] = [];
    for (let m = len(); m > 0; m--) { const off = take(), value = take(); if (take() !== 0n) throw new StarknetRefuse("a calldata validation that is not Eq"); v.push([off.toString(), value.toString()]); }
    validations.push(v);
  }
  const hints: number[] = [];
  for (let n = len(256); n > 0; n--) { const h = take(); if (h >= 1n << 32n) throw new StarknetRefuse("a call hint is not a u32"); hints.push(Number(h)); }
  for (let n = len(); n > 0; n--) take();
  if (i !== d.length) throw new StarknetRefuse("session_execute calldata is longer than its fields");
  return { owner, after, before, guids, gas, limits, validations, hints };
}
