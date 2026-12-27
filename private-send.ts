// Private submission (0.5.2). A swap that is sent through a relay which keeps it out of the public mempool (Flashbots
// Protect or MEV Blocker on Ethereum, a Jito block engine on Solana) cannot be seen by a sandwich bot before it lands. Only on
// that path may a swap accept the owner's wider slippage: the sender judges with `relay.maxSlippageBps`, signs, posts the
// signed bytes to the relay and returns the transaction hash. The signed bytes are never handed to the caller, so the agent
// cannot broadcast them publicly instead. Every other rule is the same as for the plain wrapper.
//   const send = privateEvmSender(account, { ...guardOptions, relay: { url: "https://rpc.flashbots.net/fast", maxSlippageBps: 100 } });
//   const hash = await send.sendTransaction(tx);
// The relay is trusted to keep the transaction private; one that leaks it to searchers gives the protection back to them.
import type { LocalAccount } from "viem";
import { guardAccount, type GuardOptions } from "./guard-viem.js";
import { guardSolana, type SolanaGuardOptions } from "./guard-solana.js";
import { refuse } from "./refusal.js";

export interface PrivateRelay {
  url: string;                       // https endpoint that accepts the chain's raw-transaction method
  maxSlippageBps: number;            // slippage a swap may accept on this path (bps); below the plain wrapper's to be useful
  fetch?: typeof fetch;              // for tests and custom transports
}
function check(relay: PrivateRelay): void {
  if (!relay || typeof relay.url !== "string" || !/^https:\/\//.test(relay.url)) refuse("the private relay needs an https url");
  if (typeof relay.maxSlippageBps !== "number" || !Number.isFinite(relay.maxSlippageBps) || relay.maxSlippageBps < 0 || relay.maxSlippageBps > 10000) refuse("relay.maxSlippageBps must be between 0 and 10000");
}
async function post(relay: PrivateRelay, method: string, params: unknown[]): Promise<string> {
  const r: any = await (await (relay.fetch ?? fetch)(relay.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (r?.error || typeof r?.result !== "string") throw new Error(`the private relay did not accept the transaction: ${JSON.stringify(r?.error ?? r).slice(0, 300)}`);
  return r.result;
}

// EVM: eth_sendRawTransaction to the relay. Pass the same `state` as the plain wrapper so that both count in one session.
export function privateEvmSender(account: LocalAccount, opts: GuardOptions & { relay: PrivateRelay }) {
  check(opts.relay);
  const g = guardAccount(account, { ...opts, config: { ...opts.config, maxSlippageBps: opts.relay.maxSlippageBps } });
  return Object.freeze({
    address: account.address,
    async sendTransaction(tx: any): Promise<string> { return post(opts.relay, "eth_sendRawTransaction", [await g.signTransaction!(tx)]); },
  });
}

// Solana: sendTransaction (base64) to the relay, e.g. a Jito block engine's /api/v1/transactions. A Jito tip, if the relay
// wants one, is an instruction of the transaction itself and is judged like any payment.
export function privateSolanaSender(address: string, opts: SolanaGuardOptions & { relay: PrivateRelay }) {
  check(opts.relay);
  const g = guardSolana(address, { ...opts, config: { ...opts.config, maxSlippageBps: opts.relay.maxSlippageBps } });
  return Object.freeze({
    address,
    async sendTransaction(raw: string | Uint8Array): Promise<string> { return post(opts.relay, "sendTransaction", [Buffer.from(await g.signTransaction(raw)).toString("base64"), { encoding: "base64" }]); },
  });
}
