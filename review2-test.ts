// Holes found by the external re-review of 0.3.0 (2026-12-17, findings N1-N9) and the fixes for them. Offline: the same
// cases are also executed on a Solana VM in solana-vm/vm-test.ts. Run: npx tsx review2-test.ts
import { encodeFunctionData, erc20Abi, parseAbi } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { newState, requireAmountChoice, type ShieldConfig } from "./shield.js";
import { inspectEvmTx, inspectEvmTypedData } from "./evm-adapter.js";
import { inspectSolanaTx } from "./solana-adapter.js";
import { inspectSolanaSimulated } from "./simulated.js";
import { guardAccount } from "./guard-viem.js";
import { check, equal, finish } from "./test-util.js";

(async () => {
// ------------------------------------------------------------------ Solana set-up: 20 SOL, 5000 USDC, an empty wSOL account
const me = Keypair.generate(), W = me.publicKey, shop = Keypair.generate().publicKey, evil = Keypair.generate().publicKey, PROG = Keypair.generate().publicKey;
const USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"), WSOL = spl.NATIVE_MINT, b = (p: PublicKey) => p.toBase58();
const ata = (mint: PublicKey, owner: PublicKey) => spl.getAssociatedTokenAddressSync(mint, owner, true);
const myUsdc = ata(USDC, W), myWsol = ata(WSOL, W), spare = Keypair.generate().publicKey, shopUsdc = ata(USDC, shop), shopWsol = ata(WSOL, shop), evilUsdc = ata(USDC, evil);
const SOL = 10n ** 9n, U = 10n ** 6n, RENT = 2_039_280n;
const ser = (ixs: TransactionInstruction[]) => new Transaction({ feePayer: W, recentBlockhash: b(Keypair.generate().publicKey) } as any).add(...ixs).serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
// lamports as an integrator reads them with getAccountInfo; `bare` leaves them out
const accounts = (o: { wsol?: bigint; spareLamports?: bigint; bare?: boolean } = {}) => {
  const l = (n: bigint) => o.bare ? {} : { lamports: n };
  return { [b(myUsdc)]: { owner: b(W), mint: b(USDC), amount: 5000n * U, ...l(RENT) }, [b(myWsol)]: { owner: b(W), mint: b(WSOL), amount: o.wsol ?? 0n, ...l(RENT + (o.wsol ?? 0n)) },
    [b(spare)]: { owner: b(W), mint: b(USDC), amount: 0n, ...l(o.spareLamports ?? RENT) }, [b(shopUsdc)]: { owner: b(shop), mint: b(USDC), amount: 1n },
    [b(shopWsol)]: { owner: b(shop), mint: b(WSOL), amount: 0n }, [b(evilUsdc)]: { owner: b(evil), mint: b(USDC), amount: 1n } };
};
const sctx = (o: Parameters<typeof accounts>[0] = {}) => ({ wallet: b(W), provenance: "user", solBalance: 20n * SOL, tokenAccounts: accounts(o) });
const general: ShieldConfig = { allowlist: new Set([b(shop)]), maxFractionBps: 5000, strictAllowlist: false, noAmountLimits: true };
const strictLim: ShieldConfig = { allowlist: new Set([b(shop)]), maxFractionBps: 5000, limits: { SOL: { perTx: SOL, perSession: 2n * SOL } } };
const strictFrac: ShieldConfig = { allowlist: new Set([b(shop)]), maxFractionBps: 5000, trustedMaxFractionBps: 5000 };
const wrap = (n: bigint) => SystemProgram.transfer({ fromPubkey: W, toPubkey: myWsol, lamports: n }), close = (a: PublicKey, to: PublicKey) => spl.createCloseAccountInstruction(a, to, W);
const sol = (ixs: TransactionInstruction[], cfg: ShieldConfig, o: Parameters<typeof accounts>[0] = {}, state = true) => inspectSolanaTx(ser(ixs), sctx(o) as any, cfg, state ? newState(0n) : undefined);
const sent = (d: { actions: any[] }, to: PublicKey) => d.actions.filter(a => a.to === b(to) && a.asset === "SOL").map(a => [a.amount, a.balance]);

// ------------------------------------------------------------------ N1: SOL hidden as lamports of the wallet's own token account
const twoCloses = (to: PublicKey) => [wrap(199n * SOL / 10n), close(myWsol, spare), close(spare, to)];
check("N1a general wallet: wrap, close into an own empty account, close that to a stranger", sol(twoCloses(evil), general), false, /drain blocked: 99\.5%/);
check("N1b the same without a state", sol(twoCloses(evil), general, {}, false), false, /drain blocked: 99\.5%/);
check("N1c strict, SOL limited to 1 per transaction: the same route to the listed shop", sol(twoCloses(shop), strictLim), false, /exceeds the limit of 1000000000 per transaction/);
check("N1d strict, trusted ceiling 50%: the same route to the listed shop", sol(twoCloses(shop), strictFrac), false, /trusted ceiling/);
equal("N1e 15 wSOL already wrapped: the close to a stranger names all 15.004 SOL of the 35 the wallet has", sent(sol([close(myWsol, spare), close(spare, evil)], general, { wsol: 15n * SOL }), evil), [[15n * SOL + 2n * RENT, 35n * SOL]]);
check("N1e ... and a SOL limit stops it", sol([close(myWsol, spare), close(spare, shop)], strictLim, { wsol: 15n * SOL }), false, /exceeds the limit/);
check("N1 plain SOL parked in an own token account and closed out", sol([SystemProgram.transfer({ fromPubkey: W, toPubkey: spare, lamports: 15n * SOL }), close(spare, evil)], general), false, /drain blocked: 75\.0%/);
check("N1 SOL parked by an EARLIER transaction is read from the account's lamports", sol([close(spare, evil)], general, { spareLamports: RENT + 15n * SOL }), false, /drain blocked: 75\.0%/);
check("N1 the account's lamports unknown: closing it to someone is refused", sol(twoCloses(evil), general, { bare: true }), false, /SOL in token account .* is unknown/);
check("N1 closing into the wallet itself needs no lamports", sol([wrap(SOL), close(myWsol, W)], general, { bare: true }), true);

// ------------------------------------------------------------------ N2: SOL wrapped in this transaction counted twice
check("N2 general wallet: wrap 19.9 SOL and close the wSOL account straight to a stranger", sol([wrap(199n * SOL / 10n), close(myWsol, evil)], general), false, /drain blocked: 99\.5%/);
equal("N2 the share is of what the wallet held before, not of 39.9 SOL", sent(sol([wrap(199n * SOL / 10n), close(myWsol, evil)], { ...general, maxFractionBps: 10001, velocityCapBps: 10001 }), evil), [[199n * SOL / 10n + RENT, 20n * SOL]]);
check("N2 trusted ceiling: wrap and close to the listed shop", sol([wrap(199n * SOL / 10n), close(myWsol, shop)], strictFrac), false, /trusted ceiling/);
check("N2a the SOL limit sees wrapped SOL", sol([wrap(10n * SOL), spl.createSyncNativeInstruction(myWsol), spl.createTransferInstruction(myWsol, shopWsol, W, 10n * SOL)], strictLim), false, /exceeds the limit of 1000000000 per transaction/);
check("N2a wSOL and SOL share one limit per transaction", sol([wrap(SOL), spl.createSyncNativeInstruction(myWsol), spl.createTransferInstruction(myWsol, shopWsol, W, SOL), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: SOL / 2n })], strictLim), false, /in total/);
check("N2a a small wSOL payment within the limit", sol([wrap(SOL), spl.createSyncNativeInstruction(myWsol), spl.createTransferInstruction(myWsol, shopWsol, W, SOL)], strictLim), true);
check("tokens shuffled between two own accounts do not grow the balance", sol([spl.createTransferInstruction(myUsdc, spare, W, 5000n * U), spl.createTransferInstruction(spare, myUsdc, W, 5000n * U),
  spl.createTransferInstruction(myUsdc, spare, W, 5000n * U), spl.createTransferInstruction(spare, evilUsdc, W, 4999n * U)], general), false, /drain blocked: 100\.0%/);
