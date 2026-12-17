// Shared by the wallet wrappers.
import type { Decision, ProposedTx } from "./shield.js";

export class ShieldRefusal extends Error {
  constructor(readonly decision: Decision & { actions?: ProposedTx[] }) { super(`Burnrate Shield refused to sign: ${decision.reason}`); this.name = "ShieldRefusal"; }
}
export const refuse = (reason: string): never => { throw new ShieldRefusal({ allow: false, reason }); };

// Printable text only: raw bytes can be a transaction, or the hash of one that some contract wallet accepts as signed.
export const readable = (m: unknown): m is string => typeof m === "string" && !/[^\P{C}\n\t]/u.test(m) && !/^\s*(0x)?[0-9a-f]{64,}\s*$/i.test(m);

// Sign-In with Ethereum (EIP-4361) or with Solana: text that logs the wallet in to a site. It is signed as a personal
// message (EIP-191 prefix on EVM, an off-chain message on Solana), so it can be neither a transaction nor a permit, and it
// moves nothing on chain (2026-12-17 re-score, E3f). Returns the site's domain, or null if the text is not EXACTLY such a
// message for `address`: every line must be one the standard defines. One carrying ReCap capabilities (EIP-5573,
// `urn:recap:` resources) delegates authority to the site and is not treated as a sign-in.
const FIELDS = ["URI", "Version", "Chain ID", "Nonce", "Issued At", "Expiration Time", "Not Before", "Request ID"];
export function signInDomain(text: string, address: string, chain: "Ethereum" | "Solana"): string | null {
  const lines = text.split("\n"), head = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^\s/]+) wants you to sign in with your (\w+) account:$/.exec(lines[0]);
  if (!head || head[2] !== chain || lines.length < 2) return null;
  const same = chain === "Ethereum" ? lines[1].toLowerCase() === address.toLowerCase() : lines[1] === address;
  if (!same) return null;
  let i = 2, statement = false, fields = 0, resources = false;
  for (; i < lines.length; i++) {
    const l = lines[i], f = FIELDS.find(k => l.startsWith(k + ": "));
    if (l === "") { if (fields) return null; continue; }
    if (f) { fields++; continue; }
    if (l === "Resources:") { resources = true; i++; break; }
    if (fields || statement) return null;                       // at most one free-text statement, before the fields
    statement = true;
  }
  for (; i < lines.length; i++) if (!/^- \S+$/.test(lines[i]) || /^- urn:recap:/i.test(lines[i])) return null;
  return fields || resources ? head[1] : null;
}
// The wrappers' rule: a sign-in passes unless the owner turned sign-ins off or does not allow that site.
export const signIn = (allow: false | ((domain: string) => boolean) | undefined, domain: string | null): boolean =>
  domain != null && allow !== false && (allow == null || allow(domain) === true);
