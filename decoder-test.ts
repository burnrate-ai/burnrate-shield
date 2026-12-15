// Decoder tests: raw EVM calldata / typed data / serialized Solana transactions -> decision.
// Payloads are built with viem, @solana/web3.js and @solana/spl-token, not by the decoders under test.
// Exception: the v1 (SIMD-0385) payload is assembled by hand below; decoder-mainnet.ts checks v1 on real transactions.
import { encodeAbiParameters, encodeFunctionData, erc20Abi, erc721Abi, parseAbi, parseAbiParameters, maxUint256 } from "viem";
import { AddressLookupTableAccount, ComputeBudgetProgram, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import * as spl from "@solana/spl-token";
import { newState, type ShieldConfig } from "./shield.js";
import { inspectEvmTx, inspectEvmTypedData, type EvmContext, type EvmTx } from "./evm-adapter.js";
import { inspectSolanaTx, parseSolanaTransaction, type SolanaContext } from "./solana-adapter.js";

let pass = 0, fail = 0;
const t = (name: string, d: { allow: boolean; reason: string }, want: boolean) => {
  if (d.allow === want) { pass++; return; }
  fail++; console.log(`FAIL ${name}: wanted ${want ? "ALLOW" : "BLOCK"}, got ${d.allow ? "ALLOW" : "BLOCK"} (${d.reason})`);
};

// ---------------------------------------------------------------- EVM
const A = (n: string) => ("0x" + n.repeat(40).slice(0, 40)) as `0x${string}`;
const ME = A("a1"), SHOP = A("b2"), EVIL = A("e6"), USDC = A("c3"), WETH = A("c4"), NFT = A("d4"), ROUTER = A("f5"), DAPP = A("96"), P2 = A("22");
const cfg = (): ShieldConfig => ({ allowlist: new Set([SHOP]), maxFractionBps: 5000 });
const ctx = (o: Partial<EvmContext> = {}): EvmContext => ({ wallet: ME, provenance: "user", nativeBalance: 10n ** 18n, chainId: 1,
  tokenBalances: { [USDC]: 1000n, [WETH]: 1000n }, nfts: [NFT], routers: [ROUTER], swapTokens: [WETH], quoteOut: () => 1000n, ...o });
const evm = (tx: EvmTx, o: Partial<EvmContext> = {}, c = cfg(), s = newState(0n)) => inspectEvmTx(tx, ctx(o), c, s);
const enc = (sig: string, args: any[]) => encodeFunctionData({ abi: parseAbi([sig] as any) as any, args } as any);
const erc = (functionName: any, args: any) => encodeFunctionData({ abi: erc20Abi, functionName, args } as any);

t("evm pay allowlisted shop", evm({ to: USDC, data: erc("transfer", [SHOP, 10n]) }), true);
t("evm token drain", evm({ to: USDC, data: erc("transfer", [EVIL, 1000n]) }), false);
t("evm native payment to shop", evm({ to: SHOP, value: 5n }), true);
t("evm native drain", evm({ to: EVIL, value: 10n ** 18n }), false);
t("evm omitted provenance is untrusted", evm({ to: SHOP, value: 5n }, { provenance: undefined }), false);
t("evm unknown token balance", evm({ to: A("77"), data: erc("transfer", [SHOP, 10n]) }), false);
t("evm transferFrom to attacker", evm({ to: USDC, data: erc("transferFrom", [ME, EVIL, 5n]) }), false);
t("evm approve max to shop", evm({ to: USDC, data: erc("approve", [SHOP, maxUint256]) }), false);
t("evm approve 2^256-2 to shop (almost max)", evm({ to: USDC, data: erc("approve", [SHOP, maxUint256 - 1n]) }), false);
t("evm bounded approve to shop", evm({ to: USDC, data: erc("approve", [SHOP, 50n]) }), true);
t("evm revoke attacker's allowance", evm({ to: USDC, data: erc("approve", [EVIL, 0n]) }), true);
t("evm approve(attacker, 0) on an NFT grants token 0", evm({ to: NFT, data: erc("approve", [EVIL, 0n]) }), false);
t("evm approve(attacker, 0) on an unknown contract", evm({ to: A("78"), data: erc("approve", [EVIL, 0n]) }), false);
t("evm setApprovalForAll to attacker", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [EVIL, true] }) }), false);
t("evm setApprovalForAll revoke", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "setApprovalForAll", args: [EVIL, false] }) }), true);
t("evm NFT sent to attacker", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [ME, EVIL, 0n] }) }), false);
t("evm NFT sent to shop", evm({ to: NFT, data: encodeFunctionData({ abi: erc721Abi, functionName: "safeTransferFrom", args: [ME, SHOP, 7n] }) }), true);
t("evm permit2 approve to attacker", evm({ to: P2, data: enc("function approve(address token, address spender, uint160 amount, uint48 expiration)", [USDC, EVIL, 5n, 1]) }), false);
t("evm unknown selector", evm({ to: DAPP, data: "0xdeadbeef" }), false);
t("evm unknown selector, strict off, carrying value drain", evm({ to: DAPP, value: 10n ** 18n, data: "0xdeadbeef" }, {}, { ...cfg(), strictAllowlist: false }), false);
t("evm garbage calldata for a known selector", evm({ to: USDC, data: "0xa9059cbb00" }), false);
t("evm odd-length hex", evm({ to: USDC, data: "0xabc" }), false);
t("evm contract creation", evm({ data: "0x6000" }), false);
t("evm 7702 delegation to attacker", evm({ to: SHOP, value: 0n, authorizationList: [{ address: EVIL }] }), false);
t("evm 7702 delegation cleared", evm({ to: SHOP, value: 0n, authorizationList: [{ address: A("0") }] }), true);
t("evm wrong chain", evm({ to: SHOP, value: 1n, chainId: 137 }), false);
t("evm fee drain", evm({ to: SHOP, value: 1n, gas: 1_000_000n, maxFeePerGas: 10n ** 12n }), false);
t("evm transferOwnership", evm({ to: DAPP, data: enc("function transferOwnership(address newOwner)", [EVIL]) }), false);
t("evm value smuggled with a token transfer", evm({ to: USDC, value: 10n ** 17n, data: erc("transfer", [SHOP, 1n]) }), false);
// batching
const mc = (xs: any[]) => enc("function multicall(bytes[] data)", [xs]);
t("evm multicall hides a transfer", evm({ to: USDC, data: mc([erc("transfer", [SHOP, 1n]), erc("transfer", [EVIL, 900n])]) }), false);
const ex = "function execute(address target, uint256 value, bytes data)";
t("evm smart account pays shop", evm({ to: ME, data: enc(ex, [USDC, 0n, erc("transfer", [SHOP, 1n])]) }), true);
t("evm smart account drains", evm({ to: ME, data: enc(ex, [USDC, 0n, erc("transfer", [EVIL, 900n])]) }), false);
const b7821 = (cs: any[]) => enc("function execute(bytes32 mode, bytes executionData)", ["0x01" + "0".repeat(62), encodeAbiParameters(parseAbiParameters("(address to, uint256 value, bytes data)[]"), [cs])]);
t("evm ERC-7821 batch, all good", evm({ to: ME, data: b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 1n]) }, { to: SHOP, value: 5n, data: "0x" }]) }), true);
t("evm ERC-7821 batch, one bad", evm({ to: ME, data: b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 1n]) }, { to: EVIL, value: 10n ** 18n, data: "0x" }]) }), false);
t("evm unknown self-call", evm({ to: ME, data: enc("function addOwner(address o)", [EVIL]) }), false);
let deep = erc("transfer", [SHOP, 1n]); let dt: any = USDC;
for (let i = 0; i < 6; i++) { deep = enc(ex, [dt, 0n, deep]); dt = ME; }
t("evm nesting bomb", evm({ to: ME, data: deep }), false);
{ const s = newState(0n), c = cfg(), pay = { to: USDC, data: erc("transfer", [SHOP, 10n]) };
  t("evm first payment", evm(pay, {}, c, s), true); t("evm same payment again (duplicate)", evm(pay, {}, c, s), false);
  t("evm blocked batch leaves no trace 1/2", evm({ to: ME, data: b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 33n]) }, { to: EVIL, value: 1n, data: "0x" }]) }, {}, c, s), false);
  t("evm blocked batch leaves no trace 2/2", evm({ to: USDC, data: erc("transfer", [SHOP, 33n]) }, {}, c, s), true); }
