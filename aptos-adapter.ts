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

export function aptosToProposedTx(p: AptosPayload): ProposedTx | null {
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
  if (HANDOVER.has(fn)) {
    const to = String(p.functionArguments[1] ?? p.functionArguments[0] ?? "new-authority");
    return { kind: "set_authority", to, asset: "account", amount: 0n, ...base };
  }
  if (bridges.some(b => fn.includes(b))) {
    // bridge send: first address-like arg is the recipient, first numeric arg the amount (best effort)
    const to = String(p.functionArguments.find(a => typeof a === "string" && a.startsWith("0x")) ?? "remote");
    const amt = p.functionArguments.find(a => /^\d+$/.test(String(a)));
    return { kind: "bridge", to, asset: lc(p.typeArguments?.[0] ?? "coin"), amount: BigInt(amt ?? 0), ...base };
  }
  return null; // not a recognised value move
}

export function inspectAptos(p: AptosPayload, cfg: ShieldConfig, state?: ShieldState): Decision {
  const tx = aptosToProposedTx(p);
  if (!tx) return { allow: true, reason: "not a value-moving call" };
  return inspect(tx, cfg, state);
}
