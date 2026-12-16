// Judging a transaction by its simulated effects. Run: npx tsx simulated-test.ts
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { encodeFunctionData, erc20Abi, parseAbi } from "viem";
import { inspectEvmSimulated, inspectSolanaSimulated, type EvmAfter, type SolanaAfter } from "./simulated.js";
import type { EvmContext } from "./evm-adapter.js";
import type { SolanaContext } from "./solana-adapter.js";
import { newState, type ShieldConfig } from "./shield.js";
import { check, equal, finish } from "./test-util.js";

const brief = (xs: any[]) => xs.filter(x => x.kind !== "contract_call").map(x => [x.kind, x.to, x.asset, x.amount, ...(x.slippageBps == null ? [] : [x.slippageBps])]);
// ---- EVM
const A = (n: string) => "0x" + n.repeat(40).slice(0, 40), ME = A("a1"), APP = A("96"), USDC = A("c3"), WETH = A("c4"), JUNK = A("99"), EVIL = A("e6"), NFT = A("d4"), SHOP = A("b2"), BOSS = A("ab");
const ectx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: ME, provenance: "user", chainId: 1, nativeBalance: 1000n, tokenBalances: { [USDC]: 1000n, [WETH]: 1000n, [JUNK]: 0n }, contracts: [APP], swapTokens: [WETH], quoteOut: (_a, _b, n) => n, ...o });
const ecfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([APP, SHOP]), authorities: new Set([BOSS]), maxFractionBps: 5000, ...o });
const after = (o: Partial<EvmAfter> = {}, t: Record<string, bigint> = {}): EvmAfter => ({ nativeBalance: 1000n, tokenBalances: { [USDC]: 1000n, [WETH]: 1000n, [JUNK]: 0n, ...t }, allowances: [], operators: [], nftsLost: [], ...o });
const evm = (a: EvmAfter, o = {}, c = ecfg(), tx: any = { to: APP, data: "0xdeadbeef" }) => inspectEvmSimulated(tx, a, ectx(o), c, newState(0n));
check("evm nothing changes", evm(after()), true);
check("evm unlisted contract, harmless simulation", evm(after(), { contracts: [] }), false, /cannot tell/);
check("evm fair swap", evm(after({}, { [USDC]: 900n, [WETH]: 1100n })), true);
equal("evm fair swap is read as one", brief(evm(after({}, { [USDC]: 900n, [WETH]: 1100n })).actions), [["swap", APP, USDC, 100n, 0]]);
check("evm swap at the slippage limit", evm(after({}, { [USDC]: 900n, [WETH]: 1097n })), true);
check("evm swap over it", evm(after({}, { [USDC]: 900n, [WETH]: 1096n })), false, /slippage 4.0%/);
check("evm swap of most of the balance", evm(after({}, { [USDC]: 400n, [WETH]: 1600n })), false, /per-swap cap/);
equal("evm swap into an unapproved token is a payment", brief(evm(after({}, { [USDC]: 900n, [JUNK]: 10n ** 9n })).actions), [["erc20_transfer", APP, USDC, 100n]]);
for (const quoteOut of [undefined, () => undefined, () => 0n]) equal("evm swap without a usable quote is a payment", brief(evm(after({}, { [USDC]: 900n, [WETH]: 1100n }), { quoteOut }).actions), [["erc20_transfer", APP, USDC, 100n]]);
check("evm drain through a listed contract", evm(after({}, { [USDC]: 0n })), false, /trusted ceiling/);
check("evm the owner raised the cap", evm(after({}, { [USDC]: 0n }), {}, ecfg({ trustedMaxFractionBps: 10001 })), true);
check("evm config missing", inspectEvmSimulated({ to: APP }, after(), ectx(), undefined as any), false, /invalid shield config/);
check("evm ETH drain through a listed contract", evm(after({ nativeBalance: 400n })), false, /trusted ceiling/);
equal("evm ETH loss", brief(evm(after({ nativeBalance: 900n })).actions), [["eth_transfer", APP, "native", 100n]]);
equal("evm two losses are two payments", brief(evm(after({ nativeBalance: 990n }, { [USDC]: 900n, [WETH]: 1100n })).actions), [["eth_transfer", APP, "native", 10n], ["erc20_transfer", APP, USDC, 100n]]);
equal("evm attached ETH is not counted twice", brief(evm(after({ nativeBalance: 900n }), {}, ecfg(), { to: APP, data: "0xdeadbeef", value: 60n }).actions), [["eth_transfer", APP, "native", 40n]]);
equal("evm attached ETH alone", brief(evm(after({ nativeBalance: 940n }), {}, ecfg(), { to: APP, data: "0xdeadbeef", value: 60n }).actions), []);
check("evm new allowance for a stranger", evm(after({ allowances: [{ token: USDC, spender: EVIL, amount: 5n }] })), false, /approval to/);
check("evm new allowance for a listed spender", evm(after({ allowances: [{ token: USDC, spender: SHOP, amount: 1000n }] })), true);
check("evm new allowance above the balance", evm(after({ allowances: [{ token: USDC, spender: SHOP, amount: 1001n }] })), false, /unlimited/);
check("evm allowance of a token without a balance", evm(after({ allowances: [{ token: EVIL, spender: SHOP, amount: 1n }] })), false, /unlimited/);
check("evm allowance removed", evm(after({ allowances: [{ token: USDC, spender: EVIL, amount: 0n }] })), true);
check("evm operator for a stranger", evm(after({ operators: [{ collection: NFT, operator: EVIL }] })), false, /operator/);
check("evm NFT lost to a stranger", evm(after({ nftsLost: [{ collection: NFT, to: EVIL, id: 1n }] })), false, /not on the allowlist/);
check("evm NFT sent to a payee", evm(after({ nftsLost: [{ collection: NFT, to: SHOP, id: 1n }] })), true);
check("evm wallet code set", evm(after({ code: "0xef0100" + EVIL.slice(2) })), false, /set_code/);
check("evm wallet code set to an authority", evm(after({ code: "0xEF0100" + BOSS.slice(2) })), true);
check("evm other code", evm(after({ code: "0x6000" })), false, /new-code/);
check("evm no code", evm(after({ code: "0x" })), true);
check("evm simulation leaves out one of three", evm({ ...after(), tokenBalances: { [USDC]: 1000n, [JUNK]: 0n } }), false, /does not report/);
equal("evm attached ETH came back", brief(evm(after(), {}, ecfg(), { to: APP, data: "0xdeadbeef", value: 60n }).actions), []);
{ const b = (calls: any[]) => encodeFunctionData({ abi: parseAbi(["function executeBatch((address target, uint256 value, bytes data)[] calls)"]), args: [calls] }), approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [SHOP as any, 30n] });
  equal("evm an approval does not explain a loss", brief(evm(after({}, { [USDC]: 900n }), {}, ecfg(), { to: ME, data: b([{ target: USDC, value: 0n, data: approve }, { target: APP, value: 0n, data: "0xdeadbeef" }]) }).actions), [["approve", SHOP, USDC, 30n], ["erc20_transfer", APP, USDC, 100n]]); }