check("moving all tokens between two own accounts is not a payment, even in strict mode", sol([spl.createTransferInstruction(myUsdc, spare, W, 5000n * U)], { allowlist: new Set([b(shop)]), maxFractionBps: 5000 }), true);
check("an own account closed and opened again in one transaction holds unknown SOL", sol([close(myWsol, W), spl.createAssociatedTokenAccountIdempotentInstruction(W, myWsol, W, WSOL), wrap(5n * SOL), close(myWsol, evil)], general), false, /SOL in token account .* is unknown/);
{ const w22 = spl.getAssociatedTokenAddressSync(spl.NATIVE_MINT_2022, W, false, spl.TOKEN_2022_PROGRAM_ID);
  check("a wSOL account the wallet creates holds no tokens, and SOL not known", sol([spl.createAssociatedTokenAccountInstruction(W, w22, W, spl.NATIVE_MINT_2022, spl.TOKEN_2022_PROGRAM_ID),
    spl.createCloseAccountInstruction(w22, evil, W, [], spl.TOKEN_2022_PROGRAM_ID)], general), false, /SOL in token account .* is unknown/); }
check("tokens cannot be moved twice", sol([spl.createTransferInstruction(myUsdc, spare, W, 5000n * U), spl.createTransferInstruction(myUsdc, shopUsdc, W, 5000n * U)], general), false, /exceeds balance 0/);

