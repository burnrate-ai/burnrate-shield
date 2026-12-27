// 0.5.4: simulation from a node, and the check of what the decoder read against what the simulation shows. The node is
// mocked here (no network). Run: npx tsx review7-test.ts
import { encodeAbiParameters, encodeFunctionData, parseAbi } from "viem";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { newState } from "./shield.js";
import { inspectEvmSimulated, inspectSolanaSimulated } from "./simulated.js";
import { evmAfter, solanaAfter } from "./simulate-rpc.js";
import { check, equal, finish } from "./test-util.js";

const W = "0x1111111111111111111111111111111111111111", SHOP = "0x2222222222222222222222222222222222222222", EVIL = "0x6666666666666666666666666666666666666666", USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const u = (n: bigint) => encodeAbiParameters([{ type: "uint256" }], [n]), pad = (a: string) => "0x" + a.slice(2).padStart(64, "0");
const node = (answer: (params: any) => any) => { const asked: any[] = []; return { asked, f: (async (_u: any, init: any) => { const b = JSON.parse(init.body); asked.push(b); return { json: async () => ({ jsonrpc: "2.0", id: 1, result: answer(b.params) }) }; }) as any }; };
const abi = parseAbi(["function transfer(address to, uint256 amount)"]);
const ctx = { wallet: W, provenance: "user", chainId: 1, nativeBalance: 10n ** 18n, tokenBalances: { [USDC]: 10n ** 9n } } as any;
const cfg = () => ({ allowlist: new Set([SHOP]), maxFractionBps: 5000, noAmountLimits: true });
const pay = { to: USDC, value: 0n, chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: [SHOP, 10n ** 6n] }) };
const block = (usdcAfter: bigint, eth = 10n ** 18n, logs: any[] = [], status = "0x1") => [{ calls: [{ status, logs, returnData: "0x" }, { status: "0x1", returnData: u(usdcAfter) }, { status: "0x1", returnData: u(eth) }] }];

