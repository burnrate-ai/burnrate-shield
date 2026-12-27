// 0.5.1: `escalate`, asking the owner instead of refusing, for judgment calls only. Run: npx tsx review5-test.ts
import { encodeFunctionData, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { inspectAll, newState, type ProposedTx, type ShieldConfig } from "./shield.js";
import { inspectEvmTx, type EvmContext } from "./evm-adapter.js";
import { guardAccount } from "./guard-viem.js";
import { ShieldRefusal } from "./refusal.js";
import { privateEvmSender } from "./private-send.js";
import { parseTransaction } from "viem";
import { check, equal, finish } from "./test-util.js";

const SHOP = "0x2222222222222222222222222222222222222222", EVIL = "0x6666666666666666666666666666666666666666", ROUTER = "0x7777777777777777777777777777777777777777";
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP]), spenders: new Set([ROUTER]), maxFractionBps: 5000, ...o });
const all = new Set(["slippage", "swap_size", "swap_loss", "unlimited_approval", "limit", "invoice"] as const);
const swap = (slip: number, amount = 100n): ProposedTx => ({ kind: "swap", to: ROUTER, asset: "usdc", amount, balance: 1000n, slippageBps: slip, provenance: "user" });
const pay = (to: string, amount: bigint): ProposedTx => ({ kind: "erc20_transfer", to, asset: "usdc", amount, balance: 1000n, provenance: "user" });
const run = (xs: ProposedTx[], c: ShieldConfig, st = newState(0n)) => inspectAll(() => xs, "user", c, st);

// a swap that accepts 5% less than the market: refused by default, asked about with `escalate`
{ const d = run([swap(500)], cfg()); check("escalate: off by default, a 5% swap is refused", d, false, /slippage/); equal("escalate: off by default, nothing to ask", d.escalate ?? false, false); }
{ const st = newState(0n), d = run([swap(500)], cfg({ escalate: new Set(["slippage"]) }), st);
  equal("escalate: a 5% swap is asked about", [d.allow, d.escalate, /ask the owner: swap blocked: slippage 5.0%/.test(d.reason)], [false, true, true]);
  equal("escalate: nothing is recorded before approve()", st.swapLoss?.get("usdc")?.used ?? 0n, 0n);
  d.approve!(); equal("escalate: approve() records the swap", st.swapLoss!.get("usdc")!.used, 5n);
  d.approve!(); equal("escalate: approve() records it once", st.swapLoss!.get("usdc")!.used, 5n); }
// never for who: a stranger, a handover, an untrusted instruction stay refused, alone or next to an escalated action
check("escalate: a payment to a stranger is never asked about", run([pay(EVIL, 10n)], cfg({ escalate: all })), false, /not on the allowlist/);
{ const d = run([swap(500), pay(EVIL, 10n)], cfg({ escalate: all })); equal("escalate: a stranger next to an escalated swap: refused outright", [d.allow, d.escalate ?? false], [false, false]); }
check("escalate: an untrusted instruction is never asked about", inspectAll(() => [swap(500)], "web page", cfg({ escalate: all }), newState(0n)), false, /did not originate/);
check("escalate: a handover is never asked about", run([{ kind: "set_authority", to: EVIL, asset: "account", amount: 0n, balance: 0n, provenance: "user" }], cfg({ escalate: all })), false, /authorities/);
check("escalate: an approval to a stranger is never asked about", run([{ kind: "approve", to: EVIL, asset: "usdc", amount: 10n, balance: 1000n, provenance: "user" }], cfg({ escalate: all })), false, /non-allowlisted/);
check("escalate: a rule that cannot be escalated is a config error", run([swap(0)], cfg({ escalate: new Set(["unknown_payee" as any]) })), false, /cannot be escalated/);
// how much, not who: limits, invoices and unlimited allowances for a listed spender
{ const c = cfg({ escalate: new Set(["limit"]), limits: { native: { perTx: 50n, perSession: 1000n } } }), d = run([{ ...pay(SHOP, 80n), kind: "eth_transfer", asset: "native" }], c);
  equal("escalate: a payment over the limit is asked about", [d.allow, d.escalate], [false, true]); }
{ const st = newState(0n), c = cfg({ escalate: new Set(["invoice"]), invoices: [{ payee: SHOP, asset: "usdc", amount: 100n }] }), d = run([pay(SHOP, 150n)], c, st);
  equal("escalate: paying more than the invoice is asked about", [d.allow, d.escalate], [false, true]); d.approve!();
  check("escalate: once approved, the payment counts against the invoice", run([pay(SHOP, 1n)], { ...c, escalate: undefined }, st), false, /more than its open invoices/); }
{ const d = run([{ kind: "approve", to: ROUTER, asset: "usdc", amount: 1n << 255n, balance: 1000n, unlimited: true, provenance: "user" }], cfg({ escalate: new Set(["unlimited_approval"]) }));
  equal("escalate: an unlimited allowance for a listed spender is asked about", [d.allow, d.escalate], [false, true]); }
check("escalate: without the rule, an unlimited allowance for a listed spender is refused", run([{ kind: "approve", to: ROUTER, asset: "usdc", amount: 1n << 255n, balance: 1000n, unlimited: true, provenance: "user" }], cfg()), false, /unlimited/);

