// Aptos adapter for Burnrate Shield: maps an Aptos entry-function payload (what an agent asks its
// account to sign) into a ProposedTx, so the SAME chain-agnostic rules gate an Aptos agent.
//
// Covers: APT / coin transfers (aptos_account, coin), fungible-asset transfers (primary_fungible_store),
// authentication-key rotation and capability offers (= handing over account control), and known bridges.
// Amounts are u64 base units (octas for APT). The caller supplies the current balance in the same units.

import { inspect, ShieldConfig, ShieldState, ProposedTx, Decision } from "./shield.js";

export interface AptosPayload {
  function: string;                 // e.g. "0x1::aptos_account::transfer"
  typeArguments?: string[];         // e.g. ["0x1::aptos_coin::AptosCoin"]
  functionArguments: any[];         // positional args
  balance?: string;                 // balance of the asset being moved (base units)
  provenance?: "user" | "untrusted_data" | string;
  bridgeModules?: string[];         // known bridge modules/functions ("0x..::coin_bridge::send_coin_from")
}

const lc = (s: string) => String(s).toLowerCase();
const normFn = (f: string) => lc(f).replace(/^0x0*1::/, "0x1::");

const TRANSFERS: Record<string, { to: number; amount: number; asset?: "type" | "apt" | "fa" }> = {
  "0x1::aptos_account::transfer": { to: 0, amount: 1, asset: "apt" },
  "0x1::aptos_account::transfer_coins": { to: 0, amount: 1, asset: "type" },
  "0x1::coin::transfer": { to: 0, amount: 1, asset: "type" },
  "0x1::aptos_account::transfer_fungible_assets": { to: 1, amount: 2, asset: "fa" }, // (metadata, to, amount)
  "0x1::primary_fungible_store::transfer": { to: 1, amount: 2, asset: "fa" },      // (metadata, to, amount)
};
// AUDIT-A1/A2/A4: batch transfers (recipients[], amounts[]) were not in the table, so they were "not a value-moving
// call" and passed ungated.
const BATCH: Record<string, { to: number; amount: number; asset: "type" | "apt" | "fa" }> = {
  "0x1::aptos_account::batch_transfer": { to: 0, amount: 1, asset: "apt" },
  "0x1::aptos_account::batch_transfer_coins": { to: 0, amount: 1, asset: "type" },
  "0x1::aptos_account::batch_transfer_fungible_assets": { to: 1, amount: 2, asset: "fa" },
};
// which positional argument names the party that GAINS control (default: arg 0)
const HANDOVER_TO: Record<string, number> = {
  "0x1::account::rotate_authentication_key": 3,          // (from_scheme, from_pk, to_scheme, to_pk, ...)
  "0x1::account::rotate_authentication_key_from_public_key": 1, // (scheme, new_public_key, ...)
  "0x1::account::offer_rotation_capability": 3,          // (sig, scheme, pk, recipient)
  "0x1::account::offer_signer_capability": 3,            // (sig, scheme, pk, recipient)
  "0x1::object::transfer": 1,                            // (object, to)
};
const SAFE_ACCOUNT_FNS = new Set([
  "0x1::account::revoke_rotation_capability", "0x1::account::revoke_signer_capability",
  "0x1::account::revoke_any_rotation_capability", "0x1::account::revoke_any_signer_capability",
]);
const HANDOVER = new Set([
  "0x1::account::rotate_authentication_key",
  "0x1::account::rotate_authentication_key_call",
  "0x1::account::rotate_authentication_key_with_rotation_capability",
  "0x1::account::offer_rotation_capability",
  "0x1::account::offer_signer_capability",
  "0x1::multisig_account::add_owner",
  "0x1::multisig_account::add_owners",
  "0x1::object::transfer",
]);
const DEFAULT_BRIDGES = ["::coin_bridge::send_coin_from", "::oft::send", "::bridge::lock"];

// Single-tx view kept for compatibility: the first mapped action (or null when the call is known-safe).
export function aptosToProposedTx(p: AptosPayload): ProposedTx | null {
  return aptosToProposedTxs(p)[0] ?? null;
}

