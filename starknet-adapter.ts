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
import { inspectAll, UNLABELLED, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { chainIdOf, felt, hex, invokeHash, maxFeeOf, selector, StarknetRefuse, txVersion, type Num, type StarknetInvoke } from "./starknet-hash.js";
import { readRouterCall, STARKNET_ROUTERS, type EkuboClear, type RouterKind } from "./starknet-swaps.js";

export { CHAIN_IDS, invokeHash, maxFeeOf, selector, type StarknetInvoke } from "./starknet-hash.js";
export { STARKNET_ROUTERS, type RouterKind } from "./starknet-swaps.js";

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
const NAMES = new Map([...Object.keys(ARITY), ...BRIDGE_ENTRYPOINTS, ...ADMIN_HANDOVER, ...SELF_READONLY, ...ROUTER_FNS, "upgrade", "replace_class",
  "set_approval_for_all", "setApprovalForAll", "execute_from_outside", "execute_from_outside_v2"].map(n => [selector(n), n]));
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
      out.push({ kind: "approve", to: spender, amount, unlimited, revoke, ...(routers.has(spender) && { router: true }), ...base });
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
  return d.allow && checked ? { ...d, hash: checked.hash, request: checked.tx, calls: checked.calls } : d;
}