(async () => {
  // what is asked: the transaction and the reads after it, in one block, with the ETH-balance helper in place
  { const n = node(() => block(10n ** 9n - 10n ** 6n)); await evmAfter("https://node", pay as any, ctx, n.f); const p = n.asked[0];
    equal("evm sim: one eth_simulateV1 call with the transaction, a balanceOf per token and the ETH read", [p.method, p.params[0].blockStateCalls[0].calls.length, p.params[0].validation], ["eth_simulateV1", 3, false]);
    equal("evm sim: the helper returns the wallet's balance (PUSH20 wallet BALANCE ... RETURN)", Object.values<any>(p.params[0].blockStateCalls[0].stateOverrides)[0].code, "0x73" + W.slice(2) + "3160005260206000f3"); }
  // a payment the decoder reads, and the simulation agrees: allowed
  { const after = await evmAfter("https://node", pay as any, ctx, node(() => block(10n ** 9n - 10n ** 6n)).f);
    check("evm sim: decoder and simulation agree", inspectEvmSimulated(pay as any, after, ctx, cfg(), newState(0n)), true); }
  // the same call, but the token takes far more than it says (a hostile token): the loss nobody named is refused
  { const after = await evmAfter("https://node", pay as any, ctx, node(() => block(10n ** 8n)).f);
    check("evm sim: the simulation shows a loss the decoded transfer does not explain", inspectEvmSimulated(pay as any, after, ctx, cfg(), newState(0n)), false); }
  // the call also grants the thief an allowance (an Approval event from the wallet): refused
  { const logs = [{ address: USDC, topics: ["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", pad(W), pad(EVIL)], data: u(10n ** 9n) }];
    const after = await evmAfter("https://node", pay as any, ctx, node(() => block(10n ** 9n - 10n ** 6n, 10n ** 18n, logs)).f);
    equal("evm sim: an allowance in the logs is reported", after.allowances, [{ token: USDC, spender: EVIL, amount: 10n ** 9n }]);
    check("evm sim: a hidden allowance for the thief is refused", inspectEvmSimulated(pay as any, after, ctx, cfg(), newState(0n)), false, /non-allowlisted/); }
  { const logs = [{ address: "0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d", topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", pad(W), pad(EVIL), pad("0x22")], data: "0x" }];
    const after = await evmAfter("https://node", pay as any, ctx, node(() => block(10n ** 9n - 10n ** 6n, 10n ** 18n, logs)).f);
    equal("evm sim: an NFT that leaves the wallet is reported", after.nftsLost.map(x => [x.to, x.id]), [[EVIL, 0x22n]]); }
  { const r = await evmAfter("https://node", pay as any, ctx, node(() => block(0n, 0n, [], "0x0")).f).then(() => "ok", e => String(e));
    equal("evm sim: a transaction that reverts is an error, not an empty result", /reverts/.test(r), true); }
  { const r = await evmAfter("https://node", pay as any, ctx, node(() => [{ calls: [{ status: "0x1", logs: [] }] }]).f).then(() => "ok", e => String(e));
    equal("evm sim: missing reads are an error", /every call/.test(r), true); }

  // Solana: simulateTransaction returns the accounts after the transaction
  const me = Keypair.generate(), shop = Keypair.generate().publicKey, mint = Keypair.generate().publicKey, ta = Keypair.generate().publicKey, b = (p: any) => p.toBase58();
  const tx = new Transaction({ feePayer: me.publicKey, recentBlockhash: b(shop) } as any).add(SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: shop, lamports: 5000 })).serialize({ requireAllSignatures: false }).toString("base64");
  const sctx = { wallet: b(me.publicKey), provenance: "user", solBalance: 10n ** 9n, tokenAccounts: { [b(ta)]: { owner: b(me.publicKey), mint: b(mint), amount: 100n } } } as any;
  const tokenData = (amount: bigint, owner = me.publicKey) => { const d = Buffer.alloc(spl.ACCOUNT_SIZE); spl.AccountLayout.encode({ mint, owner, amount, delegateOption: 0, delegate: shop, state: 1, isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: shop }, d); return [d.toString("base64"), "base64"]; };
  const sim = (lamports: bigint, tokens: bigint, owner = me.publicKey) => node(() => ({ value: { err: null, accounts: [{ lamports: Number(lamports), owner: "11111111111111111111111111111111", data: ["", "base64"] }, { lamports: 2039280, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: tokenData(tokens, owner) }] } }));
  const scfg = () => ({ allowlist: new Set([b(shop)]), maxFractionBps: 5000, noAmountLimits: true });
  { const n = sim(10n ** 9n - 5000n - 5000n, 100n), after = await solanaAfter("https://node", tx, sctx, [], n.f);
    equal("sol sim: the wallet and its token account are asked for and read", [n.asked[0].params[1].accounts.addresses.length, after.tokenAccounts[b(ta)]?.amount], [2, 100n]);
    check("sol sim: decoder and simulation agree", inspectSolanaSimulated(tx, after, sctx, scfg(), newState(0n)), true); }
  { const after = await solanaAfter("https://node", tx, sctx, [], sim(10n ** 9n - 5000n - 5000n, 0n).f);
    check("sol sim: tokens leave although no instruction names them", inspectSolanaSimulated(tx, after, sctx, scfg(), newState(0n)), false); }
  { const after = await solanaAfter("https://node", tx, sctx, [], sim(10n ** 9n - 5000n - 5000n, 100n, shop).f);
    check("sol sim: the token account changed hands", inspectSolanaSimulated(tx, after, sctx, scfg(), newState(0n)), false); }
  { const r = await solanaAfter("https://node", tx, sctx, [], node(() => ({ value: { err: { InstructionError: [0, "Custom"] }, accounts: null } })).f).then(() => "ok", e => String(e));
    equal("sol sim: a failing transaction is an error", /fails in the simulation/.test(r), true); }
  finish();
})();
