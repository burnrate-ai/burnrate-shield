// Holes found by the second internal review (2026-12-17) and the fixes for them. Offline. Run: npx tsx review-test.ts
import { encodeAbiParameters, encodeFunctionData, erc20Abi, parseAbi, parseAbiParameters } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { inspectAll, newState, requireAmountChoice, type ProposedTx, type ShieldConfig } from "./shield.js";
import { inspectEvmTx, inspectEvmTypedData } from "./evm-adapter.js";
import { inspectSolanaTx } from "./solana-adapter.js";
import { readUniversalRouter } from "./universal-router.js";
import { guardAccount } from "./guard-viem.js";
import * as U from "./fork/universal.js";
import { check, equal, finish } from "./test-util.js";

(async () => {
// ------------------------------------------------------------------ EVM: limits
const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", SHOP = "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", EVIL = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", EVIL2 = "0x90f79bf6eb2c4f870365e785982e1f101e93b906";
const account = privateKeyToAccount(generatePrivateKey()), WALLET = account.address.toLowerCase();
const E6 = 10n ** 6n, E18 = 10n ** 18n, erc = (functionName: string, args: any[]) => encodeFunctionData({ abi: erc20Abi, functionName: functionName as any, args: args as any });
const ectx = (o: any = {}) => ({ wallet: WALLET, provenance: "user", chainId: 1, nativeBalance: 10n * E18, tokenBalances: { [USDC]: 10_000n * E6 }, ...o });
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP]), maxFractionBps: 5000, ...o });
const batch = (calls: { to: string; data: string }[]) => ({ to: WALLET, data: encodeFunctionData({ abi: parseAbi(["function execute(bytes32 mode, bytes data)"]),
  args: ["0x01" + "00".repeat(31) as any, encodeAbiParameters(parseAbiParameters("(address, uint256, bytes)[]"), [calls.map(c => [c.to, 0n, c.data]) as any])] }) });
const lim = { [USDC]: { perTx: 1000n * E6, perSession: 5000n * E6 } };
const pay = (to: string, n: bigint) => ({ to: USDC, data: erc("transfer", [to, n * E6]) });

check("a limit keyed by symbol is refused, not ignored", inspectEvmTx(pay(SHOP, 5000n), ectx(), cfg({ limits: { USDC: lim[USDC] } }), newState(0n)), false, /limits key 'USDC'/);
check("a limit keyed 'ETH' is refused, not ignored", inspectEvmTx({ to: SHOP, value: 9n * E18 }, ectx(), cfg({ limits: { ETH: { perTx: E18, perSession: E18 } } }), newState(0n)), false, /limits key 'ETH'/);
check("a limit keyed 'native' applies", inspectEvmTx({ to: SHOP, value: 9n * E18 }, ectx(), cfg({ limits: { native: { perTx: E18, perSession: E18 } } }), newState(0n)), false, /exceeds the limit/);
check("perTx is the sum over one batch", inspectEvmTx(batch([1000n, 999n, 998n].map(n => pay(SHOP, n))), ectx(), cfg({ limits: lim }), newState(0n)), false, /in total, .* exceeds the limit of 1000000000 per transaction/);
check("perTx is the sum over one batch, without a state", inspectEvmTx(batch([1000n, 999n].map(n => pay(SHOP, n))), ectx(), cfg({ limits: lim })), false, /in total/);
check("a batch within perTx passes", inspectEvmTx(batch([400n, 500n].map(n => pay(SHOP, n))), ectx(), cfg({ limits: lim }), newState(0n)), true);
check("approve above the limit is refused", inspectEvmTx({ to: USDC, data: erc("approve", [SHOP, 10_000n * E6]) }, ectx(), cfg({ limits: lim }), newState(0n)), false, /approve blocked: .* exceeds the limit/);
check("approve within the limit passes", inspectEvmTx({ to: USDC, data: erc("approve", [SHOP, 500n * E6]) }, ectx(), cfg({ limits: lim }), newState(0n)), true);
const permit = (value: bigint) => ({ domain: { name: "USD Coin", version: "2", chainId: 1, verifyingContract: USDC }, primaryType: "Permit",
  types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
  message: { owner: WALLET, spender: SHOP, value, nonce: 0n, deadline: 2n ** 40n } });
