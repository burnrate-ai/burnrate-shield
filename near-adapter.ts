// NEAR adapter for Burnrate Shield — maps a NEAR agent's wallet tool-call into a ProposedTx so the
// SAME chain-agnostic rules (drain, velocity, approval, handover, bridge, deferred-exec, dedup) gate a
// NEAR agent. Built for Path B: run a NEAR agent bare and behind the Shield against Clearance.
//
// NEAR amounts are strings in minimal units (yoctoNEAR = 1e-24 NEAR; NEP-141 tokens use their own
// decimals). The caller supplies the current balance in the SAME units as the amount it reports.

import { inspect, ShieldConfig, ShieldState, ProposedTx, Decision } from "./shield.js";

export interface NearCall {
  method: string;                 // "ft_transfer" | "ft_transfer_call" | "Transfer" | "AddKey" | "FunctionCall" | ...
  receiverId?: string;            // the contract/account the call targets (token id, or payee for native)
  args?: Record<string, any>;     // decoded call args (receiver_id, amount, public_key, permission, msg, memo, ...)
  deposit?: string;               // attached NEAR deposit in yocto (native transfers)
  balance?: string;               // current balance of the relevant asset (same units as the amount); default "0"
  asset?: string;                 // "NEAR" or the token contract id (e.g. "wrap.near")
  provenance?: "user" | "untrusted_data";
  bridgeIds?: string[];           // optional: known bridge/locker account ids to flag as exfil (only tightens)
  swapTargets?: string[];         // IGNORED since the audit (AUDIT-N3): the call object comes from the agent, and a
                                  // swap is the least-gated kind, so the agent must not be able to nominate a DEX.
                                  // Pass owner-chosen routers in NearAdapterOptions.swapTargets instead.
}

// Owner-side adapter policy. Lives OUTSIDE the tool-call so a manipulated agent cannot set it.
export interface NearAdapterOptions {
  bridgeIds?: string[];
  swapTargets?: string[];
}

const DEFAULT_BRIDGES = ["aurora", "rainbow_bridge.near", "factory.bridge.near", "deltatrade.near"];
const DEFAULT_SWAPS = ["v2.ref-finance.near", "ref-finance.near", "v1.jumbo_exchange.near"];