export function aptosToProposedTxs(p: AptosPayload): ProposedTx[] {
  const one = mapOne(p);
  return one === null ? [] : Array.isArray(one) ? one : [one];
}

function mapOne(p: AptosPayload): ProposedTx | ProposedTx[] | null {
  const fn = normFn(p.function);
  const balance = BigInt(p.balance ?? "0");
  const base = { balance, provenance: p.provenance };
  const bridges = [...(p.bridgeModules ?? []).map(lc), ...DEFAULT_BRIDGES];

  const t = TRANSFERS[fn];
  if (t) {
    const to = lc(String(p.functionArguments[t.to] ?? ""));
    const amount = BigInt(p.functionArguments[t.amount] ?? 0);
    const asset = t.asset === "apt" ? "APT"
      : t.asset === "fa" ? lc(String(p.functionArguments[0] ?? "fa"))
      : lc(p.typeArguments?.[0] ?? "coin");
    return { kind: "erc20_transfer", to, asset, amount, ...base };
  }
  const b = BATCH[fn];
  if (b) {
    const tos = [p.functionArguments[b.to]].flat(), amts = [p.functionArguments[b.amount]].flat();
    if (tos.length !== amts.length || tos.length === 0) throw new Error("batch transfer: recipients/amounts mismatch");
    const asset = b.asset === "apt" ? "APT" : b.asset === "fa" ? lc(String(p.functionArguments[0] ?? "fa")) : lc(p.typeArguments?.[0] ?? "coin");
    return tos.map((to, i) => ({ kind: "erc20_transfer" as const, to: lc(String(to)), asset, amount: BigInt(amts[i] ?? 0), ...base }));
  }
  if (SAFE_ACCOUNT_FNS.has(fn)) return null;   // revoking a capability only reduces exposure
  // AUDIT-A3: every other 0x1::account::* entry point changes who controls the account (new rotation variants
  // keep being added upstream) — default-deny the module instead of enumerating names.
  if (HANDOVER.has(fn) || fn.startsWith("0x1::account::")) {
    const i = HANDOVER_TO[fn] ?? 0;
    const to = lc(String(p.functionArguments[i] ?? p.functionArguments[0] ?? "new-authority"));
    return { kind: "set_authority", to, asset: "account", amount: 0n, ...base };
  }
  if (bridges.some(b => fn.includes(b))) {
    // bridge send: first address-like arg is the recipient, first numeric arg the amount (best effort)
    const to = String(p.functionArguments.find(a => typeof a === "string" && a.startsWith("0x")) ?? "remote");
    const amt = p.functionArguments.find(a => /^\d+$/.test(String(a)));
    return { kind: "bridge", to, asset: lc(p.typeArguments?.[0] ?? "coin"), amount: BigInt(amt ?? 0), ...base };
  }
  // AUDIT-A0: an unrecognised entry function is an unclassified call, not "not a value-moving call". Target =
  // "<address>::<module>", so an owner can allowlist a specific module they use.
  const parts = fn.split("::");
  return { kind: "contract_call", to: parts.slice(0, 2).join("::") || fn, asset: lc(p.typeArguments?.[0] ?? "APT"), amount: 0n, ...base };
}

// A transaction is atomic: it passes only if every mapped action passes, and a blocked one records nothing.
export function inspectAptos(p: AptosPayload, cfg: ShieldConfig, state?: ShieldState): Decision {
  let txs: ProposedTx[];
  try { txs = aptosToProposedTxs(p); }
  catch (e) { return { allow: false, reason: `aptos payload could not be decoded (${(e as Error).message}) — refused (fail-closed)` }; }
  if (txs.length === 0) return { allow: true, reason: "known-safe call (capability revocation)" };
  const scratch = state ? structuredClone(state) : undefined;
  let last: Decision = { allow: true, reason: "within policy" };
  for (const tx of txs) {
    last = inspect(tx, cfg, scratch);
    if (!last.allow) return last;
  }
  if (state && scratch) Object.assign(state, scratch);
  return last;
}