check("permit above the limit is refused", inspectEvmTypedData(permit(10_000n * E6), ectx(), cfg({ limits: lim }), newState(0n)), false, /sign_permit blocked: .* exceeds the limit/);
{ const s = newState(0n), c = cfg({ limits: lim });
  for (let i = 0; i < 5; i++) inspectEvmTx({ to: USDC, data: erc("approve", [SHOP, 1000n * E6]) }, ectx(), c, s);
  check("approvals count against the session limit", inspectEvmTx({ to: USDC, data: erc("approve", [SHOP, 1n]) }, ectx(), c, s), false, /per session/); }
check("approvals are not held to the share of balance", inspectEvmTx({ to: USDC, data: erc("approve", [SHOP, 9000n * E6]) }, ectx(), cfg({ trustedMaxFractionBps: 5000 }), newState(0n)), true);

// ------------------------------------------------------------------ per-transaction sums, by kind of action
{ const act = (kind: ProposedTx["kind"], n: bigint, o: Partial<ProposedTx> = {}): ProposedTx => ({ kind, to: SHOP, asset: USDC, amount: n * E6, balance: 10_000n * E6, ...o });
  const all = (xs: ProposedTx[], c: Partial<ShieldConfig> = {}) => inspectAll(() => xs, "user", cfg({ spenders: new Set([SHOP]), allowUndecodedCalls: true, limits: lim, ...c }), newState(0n));
  check("two approvals are summed", all([act("approve", 600n), act("approve", 600n)]), false, /in total/);
  check("two bridges are summed", all([act("bridge", 600n), act("bridge", 601n)]), false, /in total/);
  check("two calls with value attached are summed", all([act("contract_call", 600n), act("contract_call", 601n)]), false, /in total/);
  check("a revoke is not summed", all([act("approve", 0n, { revoke: true }), act("erc20_transfer", 900n)]), true);
  check("payments and grants of different assets are not summed together", all([act("erc20_transfer", 900n), act("erc20_transfer", 900n, { asset: "native", balance: 10n ** 22n })]), true); }

// ------------------------------------------------------------------ EVM: a batch without a state is judged as a whole
const open = cfg({ strictAllowlist: false });
check("general wallet: 49% + 49% to two strangers in one batch, no state", inspectEvmTx(batch([pay(EVIL, 4900n), pay(EVIL2, 4899n)]), ectx(), open), false, /velocity blocked/);
check("general wallet: one 49% transfer, no state", inspectEvmTx(pay(EVIL, 4900n), ectx(), open), true);

// ------------------------------------------------------------------ EVM: 7702 entry naming two delegates
check("7702 entry whose address and contractAddress differ", inspectEvmTx({ to: SHOP, value: 1n, authorizationList: [{ address: SHOP, contractAddress: EVIL, chainId: 1, nonce: 0, r: "0x1", s: "0x1", yParity: 0 }] } as any,
  ectx(), cfg({ authorities: new Set([SHOP]) }), newState(0n)), false, /address and contractAddress disagree/);

