// Mandates (0.5.5): what the owner agreed to pay, signed by the owner, so that it cannot come from the agent. A mandate names
// one payee, one asset, the most it may receive in total, and until when; the owner signs it as EIP-712 typed data with their
// own key (not the agent's, not the wallet's). withMandates() turns the mandates that verify, have not expired and are not
// revoked into the Shield's allowlist and invoices, so the payee may be paid up to the mandate and no more.
//   const cfg = await withMandates(baseConfig, mandates, { owner: "0xOwner…", now: Date.now() / 1000, revoked });
// The agent may carry mandates around (they are signed), but cannot make or widen one. An unsigned, expired, revoked or
// foreign mandate is dropped, and dropped mandates are reported, never silently half-applied.
import { verifyTypedData } from "viem";
import type { ShieldConfig } from "./shield.js";

export interface Mandate { wallet: string; payee: string; asset: string; maxAmount: bigint; expires: bigint; nonce: bigint; purpose: string }
export interface SignedMandate { mandate: Mandate; signature: `0x${string}` }
export const MANDATE_TYPES = { Mandate: [
  { name: "wallet", type: "string" }, { name: "payee", type: "string" }, { name: "asset", type: "string" }, { name: "maxAmount", type: "uint256" },
  { name: "expires", type: "uint64" }, { name: "nonce", type: "uint256" }, { name: "purpose", type: "string" }] } as const;
// Chain-neutral: payee and asset are strings as the decoders name them (an address, a mint, "native", "SOL").
export const MANDATE_DOMAIN = { name: "Burnrate Mandate", version: "1" } as const;

export interface MandateOptions { owner: `0x${string}`; wallet: string; now: number | bigint; revoked?: Set<string> }
export async function withMandates(cfg: ShieldConfig, mandates: SignedMandate[], o: MandateOptions): Promise<{ config: ShieldConfig; dropped: { nonce: string; why: string }[] }> {
  const ok: Mandate[] = [], dropped: { nonce: string; why: string }[] = [], now = BigInt(Math.floor(Number(o.now))), seen = new Set<string>();
  for (const s of mandates ?? []) {
    const m = s?.mandate, nonce = String(m?.nonce ?? "?");
    try {
      if (!m || typeof m.wallet !== "string" || typeof m.payee !== "string" || typeof m.asset !== "string" || typeof m.maxAmount !== "bigint" || typeof m.expires !== "bigint" || typeof m.nonce !== "bigint") { dropped.push({ nonce, why: "malformed" }); continue; }
      if (m.wallet.toLowerCase() !== o.wallet.toLowerCase()) { dropped.push({ nonce, why: "for another wallet" }); continue; }
      if (m.maxAmount <= 0n) { dropped.push({ nonce, why: "amount is not above 0" }); continue; }
      if (m.expires <= now) { dropped.push({ nonce, why: "expired" }); continue; }
      if (o.revoked?.has(nonce)) { dropped.push({ nonce, why: "revoked" }); continue; }
      if (seen.has(nonce)) { dropped.push({ nonce, why: "nonce used twice" }); continue; }
      const good = await verifyTypedData({ address: o.owner, domain: MANDATE_DOMAIN, types: MANDATE_TYPES, primaryType: "Mandate", message: m, signature: s.signature });
      if (!good) { dropped.push({ nonce, why: "not signed by the owner" }); continue; }
      seen.add(nonce); ok.push(m);
    } catch { dropped.push({ nonce, why: "signature could not be checked" }); }
  }
  const allowlist = new Set([...cfg.allowlist, ...ok.map(m => m.payee)]);
  const invoices = [...(cfg.invoices ?? []), ...ok.map(m => ({ payee: m.payee, asset: m.asset, amount: m.maxAmount }))];
  return { config: { ...cfg, allowlist, ...(invoices.length && { invoices }) }, dropped };
}