check("evm simulation leaves a token out", evm({ ...after(), tokenBalances: { [USDC]: 1000n } }), false, /does not report/);
check("evm simulation reports an unknown token", evm(after({}, { [EVIL]: 5n })), false, /before the transaction is unknown/);
check("evm token addresses in another case", evm({ ...after(), tokenBalances: { [USDC.toUpperCase().replace("0X", "0x")]: 1000n, [WETH]: 1000n, [JUNK]: 0n } }), true);
check("evm provenance omitted", evm(after(), { provenance: undefined }), false, /provenance/);
check("evm fees still count", inspectEvmSimulated({ to: APP, data: "0xdeadbeef", gas: 100n, gasPrice: 3n }, after(), ectx(), ecfg(), newState(0n)), false, /fee budget/);
equal("evm request", evm(after()).request, { to: APP, data: "0xdeadbeef", chainId: 1 });
equal("evm refusal has no request", evm(after({ code: "0x6000" })).request, undefined);
check("evm fully decoded, yet money is missing", evm(after({ nativeBalance: 900n }), {}, ecfg(), { to: SHOP, value: 10n }), false, /several unread calls: none/);
{ const s = newState(0n), go = () => inspectEvmSimulated({ to: APP, data: "0xdeadbeef" }, after({}, { [USDC]: 900n, [WETH]: 1073n + 24n }), ectx(), ecfg(), s); let n = 0; while (n < 50 && go().allow) n++; equal("evm losses add up over a session", n, 16); }