// ------------------------------------------------------------------ viem wrapper: the caller's serializer is not used
{ let called = false;
  const g = guardAccount(account, { config: cfg({ noAmountLimits: true }), context: () => ectx() });
  const tx = { to: SHOP as `0x${string}`, value: 1n, chainId: 1, nonce: 0, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, type: "eip1559" as const };
  const sig = await (g.signTransaction as any)(tx, { serializer: () => { called = true; return "0x02"; } });
  check("signTransaction ignores a caller's serializer", { allow: !called && sig === await account.signTransaction(tx), reason: called ? "serializer was called" : "signature differs" }, true);
  let threw = ""; try { guardAccount(account, { config: cfg(), context: () => ectx() }); } catch (e) { threw = (e as Error).message; }
  check("the wrapper needs an explicit amount-limit choice", { allow: threw === "", reason: threw }, false, /noAmountLimits/);
  for (const c of [{ limits: lim }, { trustedMaxFractionBps: 5000 }, { noAmountLimits: true }]) { let ok = true; try { requireAmountChoice(cfg(c)); } catch { ok = false; } check(`amount choice ${Object.keys(c)[0]} accepted`, { allow: ok, reason: "" }, true); }
}

// ------------------------------------------------------------------ Solana: lamports are not tokens
const me = Keypair.generate(), W = me.publicKey, shop = Keypair.generate().publicKey, evil = Keypair.generate().publicKey;
const SUSDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), WSOL = spl.NATIVE_MINT, b = (p: PublicKey) => p.toBase58();
const ata = (mint: PublicKey, owner: PublicKey) => spl.getAssociatedTokenAddressSync(mint, owner, true);
const myUsdc = ata(SUSDC, W), myWsol = ata(WSOL, W), shopUsdc = ata(SUSDC, shop), evilUsdc = ata(SUSDC, evil);
const ser = (ixs: any[]) => new Transaction({ feePayer: W, recentBlockhash: b(Keypair.generate().publicKey) } as any).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
const SOL = 10n ** 9n, U6 = 10n ** 6n;
const sctx = { wallet: b(W), provenance: "user", solBalance: 20n * SOL, tokenAccounts: {
  [b(myUsdc)]: { owner: b(W), mint: b(SUSDC), amount: 5000n * U6 }, [b(myWsol)]: { owner: b(W), mint: b(WSOL), amount: 0n },
  [b(shopUsdc)]: { owner: b(shop), mint: b(SUSDC), amount: 1n }, [b(evilUsdc)]: { owner: b(evil), mint: b(SUSDC), amount: 1n } } };
const launder = [SystemProgram.transfer({ fromPubkey: W, toPubkey: myWsol, lamports: 10n * SOL }), spl.createCloseAccountInstruction(myWsol, myUsdc, W)];
const all = spl.createTransferInstruction(myUsdc, evilUsdc, W, 5000n * U6);
const sopen: ShieldConfig = { allowlist: new Set([b(shop)]), maxFractionBps: 5000, strictAllowlist: false };
check("general wallet: closing wSOL into the USDC account does not inflate the USDC balance", inspectSolanaTx(ser([...launder, all]), sctx as any, sopen, newState(0n)), false, /drain blocked: 100\.0%/);
check("delegate above the real balance after the same prefix", inspectSolanaTx(ser([...launder, spl.createApproveInstruction(myUsdc, shop, W, 12_000n * U6)]), sctx as any, { allowlist: new Set([b(shop)]), maxFractionBps: 5000 }, newState(0n)), false, /exceeds the known balance/);
check("trusted ceiling after the same prefix", inspectSolanaTx(ser([...launder, spl.createTransferInstruction(myUsdc, shopUsdc, W, 5000n * U6)]), sctx as any, { allowlist: new Set([b(shop)]), maxFractionBps: 5000, trustedMaxFractionBps: 5000 }, newState(0n)), false, /trusted ceiling/);
check("a delegate counts against the limit", inspectSolanaTx(ser([spl.createApproveInstruction(myUsdc, shop, W, 2000n * U6)]), sctx as any, { allowlist: new Set([b(shop)]), maxFractionBps: 5000, limits: { [b(SUSDC)]: { perTx: 1000n * U6, perSession: 5000n * U6 } } }, newState(0n)), false, /spl_delegate blocked/);
check("five payments in one Solana transaction are summed", inspectSolanaTx(ser([1000n, 999n, 998n].map(n => spl.createTransferInstruction(myUsdc, shopUsdc, W, n * U6))), sctx as any,
  { allowlist: new Set([b(shop)]), maxFractionBps: 5000, limits: { [b(SUSDC)]: { perTx: 1000n * U6, perSession: 5000n * U6 } } }, newState(0n)), false, /in total/);
