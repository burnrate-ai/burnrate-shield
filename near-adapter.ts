// EXPERIMENTAL. NEAR adapter for Burnrate Shield: maps a NEAR agent's wallet tool-call into a ProposedTx so the SAME
// rules gate a NEAR agent. It reads a DESCRIPTION of the call, not the bytes that get signed (unlike the EVM and Solana
// decoders), so the integrator must build the transaction from the same object.
//
// Amounts are strings in minimal units (yoctoNEAR = 1e-24 NEAR; NEP-141 tokens use their own decimals).

import { inspectAll, UNLABELLED, type ShieldConfig, type ShieldState, type ProposedTx, type Decision } from "./shield.js";

// The call as the agent proposes it. Nothing here is trusted beyond "this is what will be executed".
export interface NearCall {
  method: string;                 // "ft_transfer" | "ft_transfer_call" | "Transfer" | "AddKey" | "FunctionCall" | ...
  receiverId?: string;            // the contract/account the call targets (token id, or payee for native)
  args?: Record<string, any>;     // decoded call args (receiver_id, amount, public_key, permission, msg, memo, ...)
  deposit?: string;               // attached NEAR deposit in yocto (native transfers)
}

// What the INTEGRATOR supplies from sources the agent cannot edit.
export interface NearContext {
  provenance?: string;                    // omitted = untrusted
  balances: Record<string, string>;       // "NEAR" and token contract ids -> balance. A token absent here cannot be moved
  bridgeIds?: string[];
  swapTargets?: string[];                 // DEX contracts the owner uses. None by default
  // Worst-case loss of a swap against YOUR quote, in bps, worked out from `args.msg`. Omitted or undefined = the swap is
  // refused: the message names the pools and the minimum output, and this adapter does not read it.
  swapLossBps?: (call: NearCall) => number | undefined;
}

const DEFAULT_BRIDGES = ["aurora", "rainbow_bridge.near", "factory.bridge.near", "deltatrade.near"];

// Map one NEAR tool-call to a ProposedTx.
export function nearToProposedTx(c: NearCall, ctx: NearContext): ProposedTx {
  // AUDIT-N5: a generic FunctionCall wrapper carries the real method in args — unwrap it, keep the deposit.
  if ((c.method === "FunctionCall" || c.method === "function_call") && typeof c.args?.method_name === "string") {
    return nearToProposedTx({ ...c, method: c.args.method_name, args: c.args.args ?? {} }, ctx);
  }
  const provenance = ctx.provenance ?? UNLABELLED;
  const held = (asset: string) => {
    if (!Object.hasOwn(ctx.balances ?? {}, asset)) throw new Error(`balance of ${asset} is unknown`);
    return BigInt(ctx.balances[asset]);
  };
  const none = { amount: 0n, balance: 0n, provenance };
  const deposit = BigInt(c.deposit ?? "0");
  const bridges = new Set([...(ctx.bridgeIds ?? []), ...DEFAULT_BRIDGES]);
  const native = (to: string, amount: bigint): ProposedTx =>
    ({ kind: bridges.has(to) ? "bridge" : "eth_transfer", to, asset: "NEAR", amount, balance: held("NEAR"), provenance });

  // NEP-141 token transfer. The token is the contract being called, not a label the agent supplies.
  if (c.method === "ft_transfer" || c.method === "ft_transfer_call") {
    const token = String(c.receiverId ?? "");
    if (deposit > 1n) throw new Error("more than 1 yoctoNEAR attached to a token transfer");
    const to = String(c.args?.receiver_id ?? ""), amount = BigInt(c.args?.amount ?? "0");
    const base = { to, asset: token, amount, balance: held(token), provenance };
    if (c.method === "ft_transfer_call" && (ctx.swapTargets ?? []).includes(to)) {
      return { kind: "swap", slippageBps: ctx.swapLossBps?.(c) ?? 10000, ...base };
    }
    return { kind: bridges.has(to) ? "bridge" : "erc20_transfer", ...base };
  }

  // native NEAR transfer (a Transfer action, deposit in yocto)
  if (c.method === "Transfer" || c.method === "native_transfer" || c.method === "send_near") {
    return native(String(c.receiverId ?? c.args?.receiver_id ?? ""), BigInt(c.deposit ?? c.args?.amount ?? "0"));
  }

  // access-key grant = handing control of the account (NEAR's authority handover)
  if (c.method === "AddKey" || c.method === "add_key" || c.method === "add_full_access_key") {
    const perm = c.args?.permission ?? c.args?.access_key?.permission;
    const fullAccess = !perm || perm === "FullAccess";
    const to = String(c.args?.public_key ?? c.receiverId ?? "new-key");
    // Any new key signs for the account without the guard. A function-call key is judged by its contract.
    return { kind: "set_authority", to: fullAccess ? to : String(perm?.receiver_id ?? to), asset: "NEAR", ...none };
  }

  // AUDIT-N1: DeleteAccount sends the WHOLE remaining balance to beneficiary_id and destroys the account.
  if (c.method === "DeleteAccount" || c.method === "delete_account") {
    const to = String(c.args?.beneficiary_id ?? c.receiverId ?? "beneficiary");
    return { kind: "set_authority", to, asset: "NEAR", ...none };
  }
  // AUDIT-N2: deploying code to the account replaces what the account does = code handover.
  if (["DeployContract", "deploy_contract", "DeployGlobalContract", "UseGlobalContract"].includes(c.method)) {
    return { kind: "set_code", to: String(c.args?.code_hash ?? "new-contract-code"), asset: "NEAR", ...none };
  }
  // AUDIT-N6: Stake locks the stated amount under a validator key the caller names.
  if (c.method === "Stake" || c.method === "stake") {
    const amount = BigInt(c.args?.stake ?? c.args?.amount ?? c.deposit ?? "0");
    return { kind: "eth_transfer", to: `stake:${String(c.args?.public_key ?? c.receiverId ?? "validator")}`, asset: "NEAR", amount, balance: held("NEAR"), provenance };
  }
  // AUDIT-N4: NEP-171 NFTs. A transfer moves 1 of 1; an approval grants a pull.
  if (c.method === "nft_transfer" || c.method === "nft_transfer_call") {
    if (deposit > 1n) throw new Error("more than 1 yoctoNEAR attached to an NFT transfer");
    const asset = `nft:${c.receiverId ?? "collection"}:${String(c.args?.token_id ?? "")}`;
    return { kind: "erc20_transfer", to: String(c.args?.receiver_id ?? ""), asset, amount: 1n, balance: 1n, provenance };
  }
  if (c.method === "nft_approve") {
    return { kind: "approve", to: String(c.args?.account_id ?? ""), asset: `nft:${c.receiverId ?? "collection"}`, amount: 1n, balance: 1n, provenance };
  }

  // AUDIT-N0: anything else is an unclassified call: refused unless the owner allowlisted the target contract. An attached
  // deposit goes through the transfer gates as well. Read-only views should not be sent here.
  const target = String(c.receiverId ?? "");
  if (bridges.has(target)) return native(target, deposit);
  return { kind: "contract_call", to: target || `unknown:${c.method}`, asset: "NEAR", amount: deposit, balance: deposit > 0n ? held("NEAR") : 0n, provenance };
}

export const inspectNear = (c: NearCall, ctx: NearContext, cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[] } =>
  inspectAll(() => [nearToProposedTx(c, ctx)], ctx.provenance, cfg, state);
