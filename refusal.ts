// Shared by the wallet wrappers.
import type { Decision, ProposedTx } from "./shield.js";

export class ShieldRefusal extends Error {
  constructor(readonly decision: Decision & { actions?: ProposedTx[] }) { super(`Burnrate Shield refused to sign: ${decision.reason}`); this.name = "ShieldRefusal"; }
}
export const refuse = (reason: string): never => { throw new ShieldRefusal({ allow: false, reason }); };

// Printable text only: raw bytes can be a transaction, or the hash of one that some contract wallet accepts as signed.
export const readable = (m: unknown): m is string => typeof m === "string" && !/[^\P{C}\n\t]/u.test(m) && !/^\s*(0x)?[0-9a-f]{64,}\s*$/i.test(m);