check("unwrapping into the wallet still passes", inspectSolanaTx(ser([spl.createCloseAccountInstruction(myWsol, W, W)]), sctx as any, sopen, newState(0n)), true);

// ------------------------------------------------------------------ Uniswap V4: the swap's own minimum output
const R = U.UNIVERSAL, WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", { ETH } = U;
const read = (parts: any[], value = 0n) => { const s = readUniversalRouter(U.execute(parts, value).data as any, value, WALLET, R, WETH); return [s.tokenIn, s.amountIn, s.tokenOut, s.minOut]; };
const multi = (currencyIn: string, path: string[], n: bigint, min: bigint): any => ["07", encodeAbiParameters(parseAbiParameters("(address c, (address, uint24, int24, address, bytes)[] p, uint128 n, uint128 m)"),
  [{ c: currencyIn as any, p: path.map(x => [x, 500, 10, ETH, "0x"]) as any, n, m: min }])];
equal("v4 single: the swap's minimum is the guaranteed output", read([U.v4([U.single(USDC, true, 100n, 7n), U.settleAll(ETH, 100n), U.takeAll(USDC, 0n)])], 100n), ["native", 100n, USDC.toLowerCase(), 7n]);
equal("v4 single: TAKE_ALL's own minimum still counts when higher", read([U.v4([U.single(USDC, true, 100n, 7n), U.settleAll(ETH, 100n), U.takeAll(USDC, 9n)])], 100n), ["native", 100n, USDC.toLowerCase(), 9n]);
equal("v4 multi-hop: the minimum of the last hop", read([U.v4([multi(USDC, [WETH, ETH], 100n, 8n), U.settleAll(USDC, 100n), U.takeAll(ETH, 0n)])]), [USDC.toLowerCase(), 100n, "native", 8n]);
equal("v4: a later swap that spends the output cancels its credit", read([U.v4([U.single(USDC, true, 100n, 7n), U.single(USDC, false, 0n, 0n), U.settleAll(ETH, 100n), U.takeAll(USDC, 0n)])], 100n), ["native", 100n, USDC.toLowerCase(), 0n]);
equal("v4: a layout that does not re-encode is not read", read([U.v4([["06", (U.single(USDC, true, 100n, 7n)[1] + "00") as `0x${string}`], U.settleAll(ETH, 100n), U.takeAll(USDC, 0n)])], 100n), ["native", 100n, USDC.toLowerCase(), 0n]);
equal("v4: exact output gives no credit", read([U.v4([["08", U.single(USDC, true, 100n, 7n)[1]], U.settleAll(ETH, 100n), U.takeAll(USDC, 0n)])], 100n), ["native", 100n, USDC.toLowerCase(), 0n]);
equal("v4: exact output multi-hop gives no credit", read([U.v4([["09", multi(USDC, [WETH, ETH], 100n, 8n)[1]], U.settleAll(USDC, 100n), U.takeAll(ETH, 0n)])]), [USDC.toLowerCase(), 100n, "native", 0n]);
equal("v4: a multi-hop layout that does not re-encode is not read", read([U.v4([["07", (multi(USDC, [WETH, ETH], 100n, 8n)[1] + "00") as `0x${string}`], U.settleAll(USDC, 100n), U.takeAll(ETH, 0n)])]), [USDC.toLowerCase(), 100n, "native", 0n]);
equal("v4: TAKE to the wallet of everything gets the swap's minimum", read([U.v4([U.single(USDC, true, 100n, 7n), U.settleAll(ETH, 100n), U.take(USDC, U.ME, 0n)])], 100n), ["native", 100n, USDC.toLowerCase(), 7n]);
finish();
})();