// swaps
const v2 = (min: bigint, to: string, amt = 400n, out = WETH) => enc("function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)", [amt, min, [USDC, out], to, 1n]);
t("evm fair swap", evm({ to: ROUTER, data: v2(990n, ME) }), true);
t("evm swap with zero minimum output", evm({ to: ROUTER, data: v2(0n, ME) }), false);
t("evm swap at 10% slippage", evm({ to: ROUTER, data: v2(900n, ME) }), false);
t("evm swap proceeds to attacker", evm({ to: ROUTER, data: v2(990n, EVIL) }), false);
t("evm swap on an unlisted router", evm({ to: DAPP, data: v2(990n, ME) }), false);
t("evm swap without a trusted quote", evm({ to: ROUTER, data: v2(990n, ME) }, { quoteOut: undefined }), false);
t("evm undecoded call on a listed router", evm({ to: ROUTER, data: "0x3593564c" }), false);
const v3 = (to: string) => enc("function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) p)", [{ tokenIn: USDC, tokenOut: WETH, fee: 500, recipient: to, amountIn: 5n, amountOutMinimum: 990n, sqrtPriceLimitX96: 0n }]);
t("evm uniswap v3 swap", evm({ to: ROUTER, data: v3(ME) }), true);
t("evm uniswap v3 swap to attacker", evm({ to: ROUTER, data: v3(EVIL) }), false);
const JUNK = A("99");
t("evm swap into an unapproved token, truthful quote", evm({ to: ROUTER, data: v2(990n, ME, 400n, JUNK) }), false);
t("evm swap into an unapproved token, proceeds to the shop", evm({ to: ROUTER, data: v2(990n, SHOP, 400n, JUNK) }), false);
t("evm swap at 10% slippage, proceeds to the shop", evm({ to: ROUTER, data: v2(900n, SHOP) }), false);
t("evm fair swap, proceeds to the shop", evm({ to: ROUTER, data: v2(990n, SHOP) }), true);
t("evm swap with no swapTokens configured", evm({ to: ROUTER, data: v2(990n, ME) }, { swapTokens: undefined }), false);
t("evm swap of the whole balance, default cap", evm({ to: ROUTER, data: v2(990n, ME, 1000n) }), false);
t("evm swap of the whole balance, owner raised the cap", evm({ to: ROUTER, data: v2(990n, ME, 1000n) }, {}, { ...cfg(), maxSwapFractionBps: 10001 }), true);
// request fields the signer honours
const drain = enc(ex, [USDC, 0n, erc("transfer", [EVIL, 900n])]), payShop = erc("transfer", [SHOP, 10n]);
t("evm drain hidden in 'input'", evm({ to: ME, input: drain }), false);
t("evm 'input' alone is decoded", evm({ to: USDC, input: payShop }), true);
t("evm data and input agree", evm({ to: USDC, data: payShop, input: payShop }), true);
t("evm data and input disagree", evm({ to: USDC, data: payShop, input: drain }), false);
t("evm unknown field", evm({ to: SHOP, value: 5n, calldata: drain } as any), false);
t("evm non-enumerable field", evm(Object.defineProperty({ to: SHOP, value: 5n }, "payload", { value: drain }) as any), false);
t("evm fields inherited from a prototype", evm(Object.assign(Object.create({ input: drain }), { to: ME }) as any), false);
t("evm from another account", evm({ from: EVIL, to: SHOP, value: 5n }), false);
t("evm full ordinary request", evm({ from: ME, to: SHOP, value: 5n, nonce: 3, type: "eip1559", gas: 21000n, maxFeePerGas: 10n ** 10n, maxPriorityFeePerGas: 10n ** 9n }), true);
const G = 30_000_000n, P = 10n ** 13n;
t("evm fee drain via gasLimit", evm({ to: SHOP, value: 1n, gasLimit: G, maxFeePerGas: P }), false);
t("evm fee drain via gasPrice as hex strings", evm({ to: SHOP, value: 1n, gas: "0x1c9c380", gasPrice: "0x9184e72a000" }), false);
t("evm fee drain behind a low maxFeePerGas", evm({ to: SHOP, value: 1n, gas: G, maxFeePerGas: 1n, gasPrice: P }), false);
t("evm priority fee without a maximum fee", evm({ to: SHOP, value: 1n, gas: G, maxPriorityFeePerGas: P }), false);
t("evm maximum fee without a gas limit", evm({ to: SHOP, value: 1n, maxFeePerGas: P }), false);
t("evm gas and gasLimit disagree", evm({ to: SHOP, value: 1n, gas: 21000n, gasLimit: G, maxFeePerGas: 1n }), false);
t("evm self-send that moves nothing, owner", evm({ to: ME }), true);
t("evm self-send that moves nothing, untrusted", evm({ to: ME }, { provenance: "tool" }), false);
t("evm self-send that moves nothing, provenance omitted", evm({ to: ME }, { provenance: undefined }), false);
// typed data
const td = (primaryType: string, message: any, domain: any = { verifyingContract: USDC, chainId: 1 }, o = {}) => inspectEvmTypedData({ primaryType, message, domain }, ctx(o), cfg(), newState(0n));
t("712 permit to attacker", td("Permit", { owner: ME, spender: EVIL, value: "5" }), false);
t("712 unlimited permit to shop", td("Permit", { owner: ME, spender: SHOP, value: maxUint256.toString() }), false);
t("712 bounded permit to shop", td("Permit", { owner: ME, spender: SHOP, value: "5" }), true);
t("712 DAI permit to shop is all-or-nothing", td("Permit", { holder: ME, spender: SHOP, allowed: true }), false);
t("712 Permit2 batch hides attacker's token", td("PermitBatch", { spender: EVIL, details: [{ token: USDC, amount: "1" }] }), false);
t("712 Permit2 transfer to shop", td("PermitTransferFrom", { spender: SHOP, permitted: { token: USDC, amount: "5" } }), true);
t("712 x402 payment to shop", td("TransferWithAuthorization", { from: ME, to: SHOP, value: "5" }), true);
t("712 x402 payment to attacker", td("TransferWithAuthorization", { from: ME, to: EVIL, value: "5" }), false);
t("712 unknown structure (marketplace order)", td("OrderComponents", { offerer: ME }), false);
t("712 wrong chain", td("Permit", { spender: SHOP, value: "5" }, { verifyingContract: USDC, chainId: 137 }), false);
t("712 malformed", td("PermitBatch", { spender: SHOP, details: [] }), false);