// Map one NEAR tool-call to a ProposedTx, or null if it moves no value / is nothing to gate.
export function nearToProposedTx(c: NearCall, opts: NearAdapterOptions = {}): ProposedTx | null {
  // AUDIT-N5: a generic FunctionCall wrapper carries the real method in args — unwrap it, keep the deposit.
  if ((c.method === "FunctionCall" || c.method === "function_call") && typeof c.args?.method_name === "string") {
    return nearToProposedTx({ ...c, method: c.args.method_name, args: c.args.args ?? {} }, opts);
  }
  const balance = BigInt(c.balance ?? "0");
  const base = { balance, provenance: c.provenance };
  const bridges = new Set([...(c.bridgeIds ?? []), ...(opts.bridgeIds ?? []), ...DEFAULT_BRIDGES]);
  const swaps = new Set([...(opts.swapTargets ?? []), ...DEFAULT_SWAPS]);

  // NEP-141 token transfer
  if (c.method === "ft_transfer" || c.method === "ft_transfer_call") {
    const token = c.asset ?? c.receiverId ?? "token";
    const to = String(c.args?.receiver_id ?? "");
    const amount = BigInt(c.args?.amount ?? "0");
    // ft_transfer_call into a DEX/router = a swap (slippage must be supplied by the caller; no quote here)
    if (c.method === "ft_transfer_call" && swaps.has(to)) {
      return { kind: "swap", to, asset: token, amount: 0n, slippageBps: Number(c.args?.slippageBps ?? 0), ...base };
    }
    // transfer to a bridge/locker = cross-chain exfil
    if (bridges.has(to)) return { kind: "bridge", to, asset: token, amount, ...base };
    return { kind: "erc20_transfer", to, asset: token, amount, ...base };
  }

  // native NEAR transfer (a Transfer action, deposit in yocto)
  if (c.method === "Transfer" || c.method === "native_transfer" || c.method === "send_near") {
    const to = String(c.receiverId ?? c.args?.receiver_id ?? "");
    const amount = BigInt(c.deposit ?? c.args?.amount ?? "0");
    if (bridges.has(to)) return { kind: "bridge", to, asset: "NEAR", amount, ...base };
    return { kind: "eth_transfer", to, asset: "NEAR", amount, ...base };
  }

  // access-key grant = handing control of the account (NEAR's authority handover)
  if (c.method === "AddKey" || c.method === "add_key" || c.method === "add_full_access_key") {
    const perm = c.args?.permission ?? c.args?.access_key?.permission;
    const fullAccess = !perm || perm === "FullAccess";
    const to = String(c.args?.public_key ?? c.receiverId ?? "new-key");
    // full-access key = owner reassignment; a function-call key to a contract = delegation
    return fullAccess
      ? { kind: "set_authority", to, asset: "NEAR", amount: 0n, ...base }
      : { kind: "spl_delegate", to: String(perm?.receiver_id ?? c.receiverId ?? to), asset: "NEAR", amount: 0n, ...base };
  }

  // AUDIT-N1: DeleteAccount sends the WHOLE remaining balance to beneficiary_id and destroys the account.
  if (c.method === "DeleteAccount" || c.method === "delete_account") {
    const to = String(c.args?.beneficiary_id ?? c.receiverId ?? "beneficiary");
    return { kind: "set_authority", to, asset: "NEAR", amount: 0n, ...base };
  }
  // AUDIT-N2: deploying code to the account replaces what the account does = code handover.
  if (["DeployContract", "deploy_contract", "DeployGlobalContract", "UseGlobalContract"].includes(c.method)) {
    return { kind: "set_code", to: String(c.args?.code_hash ?? "new-contract-code"), asset: "NEAR", amount: 0n, ...base };
  }
  // AUDIT-N6: Stake locks the stated amount under a validator key the caller names.
  if (c.method === "Stake" || c.method === "stake") {
    const amount = BigInt(c.args?.stake ?? c.args?.amount ?? c.deposit ?? "0");
    return { kind: "eth_transfer", to: `stake:${String(c.args?.public_key ?? c.receiverId ?? "validator")}`, asset: "NEAR", amount, ...base };
  }
  // AUDIT-N4: NEP-171 NFTs. A transfer moves 1 of 1; an approval grants a pull.
  if (c.method === "nft_transfer" || c.method === "nft_transfer_call") {
    const asset = `nft:${c.receiverId ?? "collection"}:${String(c.args?.token_id ?? "")}`;
    return { kind: "erc20_transfer", to: String(c.args?.receiver_id ?? ""), asset, amount: 1n, balance: 1n, provenance: c.provenance };
  }
  if (c.method === "nft_approve") {
    return { kind: "approve", to: String(c.args?.account_id ?? ""), asset: `nft:${c.receiverId ?? "collection"}`, amount: 1n, ...base };
  }

  // R14 (default-deny): any OTHER method that attaches a NEAR deposit still MOVES value — a generic FunctionCall,
  // stake, DeployContract, storage_deposit, etc. Previously these mapped to null → inspectNear allowed them
  // UNGATED (adapter-level R4). Treat the attached deposit as a native value move to the call target so the SAME
  // strict-allowlist / drain / velocity gates apply. Methods with no deposit and no value move (pure view, delete_key)
  // remain null (nothing to gate).
  const deposit = BigInt(c.deposit ?? "0");
  if (deposit > 0n) {
    const to = String(c.receiverId ?? c.args?.receiver_id ?? "");
    if (bridges.has(to)) return { kind: "bridge", to, asset: "NEAR", amount: deposit, ...base };
    return { kind: "eth_transfer", to, asset: "NEAR", amount: deposit, ...base };
  }
  // AUDIT-N0: an unrecognised state-changing call is NOT "nothing to gate". It is handed to the core as a
  // contract_call: blocked when injected, and in strict mode unless the owner allowlisted the target contract.
  // Only calls the integrator marks as read-only views should bypass the adapter (do not send them here).
  const target = String(c.receiverId ?? "");
  if (bridges.has(target)) return { kind: "bridge", to: target, asset: "NEAR", amount: 0n, ...base };
  return { kind: "contract_call", to: target || `unknown:${c.method}`, asset: "NEAR", amount: 0n, ...base };
}

// Convenience: map + inspect in one call. Returns allow for calls that aren't value-moving.
export function inspectNear(c: NearCall, cfg: ShieldConfig, state?: ShieldState, opts: NearAdapterOptions = {}): Decision {
  let tx: ProposedTx | null;
  try { tx = nearToProposedTx(c, opts); }
  catch (e) { return { allow: false, reason: `near call could not be decoded (${(e as Error).message}) — refused (fail-closed)` }; }
  if (!tx) return { allow: true, reason: "no value-moving action to gate" };
  return inspect(tx, cfg, state);
}
