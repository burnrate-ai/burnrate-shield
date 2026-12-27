// 0.5.5: mandates signed by the owner become allowlist and invoices; nothing the agent signs or edits does. Run: npx tsx review8-test.ts
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { inspectAll, newState, type ProposedTx } from "./shield.js";
import { MANDATE_DOMAIN, MANDATE_TYPES, withMandates, type Mandate } from "./mandates.js";
import { check, equal, finish } from "./test-util.js";

(async () => {
  const owner = privateKeyToAccount(generatePrivateKey()), agent = privateKeyToAccount(generatePrivateKey());
  const W = "0x1111111111111111111111111111111111111111", SHOP = "0x2222222222222222222222222222222222222222", USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
  const m = (o: Partial<Mandate> = {}): Mandate => ({ wallet: W, payee: SHOP, asset: USDC, maxAmount: 300n, expires: 2_000_000_000n, nonce: 1n, purpose: "invoice 17", ...o });
  const sign = async (x: Mandate, by = owner) => ({ mandate: x, signature: await by.signTypedData({ domain: MANDATE_DOMAIN, types: MANDATE_TYPES, primaryType: "Mandate", message: x }) });
  const base = { allowlist: new Set<string>(), maxFractionBps: 5000 }, opts = { owner: owner.address, wallet: W, now: 1_900_000_000 };
  const pay = (n: bigint): ProposedTx => ({ kind: "erc20_transfer", to: SHOP, asset: USDC, amount: n, balance: 10_000n, provenance: "user" });
  const { config, dropped } = await withMandates(base, [await sign(m())], opts);
  equal("mandates: a signed mandate is applied", [dropped.length, config.allowlist.has(SHOP), config.invoices?.[0]?.amount], [0, true, 300n]);
  const st = newState(0n);
  check("mandates: a payment within the mandate is allowed", inspectAll(() => [pay(200n)], "user", config, st), true);
  check("mandates: beyond what is left of it, refused", inspectAll(() => [pay(150n)], "user", config, st), false, /open invoices/);
  check("mandates: without a mandate the payee is a stranger", inspectAll(() => [pay(1n)], "user", base, newState(0n)), false, /not on the allowlist/);
  const why = async (x: any) => (await withMandates(base, [x], { ...opts, revoked: new Set(["9"]) })).dropped.map(d => d.why);
  equal("mandates: signed by the agent: dropped", await why(await sign(m(), agent)), ["not signed by the owner"]);
  equal("mandates: amount raised after signing: dropped", await why({ ...(await sign(m())), mandate: m({ maxAmount: 3000n }) }), ["not signed by the owner"]);
  equal("mandates: payee changed after signing: dropped", await why({ ...(await sign(m())), mandate: m({ payee: "0x6666666666666666666666666666666666666666" }) }), ["not signed by the owner"]);
  equal("mandates: expired: dropped", await why(await sign(m({ expires: 1_800_000_000n }))), ["expired"]);
  equal("mandates: revoked: dropped", await why(await sign(m({ nonce: 9n }))), ["revoked"]);
  equal("mandates: for another wallet: dropped", await why(await sign(m({ wallet: SHOP }))), ["for another wallet"]);
  equal("mandates: an amount of 0: dropped", await why(await sign(m({ maxAmount: 0n }))), ["amount is not above 0"]);
  equal("mandates: malformed: dropped", await why({ mandate: { payee: SHOP }, signature: "0x" }), ["malformed"]);
  const twice = await withMandates(base, [await sign(m()), await sign(m())], opts);
  equal("mandates: the same nonce twice: the second is dropped", [twice.dropped.map(d => d.why), twice.config.invoices?.length], [["nonce used twice"], 1]);
  const two = await withMandates(base, [await sign(m()), await sign(m({ nonce: 2n, maxAmount: 100n }))], opts);
  check("mandates: two mandates for one payee add up", inspectAll(() => [pay(400n)], "user", two.config, newState(0n)), true);
  equal("mandates: the base config is not changed", base.allowlist.size, 0);
  finish();
})();