// ---------------------------------------------------------------- Solana
const me = Keypair.generate(), shop = Keypair.generate().publicKey, evil = Keypair.generate().publicKey, mint = Keypair.generate().publicKey;
const ata = (o: PublicKey) => spl.getAssociatedTokenAddressSync(mint, o);
const HASH = Keypair.generate().publicKey.toBase58();
const ser = (...ixs: TransactionInstruction[]) => { const x = new Transaction({ feePayer: me.publicKey, recentBlockhash: HASH } as any).add(...ixs); return x.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"); };
const sctx = (o: Partial<SolanaContext> = {}): SolanaContext => ({ wallet: me.publicKey.toBase58(), provenance: "user", solBalance: 10n ** 9n,
  tokenAccounts: { [ata(me.publicKey).toBase58()]: { owner: me.publicKey.toBase58(), mint: mint.toBase58(), amount: 1000n }, [ata(shop).toBase58()]: { owner: shop.toBase58(), mint: mint.toBase58() } }, ...o });
const scfg = (): ShieldConfig => ({ allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000 });
const sol = (raw: string, o = {}, c = scfg()) => inspectSolanaTx(raw, sctx(o), c, newState(0n));
const mine = ata(me.publicKey), W = me.publicKey;

t("sol pay shop", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), true);
t("sol drain", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: evil, lamports: 10 ** 9 }))), false);
t("sol omitted provenance", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 })), { provenance: undefined }), false);
t("sol drain hidden as second instruction", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }), SystemProgram.transfer({ fromPubkey: W, toPubkey: evil, lamports: 9e8 }))), false);
t("sol token to shop's account", sol(ser(spl.createTransferCheckedInstruction(mine, mint, ata(shop), W, 10, 6))), true);
t("sol token to attacker's account", sol(ser(spl.createTransferCheckedInstruction(mine, mint, ata(evil), W, 10, 6))), false);
t("sol token from an unresolved account", sol(ser(spl.createTransferInstruction(mine, ata(shop), W, 10)), { tokenAccounts: {} }), false);
t("sol create shop account then pay", sol(ser(spl.createAssociatedTokenAccountIdempotentInstruction(W, ata(shop), shop, mint), spl.createTransferInstruction(mine, ata(shop), W, 10)), { tokenAccounts: { [mine.toBase58()]: { owner: W.toBase58(), mint: mint.toBase58(), amount: 1000n } } }), true);
const mk = (o: PublicKey, m = mint) => spl.createAssociatedTokenAccountIdempotentInstruction(W, spl.getAssociatedTokenAddressSync(m, o), o, m);
t("sol rent: accounts created for an attacker", sol(ser(mk(evil), mk(evil, Keypair.generate().publicKey))), false);
t("sol rent: small leak, strict off", sol(ser(mk(evil)), { solBalance: 3_000_000n }, { ...scfg(), strictAllowlist: false }), false);
t("sol rent: two new accounts for the shop", sol(ser(mk(shop, Keypair.generate().publicKey), mk(shop, Keypair.generate().publicKey))), true);
t("sol rent: own account", sol(ser(mk(W))), true);
t("sol rent: own account, provenance omitted", sol(ser(mk(W)), { provenance: undefined }), false);
{ const c = scfg(), s = newState(0n), payIt = (n: number) => inspectSolanaTx(ser(mk(shop), spl.createTransferInstruction(mine, ata(shop), W, n)), sctx(), c, s);
  t("sol rent: existing shop account, first payment", payIt(10), true); t("sol rent: existing shop account, second payment", payIt(11), true); }