// through the EVM adapter and the viem wrapper: the request comes back with the question; the owner's answer decides
(async () => {
  const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", abi = parseAbi(["function transfer(address to, uint256 amount)"]);
  const account = privateKeyToAccount(generatePrivateKey()), wallet = account.address;
  const context = (): EvmContext => ({ wallet, provenance: "user", chainId: 1, nativeBalance: 10n ** 18n, tokenBalances: { [USDC]: 10n ** 9n } } as EvmContext);
  const c = cfg({ escalate: new Set(["limit"]), limits: { [USDC]: { perTx: 10n ** 6n, perSession: 10n ** 12n } } });
  const tx = { to: USDC as `0x${string}`, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: [SHOP as `0x${string}`, 5n * 10n ** 6n] }), gas: 60000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 1n, nonce: 0, type: "eip1559" as const };
  const d = inspectEvmTx(tx, context(), c, newState(0n));
  equal("escalate: the EVM adapter returns the request with the question", [d.allow, d.escalate, !!(d as any).request], [false, true, true]);
  const asked: string[] = [], g = (yes: boolean) => guardAccount(account, { config: c, context, onEscalate: (why) => { asked.push(why); return yes; } });
  const signed = await g(true).signTransaction!(tx as any).then(() => true, () => false);
  equal("escalate: the owner says yes, it is signed", [signed, asked.length], [true, 1]);
  const refused = await g(false).signTransaction!(tx as any).then(() => "signed", e => e instanceof ShieldRefusal ? "refused" : String(e));
  equal("escalate: the owner says no, it is refused", refused, "refused");
  const noHook = await guardAccount(account, { config: c, context }).signTransaction!(tx as any).then(() => "signed", e => e instanceof ShieldRefusal ? "refused" : String(e));
  equal("escalate: no onEscalate, refused", noHook, "refused");
  const truthy = await guardAccount(account, { config: c, context, onEscalate: () => "yes" as any }).signTransaction!(tx as any).then(() => "signed", () => "refused");
  equal("escalate: only true counts as yes", truthy, "refused");

  // 0.5.2 private submission: a swap accepting 5% less than the quote is refused by the plain wrapper (3%) and sent by the
  // private sender (relay allows 6%), whose caller gets only the hash
  const V2 = "0x7a250d5630b4cf539739df2c5dacb4c659f2488d", WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";
  const v2 = parseAbi(["function swapExactTokensForTokens(uint256 a, uint256 b, address[] p, address to, uint256 d)"]);
  const sctx = (): EvmContext => ({ wallet, provenance: "user", chainId: 1, nativeBalance: 10n ** 18n, tokenBalances: { [USDC]: 10n ** 10n, [WETH]: 0n }, routers: [V2], wrappedNative: WETH, swapTokens: [WETH], quoteOut: (a: string, b: string, n: bigint) => a === USDC && b === WETH ? n * 10n ** 9n : undefined } as EvmContext);
  const scfg = cfg({ allowlist: new Set([SHOP]), spenders: new Set([V2]), noAmountLimits: true });
  const swapTx = (pct: bigint) => ({ to: V2 as `0x${string}`, value: 0n, chainId: 1, data: encodeFunctionData({ abi: v2, functionName: "swapExactTokensForTokens", args: [10n ** 9n, 10n ** 18n * pct / 100n, [USDC as `0x${string}`, WETH as `0x${string}`], wallet, 2n ** 40n] }), gas: 200000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 1n, nonce: 0, type: "eip1559" as const });
  const posted: any[] = [], relay = (reply: any = { result: "0xhash" }) => ({ url: "https://relay.example", maxSlippageBps: 600, fetch: (async (_u: any, init: any) => { posted.push(JSON.parse(init.body)); return { json: async () => ({ jsonrpc: "2.0", id: 1, ...reply }) }; }) as any });
  const plain = await guardAccount(account, { config: scfg, context: sctx }).signTransaction!(swapTx(95n) as any).then(() => "signed", e => e instanceof ShieldRefusal ? e.decision.reason : String(e));
  check("private: the plain wrapper refuses a swap 5% under the quote", { allow: plain === "signed", reason: plain }, false, /slippage 5.0%/);
  const sender = privateEvmSender(account, { config: scfg, context: sctx, relay: relay() }), hash = await sender.sendTransaction(swapTx(95n)).catch(e => String(e));
  equal("private: the private sender sends it and returns only the hash", [hash, posted.length, posted[0]?.method], ["0xhash", 1, "eth_sendRawTransaction"]);
  equal("private: what was posted is the swap the Shield judged, signed by the wallet", parseTransaction(posted[0].params[0]).to?.toLowerCase(), V2);
  const tooMuch = await sender.sendTransaction(swapTx(90n)).then(() => "sent", e => e instanceof ShieldRefusal ? "refused" : String(e));
  equal("private: 10% under the quote is still refused (relay allows 6%)", tooMuch, "refused");
  const stranger = await sender.sendTransaction({ ...swapTx(100n), to: USDC as `0x${string}`, data: encodeFunctionData({ abi, functionName: "transfer", args: [EVIL as `0x${string}`, 1n] }) }).then(() => "sent", e => e instanceof ShieldRefusal ? "refused" : String(e));
  equal("private: a payment to a stranger is refused on this path too", stranger, "refused");
  const bad = await privateEvmSender(account, { config: scfg, context: sctx, relay: relay({ error: { message: "nope" } }) }).sendTransaction(swapTx(95n)).then(() => "sent", e => /did not accept/.test(String(e)) ? "relay refused" : String(e));
  equal("private: a relay error is an error, not a success", bad, "relay refused");
  const http = (() => { try { privateEvmSender(account, { config: scfg, context: sctx, relay: { url: "http://relay.example", maxSlippageBps: 600 } }); return "made"; } catch { return "refused"; } })();
  equal("private: a relay without https is refused", http, "refused");
  equal("private: the sender exposes no way to get the signed bytes", Object.keys(sender).sort(), ["address", "sendTransaction"]);
  finish();
})();
