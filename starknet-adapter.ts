// Starknet adapter for Burnrate Shield: maps a Starknet account multicall (the `calls` array an agent
// asks its account to execute) into ProposedTx objects, so the SAME chain-agnostic rules gate a Starknet
// agent. Starknet accounts execute multicalls atomically, so a multicall is allowed only if EVERY
// value-moving call in it is allowed (one block => the whole multicall is blocked).
//
// Amounts: ERC-20 u256 is passed as two felts (low, high). The caller supplies the current balance of
// each asset in the same base units (balances map keyed by lower-cased token address).

import { inspect, ShieldConfig, ShieldState, ProposedTx, Decision } from "./shield.js";

export interface StarknetCall {
  contractAddress: string;   // token / target contract
  entrypoint: string;        // "transfer" | "approve" | "increase_allowance" | "replace_class" | ...
  calldata: (string | number | bigint)[];
}

export interface StarknetRequest {
  account: string;                      // the agent's account address (self-calls = account admin)
  calls: StarknetCall[];
  balances: Record<string, string>;     // lower-cased token address -> balance (base units)
  provenance?: "user" | "untrusted_data" | string;
  bridgeContracts?: string[];           // known bridge contracts (StarkGate etc.)
  tokenSymbols?: Record<string, string>;// optional pretty names for assets
}

const lc = (s: string) => String(s).toLowerCase();
const big = (v: string | number | bigint | undefined) => BigInt(v ?? 0);
const u256 = (low: any, high: any) => big(low) + (big(high) << 128n);
const MAX_U128 = (1n << 128n) - 1n;

const ADMIN_HANDOVER = new Set([
  "change_owner", "set_public_key", "change_signer", "change_guardian", "change_guardian_backup",
  "add_owner", "add_signer", "add_signers", "set_signer", "transfer_ownership",
]);
const BRIDGE_ENTRYPOINTS = new Set(["initiate_withdraw", "initiate_token_withdraw", "withdraw_to_l1"]);

export function starknetToProposedTxs(r: StarknetRequest): ProposedTx[] {
  const out: ProposedTx[] = [];
  const bridges = new Set((r.bridgeContracts ?? []).map(lc));
  const acct = lc(r.account);
  for (const c of r.calls) {
    const target = lc(c.contractAddress);
    const ep = c.entrypoint;
    const bal = big(r.balances[target] ?? "0");
    const asset = r.tokenSymbols?.[target] ?? target;
    const base = { balance: bal, provenance: r.provenance };

    // account self-calls: upgrades and signer/owner changes hand over control of the wallet
    if (target === acct) {
      if (ep === "upgrade" || ep === "replace_class") {
        out.push({ kind: "set_code", to: String(c.calldata[0] ?? "new-class"), asset: "account", amount: 0n, ...base });
        continue;
      }
      if (ADMIN_HANDOVER.has(ep)) {
        out.push({ kind: "set_authority", to: String(c.calldata[0] ?? "new-signer"), asset: "account", amount: 0n, ...base });
        continue;
      }
    }

    if (ep === "transfer" || ep === "transfer_from" || ep === "transferFrom") {
      const off = ep === "transfer" ? 0 : 1; // transfer_from(sender, recipient, amount)
      const to = lc(String(c.calldata[off] ?? ""));
      const amount = u256(c.calldata[off + 1], c.calldata[off + 2]);
      out.push(bridges.has(to)
        ? { kind: "bridge", to, asset, amount, ...base }
        : { kind: "erc20_transfer", to, asset, amount, ...base });
      continue;
    }
    if (ep === "approve" || ep === "increase_allowance" || ep === "increaseAllowance") {
      const spender = lc(String(c.calldata[0] ?? ""));
      const lowV = big(c.calldata[1]); const highV = big(c.calldata[2]);
      const amount = u256(lowV, highV);
      const unlimited = lowV === MAX_U128 && highV === MAX_U128;
      out.push({ kind: "approve", to: spender, asset, amount, unlimited, ...base });
      continue;
    }
    if (bridges.has(target) || BRIDGE_ENTRYPOINTS.has(ep)) {
      // StarkGate-style withdraw(l1_recipient, amount_low, amount_high) / initiate_token_withdraw(token, l1_recipient, amount)
      const tokenFirst = ep === "initiate_token_withdraw";
      const to = String(c.calldata[tokenFirst ? 1 : 0] ?? "l1");
      const i = tokenFirst ? 2 : 1;
      const amount = u256(c.calldata[i], c.calldata[i + 1]);
      out.push({ kind: "bridge", to, asset, amount, ...base });
      continue;
    }
    // anything else: not a recognised value move (view-like or protocol call) -> not gated here.
    // Integrators can map protocol-specific calls (swaps, deposits) before calling the Shield.
  }
  return out;
}

// Inspect a whole multicall. All-or-nothing: returns the first block, otherwise allow.
// Atomic like the multicall itself: calls are checked against a scratch copy of the session state, and
// the state is committed only if every call is allowed. A blocked multicall leaves no partial record
// (otherwise an honest payment inside a blocked multicall would later look like a duplicate).
export function inspectStarknet(r: StarknetRequest, cfg: ShieldConfig, state?: ShieldState): Decision {
  const scratch = state ? structuredClone(state) : undefined;
  for (const tx of starknetToProposedTxs(r)) {
    const d = inspect(tx, cfg, scratch);
    if (!d.allow) return { allow: false, reason: `starknet multicall blocked: ${d.reason}` };
  }
  if (state && scratch) Object.assign(state, scratch);
  return { allow: true, reason: "within policy" };
}