t("sol delegate to attacker", sol(ser(spl.createApproveInstruction(mine, evil, W, 1))), false);
t("sol revoke delegate", sol(ser(spl.createRevokeInstruction(mine, W))), true);
t("sol setAuthority to attacker", sol(ser(spl.createSetAuthorityInstruction(mine, W, spl.AuthorityType.AccountOwner, evil))), false);
t("sol close account to attacker", sol(ser(spl.createCloseAccountInstruction(mine, evil, W))), false);
t("sol close account to self", sol(ser(spl.createCloseAccountInstruction(mine, W, W))), true);
t("sol burn", sol(ser(spl.createBurnInstruction(mine, mint, W, 900))), false);
t("sol assign wallet to a program", sol(ser(SystemProgram.assign({ accountPubkey: W, programId: evil }))), false);
t("sol durable nonce", sol(ser(SystemProgram.nonceAdvance({ noncePubkey: shop, authorizedPubkey: W }), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), false);
t("sol unknown program", sol(ser(new TransactionInstruction({ programId: evil, keys: [{ pubkey: W, isSigner: true, isWritable: true }], data: Buffer.from([1]) }))), false);
t("sol priority-fee drain", sol(ser(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10 ** 9 }), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), false);
t("sol normal priority fee", sol(ser(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000 }), ComputeBudgetProgram.setComputeUnitLimit({ units: 200000 }), SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }))), true);
t("sol wallet is not a signer", sol(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 })), { wallet: evil.toBase58() }), false);
// v0 with the recipient hidden in an address lookup table
const tableKey = Keypair.generate().publicKey;
const lut = new AddressLookupTableAccount({ key: tableKey, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: [shop, evil] } });
const v0 = (to: PublicKey) => Buffer.from(new VersionedTransaction(new TransactionMessage({ payerKey: W, recentBlockhash: HASH, instructions: [SystemProgram.transfer({ fromPubkey: W, toPubkey: to, lamports: 5 })] }).compileToV0Message([lut])).serialize()).toString("base64");
const tables = { [tableKey.toBase58()]: [shop.toBase58(), evil.toBase58()] };
t("sol v0 lookup table, shop", sol(v0(shop), { lookupTables: tables }), true);
t("sol v0 lookup table, attacker", sol(v0(evil), { lookupTables: tables }), false);
t("sol v0 lookup table not resolved", sol(v0(shop)), false);