// ------------------------------------------------------------------ N4: limit keys that never apply
const pay10 = [SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 10n * SOL })];
const solLimit = (key: string) => sol(pay10, { allowlist: new Set([b(shop)]), maxFractionBps: 5000, limits: { [key]: { perTx: SOL, perSession: SOL } } });
check("N4 Solana: key 'native' is refused", solLimit("native"), false, /limits key 'native' is not a mint or 'SOL'/);
check("N4 Solana: key = the wSOL mint is refused", solLimit(b(WSOL)), false, /limits key 'So1.*' is wrapped SOL/);
check("N4 Solana: an EVM address is refused", solLimit("0x" + "ab".repeat(20)), false, /limits key '0x/);
check("N4 Solana: 'SOL' applies", solLimit("SOL"), false, /exceeds the limit/);
const A = (n: number) => "0x" + n.toString(16).padStart(40, "0"), WALLET = A(0xa11ce), SHOP = A(0x5409), ROUTER = A(0x7007), WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2", EUSDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", E18 = 10n ** 18n;
const ectx = (o = {}) => ({ wallet: WALLET, provenance: "user", chainId: 1, nativeBalance: 10n * E18, tokenBalances: { [WETH]: 10n * E18, [EUSDC]: 10_000n * U }, wrappedNative: WETH, routers: [ROUTER], ...o });
const ecfg = (limits: any, o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP]), spenders: new Set([SHOP, ROUTER]), maxFractionBps: 5000, limits, ...o });
const evmLimit = (key: string, tx: any = { to: SHOP, value: 9n * E18 }) => inspectEvmTx(tx, ectx() as any, ecfg({ [key]: { perTx: E18, perSession: E18 } }), newState(0n));
check("N4 EVM: the 0xEeee... placeholder is refused", evmLimit("0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"), false, /placeholder .* use 'native'/);
check("N4 EVM: key 'SOL' is refused", evmLimit("SOL"), false, /limits key 'SOL' is not a token address or 'native'/);
check("N4 EVM: key 'usdc.e' is refused", evmLimit("usdc.e"), false, /limits key 'usdc.e'/);
check("N4 EVM: WETH as a key is refused when it is the wrapped native token", evmLimit(WETH), false, /counts as 'native'/);
check("N4 EVM: 'native' applies", evmLimit("native"), false, /exceeds the limit/);
const wethPay = { to: WETH, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SHOP as `0x${string}`, 9n * E18] }) };
check("N4 EVM: WETH counts against the native limit", evmLimit("native", wethPay), false, /exceeds the limit of 1000000000000000000 per transaction/);
check("N4 EVM: without wrappedNative WETH is an ordinary token", inspectEvmTx(wethPay, ectx({ wrappedNative: undefined }) as any, ecfg({ native: { perTx: E18, perSession: E18 } }), newState(0n)), true);
{ const s = newState(0n), c = ecfg({ native: { perTx: 5n * E18, perSession: 6n * E18 } });
  inspectEvmTx({ to: SHOP, value: 4n * E18 }, ectx() as any, c, s);
  check("N4 EVM: ETH and WETH share one session limit", inspectEvmTx({ ...wethPay, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SHOP as `0x${string}`, 3n * E18] }) }, ectx() as any, c, s), false, /per session/); }

