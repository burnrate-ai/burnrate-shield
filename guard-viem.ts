// Wraps a viem local account so that EVERY signature goes through Burnrate Shield or is refused. Give the agent's tools
// the wrapped account only; the original must stay out of its reach. Fees that a viem wallet client fills in are
// already part of the request here, so the fee caps see them.
import type { LocalAccount } from "viem";
import { newState, requireAmountChoice, type Decision, type ShieldConfig, type ShieldState } from "./shield.js";
import { inspectEvmAuthorization, inspectEvmTx, inspectEvmTypedData, type EvmContext } from "./evm-adapter.js";
import { readable, refuse, ShieldRefusal, signIn, signInDomain } from "./refusal.js";

export interface GuardOptions {
  // Called for every signature, so balances and provenance are current. It must not read them from the agent.
  context: (method: string) => EvmContext | Promise<EvmContext>;
  config: ShieldConfig;
  state?: ShieldState;                          // default: one session for the lifetime of the wrapper
  allowMessage?: (text: string) => boolean;     // personal_sign of readable text. Omitted = refused
  // Sign-In with Ethereum for this wallet is signed unless this is false or returns false for the site's domain (0.3.2).
  allowSignIn?: false | ((domain: string) => boolean);
  // 0.5.1: asked when the Shield refuses only by rules in `config.escalate`. True = the owner agreed: it is signed and recorded.
  // It must reach the OWNER (a prompt, a push, a chat with them), never the agent. Omitted = refused.
  onEscalate?: (reason: string, method: string) => boolean | Promise<boolean>;
}

export function guardAccount(account: LocalAccount, opts: GuardOptions): LocalAccount {
  if (account.type !== "local") throw new TypeError("guardAccount wraps local accounts only");
  requireAmountChoice(opts.config);
  const state = opts.state ?? newState(0n);
  const ctx = async (method: string): Promise<EvmContext> => {
    const c = await opts.context(method);
    if (c.wallet.toLowerCase() !== account.address.toLowerCase()) refuse("the context is for another wallet");
    return c;
  };
  const approved = async <T>(d: Decision & { request?: T }, method = ""): Promise<any> => {
    if (d.allow) return d.request;
    if (d.escalate && d.approve && opts.onEscalate && await opts.onEscalate(d.reason, method) === true) { d.approve(); return d.request; }
    throw new ShieldRefusal(d);
  };
  const guarded: Record<string, unknown> = {
    address: account.address, publicKey: account.publicKey, source: account.source, type: "local",
    ...(account.nonceManager && { nonceManager: account.nonceManager }),
    // The caller's options (a custom `serializer`) are NOT passed on: a serializer could sign a different transaction
    // from the one judged. The default serializer signs exactly the request the Shield returned, also on chains whose
    // viem definition brings its own (zkSync, Celo): only standard transaction fields are accepted, and a transaction
    // that needs a chain's own fields or format cannot be signed through this wrapper (2026-12-17 review, N9).
    async signTransaction(tx: any) { return account.signTransaction(await approved(inspectEvmTx(tx, await ctx("signTransaction"), opts.config, state), "signTransaction")); },
    async signTypedData(td: any) { return account.signTypedData(await approved(inspectEvmTypedData(td, await ctx("signTypedData"), opts.config, state), "signTypedData")); },
    async signMessage({ message }: { message: unknown }) {
      if (!readable(message) || (opts.allowMessage?.(message) !== true && !signIn(opts.allowSignIn, signInDomain(message, account.address, "Ethereum")))) refuse("this message is not one the owner allows");
      return account.signMessage({ message: message as string });
    },
    async sign() { return refuse("a bare hash cannot be judged"); },
  };
  if (account.signAuthorization) guarded.signAuthorization = async (a: any) =>
    account.signAuthorization!(await approved(inspectEvmAuthorization(a, await ctx("signAuthorization"), opts.config, state), "signAuthorization"));
  // Anything else the account can do is refused, including methods a later viem version adds.
  for (const k of Object.keys(account)) if (!(k in guarded) && typeof (account as any)[k] === "function") guarded[k] = () => refuse(`'${k}' is not covered by the guard`);
  return Object.freeze(guarded) as unknown as LocalAccount;
}