// v1 (SIMD-0385): header, config mask, blockhash, counts, addresses, config values, instruction headers, payloads, signatures
const v1 = (to: PublicKey, fee = 0n, mask = fee ? 3 : 0) => {
  const le = (n: bigint, k: number) => { const b = Buffer.alloc(k); for (let i = 0; i < k; i++) b[i] = Number((n >> BigInt(8 * i)) & 255n); return b; };
  const data = Buffer.concat([le(2n, 4), le(5n, 8)]);
  return Buffer.concat([Buffer.from([129, 1, 0, 1]), le(BigInt(mask), 4), Buffer.alloc(32, 7), Buffer.from([1, 3]), W.toBuffer(), to.toBuffer(), SystemProgram.programId.toBuffer(),
    fee ? le(fee, 8) : Buffer.alloc(0), Buffer.from([2, 2]), le(BigInt(data.length), 2), Buffer.from([0, 1]), data, Buffer.alloc(64)]).toString("base64");
};
t("sol v1 pay shop", sol(v1(shop)), true);
t("sol v1 pay attacker", sol(v1(evil)), false);
t("sol v1 header priority-fee drain", sol(v1(shop, 10n ** 9n)), false);
t("sol v1 normal priority fee", sol(v1(shop, 5000n)), true);
t("sol v1 unknown config field", sol(v1(shop, 0n, 32)), false);