// ------------------------------------------------------------------ N5 / N8: judging by simulation
{ const call = new TransactionInstruction({ programId: PROG, keys: [{ pubkey: W, isSigner: true, isWritable: true }, { pubkey: myUsdc, isSigner: false, isWritable: true }], data: Buffer.from([1, 2, 3]) });
  const simCfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([b(shop), b(PROG)]), spenders: new Set([b(shop)]), maxFractionBps: 5000, ...o });
  const after = (usdc: bigint, o = {}) => ({ solBalance: 20n * SOL - 5000n, tokenAccounts: { ...accounts(), [b(myUsdc)]: { owner: b(W), mint: b(USDC), amount: usdc, ...o } } }) as any;
  const sim = (ixs: TransactionInstruction[], a: any, c = simCfg(), ctx: any = sctx()) => inspectSolanaSimulated(ser(ixs), a, ctx, c, newState(0n));
  check("N5 control: a listed program takes all the USDC", sim([call], after(0n)), false, /trusted ceiling/);
  check("N5 a delegation to a listed spender does not hide what the program took", sim([spl.createApproveInstruction(myUsdc, shop, W, 5000n * U), call, spl.createRevokeInstruction(myUsdc, W)], after(0n)), false, /trusted ceiling/);
  check("N5 the program taking 49% still passes", sim([call], after(2550n * U)), true);
  const lim = simCfg({ limits: { [b(USDC)]: { perTx: 500n * U, perSession: 1000n * U } } });
  check("N8 a delegation the simulation reveals counts against limits", sim([call], after(5000n * U, { delegate: b(shop), delegated: 1000n * U }), lim), false, /spl_delegate blocked: .* exceeds the limit/);
  check("N8 ... unless it was there before the transaction", sim([call], after(5000n * U, { delegate: b(shop), delegated: 1000n * U }), lim, { ...sctx(), tokenAccounts: { ...accounts(), [b(myUsdc)]: { owner: b(W), mint: b(USDC), amount: 5000n * U, delegate: b(shop), delegated: 1000n * U } } }), true);
  check("N8 a named delegation is not charged twice", sim([spl.createApproveInstruction(myUsdc, shop, W, 400n * U), call], after(5000n * U, { delegate: b(shop), delegated: 400n * U }), lim), true);
  check("N8 ... but a smaller named one does not cover it", sim([spl.createApproveInstruction(myUsdc, shop, W, 400n * U), call], after(5000n * U, { delegate: b(shop), delegated: 1000n * U }), lim), false, /spl_delegate blocked/);
  const wsolNamed = [spl.createApproveInstruction(myWsol, shop, W, 0n), call];
  check("N8 ... nor one of another asset", sim(wsolNamed, after(5000n * U, { delegate: b(shop), delegated: 1000n * U }), lim), false, /spl_delegate blocked/);
  check("N8 ... nor an earlier delegation to someone else", sim([call], after(5000n * U, { delegate: b(shop), delegated: 1000n * U }), lim, { ...sctx(), tokenAccounts: { ...accounts(), [b(myUsdc)]: { owner: b(W), mint: b(USDC), amount: 5000n * U, delegate: b(evil), delegated: 5000n * U } } }), false, /spl_delegate blocked/); }