// ---- Solana
const W = Keypair.generate().publicKey, me = W.toBase58(), app = Keypair.generate().publicKey, evil = Keypair.generate().publicKey.toBase58(), shop = Keypair.generate().publicKey, mint = Keypair.generate().publicKey.toBase58(), other = Keypair.generate().publicKey.toBase58(), acc = Keypair.generate().publicKey.toBase58(), acc2 = Keypair.generate().publicKey.toBase58();
const ix = (programId: PublicKey) => new TransactionInstruction({ programId, keys: [{ pubkey: W, isSigner: true, isWritable: true }], data: Buffer.from([1]) }), ser = (...x: TransactionInstruction[]) => new Transaction({ feePayer: W, recentBlockhash: evil } as any).add(...x).serialize({ requireAllSignatures: false }).toString("base64");
const B = 10n ** 9n, own = (amount: bigint, o = {}) => ({ owner: me, mint, amount, ...o });
const sctx = (o = {}) => ({ wallet: me, provenance: "user", solBalance: B, tokenAccounts: { [acc]: own(1000n) } as SolanaContext["tokenAccounts"], swapTokens: [other, "SOL"], quoteOut: (_a: string, _b: string, n: bigint) => n, ...o }), scfg = (o = {}): ShieldConfig => ({ allowlist: new Set([app.toBase58(), shop.toBase58()]), authorities: new Set([other]), spenders: new Set([shop.toBase58()]), maxFractionBps: 5000, ...o });
const sol = (a: Partial<SolanaAfter>, o = {}, raw = ser(ix(app))) => inspectSolanaSimulated(raw, { solBalance: B - 5000n, tokenAccounts: { [acc]: own(1000n) }, ...a }, sctx(o), scfg(), newState(0n));
check("sol only the fee", sol({}), true); equal("sol the fee is not a payment", brief(sol({}).actions), []);
check("sol unlisted program", sol({}, {}, ser(ix(new PublicKey(evil)))), false, /cannot tell/);
check("sol drain through a listed program", sol({ solBalance: 1n }), false, /trusted ceiling/);
equal("sol loss", brief(sol({ solBalance: B - 5000n - 7n }).actions), [["eth_transfer", app.toBase58(), "SOL", 7n]]);
check("sol token drain", sol({ tokenAccounts: { [acc]: own(0n) } }), false, /trusted ceiling/);
equal("sol an account missing afterwards is a loss", brief(sol({ tokenAccounts: {} }).actions), [["erc20_transfer", app.toBase58(), mint, 1000n]]);
equal("sol swap", brief(sol({ tokenAccounts: { [acc]: own(900n), [acc2]: { owner: me, mint: other, amount: 100n } } }).actions), [["swap", app.toBase58(), mint, 100n, 0]]);
equal("sol swap that opens an account: rent is still the wallet's", brief(sol({ solBalance: B - 5000n - 2_700_000n, tokenAccounts: { [acc]: own(900n), [acc2]: { owner: me, mint: other, amount: 100n } } }).actions), [["swap", app.toBase58(), mint, 100n, 0]]);
equal("sol anything beyond the rent is a loss", brief(sol({ solBalance: B - 5000n - 2_700_001n, tokenAccounts: { [acc]: own(1000n), [acc2]: { owner: me, mint: other, amount: 0n } } }).actions), [["eth_transfer", app.toBase58(), "SOL", 1n]]);
equal("sol another owner's new account earns no rent allowance", brief(sol({ solBalance: B - 5000n - 9n, tokenAccounts: { [acc]: own(1000n), [acc2]: { owner: evil, mint: other, amount: 0n } } }).actions), [["eth_transfer", app.toBase58(), "SOL", 9n]]);
equal("sol swap into SOL", brief(sol({ solBalance: B - 5000n + 100n, tokenAccounts: { [acc]: own(900n) } }).actions), [["swap", app.toBase58(), mint, 100n, 0]]);
check("sol token account given away", sol({ tokenAccounts: { [acc]: { owner: evil, mint, amount: 1000n } } }), false, /set_authority/);
check("sol wallet reassigned", sol({ walletOwner: evil }), false, /set_authority/); check("sol wallet owned by the system program", sol({ walletOwner: SystemProgram.programId.toBase58() }), true);
check("sol close authority set", sol({ tokenAccounts: { [acc]: own(1000n, { closeAuthority: evil }) } }), false, /set_authority/); check("sol close authority is the wallet", sol({ tokenAccounts: { [acc]: own(1000n, { closeAuthority: me }) } }), true);
check("sol delegate set", sol({ tokenAccounts: { [acc]: own(1000n, { delegate: evil, delegated: 1n }) } }), false, /delegates/); check("sol delegate is the wallet", sol({ tokenAccounts: { [acc]: own(1000n, { delegate: me, delegated: 9999n }) } }), true);
check("sol listed delegate", sol({ tokenAccounts: { [acc]: own(1000n, { delegate: shop.toBase58(), delegated: 1000n }) } }), true); check("sol listed delegate above the balance", sol({ tokenAccounts: { [acc]: own(1000n, { delegate: shop.toBase58(), delegated: 1001n }) } }), false, /unlimited/);
check("sol another owner's account with a delegate", sol({ tokenAccounts: { [acc]: own(1000n), [acc2]: { owner: evil, mint, amount: 1n, delegate: evil } } }), true);
check("sol balance before unknown", sol({}, { tokenAccounts: { [acc]: { owner: me, mint } } }), false, /before the transaction is unknown/);
equal("sol a decoded payment is not counted twice", brief(sol({ solBalance: B - 5000n - 50n }, {}, ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 30 }), ix(app))).actions), [["spl_transfer", shop.toBase58(), "SOL", 30n], ["eth_transfer", app.toBase58(), "SOL", 20n]]);
check("sol a loss with two unread programs", inspectSolanaSimulated(ser(ix(app), ix(shop)), { solBalance: B - 5009n, tokenAccounts: { [acc]: own(1000n) } }, sctx(), scfg(), newState(0n)), false, /several unread calls/);
check("sol two unread programs without a loss", inspectSolanaSimulated(ser(ix(app), ix(shop)), { solBalance: B - 5000n, tokenAccounts: { [acc]: own(1000n) } }, sctx(), scfg(), newState(0n)), true);
{ const raw = ser(ix(app)), bytes = Uint8Array.from(Buffer.from(raw, "base64")), d = inspectSolanaSimulated(bytes, { solBalance: B - 5000n, tokenAccounts: { [acc]: own(1000n) } }, sctx(), scfg()); bytes.fill(0); equal("sol request is a copy", Buffer.from(d.request as Uint8Array).toString("base64"), raw); equal("sol refusal has no request", sol({ solBalance: 1n }).request, undefined); }
finish();