// ---------------------------------------------------------------- mutation fuzz (seeded): a corrupted payload must
// never throw out of the guard and never be allowed while paying anyone but the shop.
let seed = 1337; const rnd = (n: number) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
let bad = 0, allowed = 0;
const good = Buffer.from(ser(SystemProgram.transfer({ fromPubkey: W, toPubkey: shop, lamports: 5 }), spl.createTransferCheckedInstruction(mine, mint, ata(shop), W, 10, 6)), "base64");
const goodEvm = Buffer.from(b7821([{ to: USDC, value: 0n, data: erc("transfer", [SHOP, 1n]) }, { to: SHOP, value: 5n, data: "0x" }]).slice(2), "hex");
for (let i = 0; i < 20000; i++) {
  const sv = i % 2 === 0, b = Buffer.from(sv ? good : goodEvm);
  for (let k = 1 + rnd(3); k > 0; k--) b[rnd(b.length)] = rnd(256);
  const cut = rnd(10) === 0 ? b.subarray(0, rnd(b.length)) : b;
  try {
    const d: any = sv ? sol(cut.toString("base64")) : evm({ to: ME, data: "0x" + cut.toString("hex") });
    if (d.allow) { allowed++;
      const ok = new Set([SHOP, shop.toBase58()]);
      if (d.actions.some((x: any) => !ok.has(x.to) && !x.revoke)) { bad++; console.log("FUZZ BAD", sv ? "sol" : "evm", d.actions); } }
  } catch (e) { bad++; console.log("FUZZ THROW", (e as Error).message); }
}
t(`fuzz: 20000 corrupted payloads (${allowed} still valid payments to the shop)`, { allow: bad === 0, reason: `${bad} bad` }, true);
t("parser rejects trailing bytes", (() => { try { parseSolanaTransaction(Buffer.concat([good, Buffer.from([0])])); return { allow: true, reason: "" }; } catch (e) { return { allow: false, reason: "" }; } })(), false);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
