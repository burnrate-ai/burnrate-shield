// EXPERIMENTAL. Starknet adapter for Burnrate Shield: maps a Starknet account multicall (the `calls` array an agent
// asks its account to execute) into ProposedTx objects, so the SAME chain-agnostic rules gate a Starknet
// agent. Starknet accounts execute multicalls atomically, so a multicall is allowed only if EVERY
// value-moving call in it is allowed (one block => the whole multicall is blocked).
//
// Amounts: ERC-20 u256 is passed as two felts (low, high). The caller supplies the current balance of
// each asset in the same base units (balances map keyed by lower-cased token address).

import { inspectAll, UNLABELLED, type ShieldConfig, type ShieldState, type ProposedTx, type Decision } from "./shield.js";

export interface StarknetCall {
  contractAddress: string;   // token / target contract
  entrypoint: string;        // "transfer" | "approve" | "increase_allowance" | "replace_class" | ...
  calldata: (string | number | bigint)[];
}

// What the INTEGRATOR supplies from sources the agent cannot edit.
export interface StarknetContext {
  account: string;                      // the agent's account address (self-calls = account admin)
  balances: Record<string, string>;     // lower-cased token address -> balance (base units)
  erc20s?: string[];                    // tokens the integrator KNOWS are ERC-20: approve(x, 0) is a revoke only on these
  provenance?: string;                  // omitted = untrusted
  bridgeContracts?: string[];           // known bridge contracts (StarkGate etc.)
  tokenSymbols?: Record<string, string>;// optional pretty names for assets
}

// AUDIT-S1: canonical felt. "0x00A11CE", "0xa11ce", 659918 and 659918n are the same address; before this the
// adapter compared raw strings, so a zero-padded self-address was not recognised as the account and an
// upgrade()/change_owner() on it went through ungated. Non-numeric labels fall back to lower-case.
export function normFelt(v: unknown): string {
  const raw = String(v ?? "").trim();
  try { if (raw !== "" && /^(0x[0-9a-fA-F]+|\d+)$/.test(raw)) return "0x" + BigInt(raw).toString(16); } catch { /* label */ }
  return raw.toLowerCase();
}
const lc = (s: unknown) => normFelt(s);
const big = (v: string | number | bigint | undefined) => BigInt(v ?? 0);
const u256 = (low: any, high: any) => big(low) + (big(high) << 128n);

const ADMIN_HANDOVER = new Set([
  "change_owner", "set_public_key", "change_signer", "change_guardian", "change_guardian_backup",
  "add_owner", "add_signer", "add_signers", "set_signer", "transfer_ownership",
]);
const BRIDGE_ENTRYPOINTS = new Set(["initiate_withdraw", "initiate_token_withdraw", "withdraw_to_l1"]);
// read-only account entrypoints that may appear in a multicall and change nothing
const SELF_READONLY = new Set(["get_public_key", "getPublicKey", "is_valid_signature", "isValidSignature",
  "supports_interface", "supportsInterface", "get_owner", "get_guardian", "is_valid_outside_execution_nonce"]);

export function starknetToProposedTxs(calls: StarknetCall[], r: StarknetContext): ProposedTx[] {
  const out: ProposedTx[] = [];
  const bridges = new Set((r.bridgeContracts ?? []).map(lc));
  const acct = lc(r.account);
  const erc20s = new Set((r.erc20s ?? []).map(lc));
  const balances: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.balances ?? {})) balances[lc(k)] = v;
  for (const c of calls) {
    const target = lc(c.contractAddress);
    const ep = c.entrypoint;
    const bal = big(balances[target] ?? "0");
    const asset = r.tokenSymbols?.[target] ?? target;
    const base = { balance: bal, provenance: r.provenance ?? UNLABELLED };

    // account self-calls: upgrades and signer/owner changes hand over control of the wallet
    if (target === acct) {
      if (ep === "upgrade" || ep === "replace_class") {
        out.push({ kind: "set_code", to: String(c.calldata[0] ?? "new-class"), asset: "account", amount: 0n, ...base });
        continue;
      }
      if (SELF_READONLY.has(ep)) continue;
      // AUDIT-S2/S3/S4: EVERY other self-call is account administration (signer/guardian/owner change in any
      // spelling — setPublicKey, escape_owner, trigger_escape_*, session keys — or execute_from_outside*, whose
      // nested calls this adapter does not decode). Default-deny: treat as a control handover. The calldata layout
      // is unknown, so an allowlisted address in the first felt proves nothing.
      out.push({ kind: "set_authority", to: "self-call:" + ep, asset: "account", amount: 0n, ...base });
      continue;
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
      const unlimited = amount > bal;                     // more than the account holds, as in the EVM decoder
      // approve(spender, 0) removes an ERC-20 allowance but GRANTS token id 0 on an NFT: a listed balance
      // does not tell the two apart, so the integrator has to name the ERC-20s
      const revoke = ep === "approve" && amount === 0n && erc20s.has(target);
      out.push({ kind: "approve", to: spender, asset, amount, unlimited, revoke, ...base });
      continue;
    }
    if ((ep === "decrease_allowance" || ep === "decreaseAllowance") && erc20s.has(target)) {
      out.push({ kind: "approve", to: lc(String(c.calldata[0] ?? "")), asset, amount: 0n, revoke: true, ...base });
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
    // AUDIT-S0: anything else is an unclassified call (router swap with an attacker recipient, burn, deposit…).
    // It used to be skipped ("not gated here"), i.e. allowed. It now goes to the core as a contract_call:
    // blocked when injected, and in strict mode unless the owner allowlisted the target contract.
    out.push({ kind: "contract_call", to: target, asset, amount: 0n, ...base });
  }
  return out;
}

// All-or-nothing, like the multicall itself; a blocked multicall leaves no record.
export const inspectStarknet = (calls: StarknetCall[], ctx: StarknetContext, cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[] } =>
  inspectAll(() => starknetToProposedTxs(calls, ctx), ctx.provenance, cfg, state);