// ------------------------------------------------------------------ N6: an amount-limit choice that limits nothing
for (const [name, c] of [["an empty limits", { limits: {} }], ["a ceiling of 100%", { trustedMaxFractionBps: 10000 }]] as const) {
  let threw = false; try { requireAmountChoice({ allowlist: new Set(), maxFractionBps: 5000, ...c } as ShieldConfig); } catch { threw = true; }
  check(`N6 ${name} is not a choice`, { allow: !threw, reason: threw ? "refused" : "accepted" }, false); }
{ let ok = true; try { requireAmountChoice({ allowlist: new Set(), maxFractionBps: 5000, trustedMaxFractionBps: 9999 }); } catch { ok = false; } check("N6 a ceiling below 100% is", { allow: ok, reason: "" }, true); }

// ------------------------------------------------------------------ N7: false refusals of the 0.3.0 whole-transaction rules
const two = [spl.createTransferInstruction(myUsdc, shopUsdc, W, 100n * U), spl.createTransferInstruction(myUsdc, shopUsdc, W, 100n * U)], strict = { allowlist: new Set([b(shop)]), maxFractionBps: 5000 };
check("N7 two equal payments in one transaction, no state", sol(two, strict, {}, false), true);
{ const s = newState(0n);
  check("N7 two equal payments in one transaction, with a state", inspectSolanaTx(ser(two), sctx() as any, strict, s), true);
  check("N7 ... a later transaction repeating one is still a duplicate", inspectSolanaTx(ser(two.slice(0, 1)), sctx() as any, strict, s), false, /duplicate payment/);
  equal("N7 ... and it is recorded once", s.recentPays.length, 1); }
const approve = (spender: string, n: bigint) => ({ to: EUSDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as `0x${string}`, n * U] }) });
const ulim = ecfg({ [EUSDC]: { perTx: 1000n * U, perSession: 3000n * U } });
check("N7 an allowance for a router the owner chose is not held to the payment limit", inspectEvmTx(approve(ROUTER, 2000n), ectx() as any, ulim, newState(0n)), true);
check("N7 ... an allowance for any other spender is", inspectEvmTx(approve(SHOP, 2000n), ectx() as any, ulim, newState(0n)), false, /approve blocked/);
{ const s = newState(0n);
  for (let i = 0; i < 4; i++) inspectEvmTx(approve(ROUTER, 900n), ectx() as any, ulim, s);
  check("N7 renewed router allowances do not use up the session limit", inspectEvmTx({ to: EUSDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [SHOP as `0x${string}`, 500n * U] }) }, ectx() as any, ulim, s), true); }
const permit = (spender: string) => ({ domain: { name: "Permit2", chainId: 1, verifyingContract: "0x000000000022d473030f116ddee9f6b43ac78ba3" }, primaryType: "PermitSingle",
  types: { PermitSingle: [{ name: "details", type: "PermitDetails" }, { name: "spender", type: "address" }, { name: "sigDeadline", type: "uint256" }], PermitDetails: [{ name: "token", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }] },
  message: { details: { token: EUSDC, amount: 2000n * U, expiration: 2n ** 40n, nonce: 0n }, spender, sigDeadline: 2n ** 40n } });
check("N7 a Permit2 signature for the router is not held to the payment limit", inspectEvmTypedData(permit(ROUTER), ectx() as any, ulim, newState(0n)), true);
check("N7 ... for another spender it is", inspectEvmTypedData(permit(SHOP), ectx() as any, ulim, newState(0n)), false, /sign_permit blocked/);

// ------------------------------------------------------------------ N9: the viem wrapper signs standard transactions only
{ const account = privateKeyToAccount(generatePrivateKey()), g = guardAccount(account, { config: { allowlist: new Set([SHOP]), maxFractionBps: 5000, noAmountLimits: true }, context: () => ({ ...ectx(), wallet: account.address }) as any });
  let err = ""; try { await (g.signTransaction as any)({ to: SHOP, value: 1n, chainId: 1, nonce: 0, gas: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, feeCurrency: SHOP }); } catch (e) { err = (e as Error).message; }
  check("N9 a chain's own transaction field is refused, not signed unjudged", { allow: err === "", reason: err }, false, /unknown transaction field 'feeCurrency'/); }
finish();
})();
