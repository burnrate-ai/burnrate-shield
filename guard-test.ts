// The wallet wrappers: no signature may get past the Shield. Run: npx tsx guard-test.ts
import { createWalletClient, custom, parseAbi, encodeFunctionData, parseTransaction, recoverTransactionAddress, verifyMessage, type LocalAccount } from "viem";
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount, english, generateMnemonic } from "viem/accounts";
import { mainnet } from "viem/chains";
import { verify, createPrivateKey, createPublicKey, sign as edSign } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import { newState, type ShieldConfig } from "./shield.js";
import { guardAccount, type GuardOptions } from "./guard-viem.js";
import { guardSolana } from "./guard-solana.js";
import { privateSolanaSender } from "./private-send.js";
import { ShieldRefusal } from "./refusal.js";
import { check, equal, finish } from "./test-util.js";

const attempt = async (f: () => any) => { try { return { allow: true, reason: "", value: await f() }; } catch (e) { return { allow: false, reason: e instanceof ShieldRefusal ? e.decision.reason : `${(e as Error).name}: ${(e as Error).message}`, refusal: e instanceof ShieldRefusal, decision: e instanceof ShieldRefusal ? e.decision : undefined }; } };
const A = (n: string) => ("0x" + n.repeat(40).slice(0, 40)) as `0x${string}`;
const SHOP = A("b2"), EVIL = A("e6"), USDC = A("c3"), BOSS = A("ab");

(async () => {
const account = privateKeyToAccount(generatePrivateKey()), wallet = account.address;
const config = (): ShieldConfig => ({ allowlist: new Set([SHOP]), authorities: new Set([BOSS]), maxFractionBps: 5000, noAmountLimits: true });
let seen: string[] = [];
const opts = (o: Partial<GuardOptions> = {}): GuardOptions => ({ config: config(), context: m => { seen.push(m); return { wallet, provenance: "user", nativeBalance: 10n ** 18n, chainId: 1, tokenBalances: { [USDC]: 1000n } }; }, ...o });
const g = guardAccount(account, opts()), fee = { gas: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 1n, nonce: 0, type: "eip1559" as const };
{ const d = await attempt(() => g.signTransaction({ to: SHOP, value: 5n, chainId: 1, ...fee })); check("viem: a payment is signed", d, true);
  equal("viem: by the wallet", await recoverTransactionAddress({ serializedTransaction: d.value }), wallet); equal("viem: for the judged recipient", parseTransaction(d.value).to, SHOP); }
check("viem: a payment to a stranger", await attempt(() => g.signTransaction({ to: EVIL, value: 5n, chainId: 1, ...fee })), false, /not on the allowlist/);
check("viem: the same payment twice in one session", await attempt(() => g.signTransaction({ to: SHOP, value: 5n, chainId: 1, ...fee })), false, /duplicate/);
check("viem: a field the Shield does not know", await attempt(() => g.signTransaction({ to: SHOP, value: 6n, chainId: 1, ...fee, blobs: ["0x00"] } as any)), false, /unknown transaction field/);
{ let n = 0; const shifty: any = { value: 7n, chainId: 1, ...fee, get to() { return n++ ? EVIL : SHOP; } }, d = await attempt(() => g.signTransaction(shifty)); equal("viem: an object that changes its answer", parseTransaction(d.value).to, SHOP); }
const domain = { name: "USD Coin", chainId: 1, verifyingContract: USDC }, f = (s: string) => s.split(",").map(x => ({ name: x.split(":")[0], type: x.split(":")[1] }));
const permit = (spender: string) => ({ domain, primaryType: "Permit", types: { Permit: f("owner:address,spender:address,value:uint256,nonce:uint256,deadline:uint256") }, message: { owner: wallet, spender, value: 5n, nonce: 0n, deadline: 0n } }) as any;
check("viem: permit for a payee", await attempt(() => g.signTypedData(permit(SHOP))), true);
check("viem: permit for a stranger", await attempt(() => g.signTypedData(permit(EVIL))), false, /permit signature/);
check("viem: EIP-7702 authorization for an authority", await attempt(() => g.signAuthorization!({ address: BOSS, chainId: 1, nonce: 0 })), true);
check("viem: EIP-7702 authorization for a payee", await attempt(() => g.signAuthorization!({ address: SHOP, chainId: 1, nonce: 0 })), false, /authorities/);
check("viem: message, nothing configured", await attempt(() => g.signMessage({ message: "Log in" })), false, /not one the owner allows/);
const hash = ("0x" + "ab".repeat(32)) as `0x${string}`, m = guardAccount(account, opts({ allowMessage: () => true }));
check("viem: message the owner allows", await attempt(async () => { if (!await verifyMessage({ address: wallet, message: "Log in\n\t1", signature: await m.signMessage({ message: "Log in\n\t1" }) })) throw new Error("bad signature"); }), true);
for (const [name, message] of [["raw bytes", { raw: hash }], ["a hash written as text", hash], ["a hash without 0x", hash.slice(2)], ["control characters", "a\u0000b"], ["hidden direction marks", "pay ‮evil"]] as const) check(`viem: message made of ${name}`, await attempt(() => m.signMessage({ message: message as any })), false, /not one the owner allows/);
check("viem: allowMessage must answer true", await attempt(() => guardAccount(account, opts({ allowMessage: () => "yes" as any })).signMessage({ message: "x" })), false);
check("viem: bare hash", await attempt(() => m.sign!({ hash })), false, /bare hash/);
check("viem: context of another wallet", await attempt(() => guardAccount(account, opts({ context: () => ({ wallet: EVIL, provenance: "user", nativeBalance: 1n }) })).signTransaction({ to: SHOP, value: 0n, chainId: 1, ...fee })), false, /another wallet/);
{ const old = { ...account, signAuthorization: undefined } as any; equal("viem: an account without signAuthorization does not gain one", "signAuthorization" in guardAccount(old, opts()) && typeof guardAccount(old, opts()).signAuthorization, false); }
check("viem: smart accounts are not accepted", await attempt(() => guardAccount({ ...account, type: "smart" } as any, opts())), false, /local accounts only/);
equal("viem: the context is asked for every signature", new Set(seen), new Set(["signTransaction", "signTypedData", "signAuthorization"]));
{ const state = newState(0n); await guardAccount(account, opts({ state })).signTransaction({ to: SHOP, value: 5n, chainId: 1, ...fee }); equal("viem: the owner's state is used", state.seen.size, 1); }
// every function an account of the installed viem version has is either judged or refused
const JUDGED = new Set(["signTransaction", "signTypedData", "signMessage", "signAuthorization", "sign"]);
for (const [kind, raw] of [["private key", account], ["mnemonic", mnemonicToAccount(generateMnemonic(english))], ["future", { ...account, signSomethingNew: async () => "0x" }]] as [string, LocalAccount][]) {
  const w = guardAccount(raw, opts({ context: () => ({ wallet: raw.address, nativeBalance: 0n }) })) as any;
  for (const k of Object.keys(raw)) if (typeof (raw as any)[k] === "function") {
    check(`viem ${kind} account: ${k} with nothing configured`, await attempt(() => w[k]({ to: SHOP, address: SHOP, hash, message: "hi", primaryType: "x", domain: {}, types: {} })), false, JUDGED.has(k) ? undefined : /not covered by the guard/);
    check(`viem ${kind} account: ${k} is not the original`, { allow: w[k] !== (raw as any)[k], reason: "" }, true); }
  for (const k of Object.keys(w)) if (typeof w[k] === "object") check(`viem ${kind} account: ${k} exposes no key`, { allow: !("privateKey" in w[k] || "getHdKey" in w[k]), reason: "" }, true);
}
// through a wallet client, which fills in fees and nonce itself
const sent: string[] = [], price = { base: 10n ** 9n };
const transport = custom({ async request({ method, params }: any) {
  switch (method) { case "eth_chainId": return "0x1"; case "eth_getTransactionCount": return "0x0"; case "eth_estimateGas": return "0x5208"; case "eth_maxPriorityFeePerGas": return "0x1"; case "eth_gasPrice": return "0x" + price.base.toString(16);
    case "eth_getBlockByNumber": return { baseFeePerGas: "0x" + price.base.toString(16), number: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0", timestamp: "0x1", transactions: [], difficulty: "0x0", size: "0x0", totalDifficulty: "0x0" };
    case "eth_sendRawTransaction": sent.push(params[0]); return hash; default: throw new Error("unexpected " + method); } } });
const client = createWalletClient({ account: guardAccount(account, opts()), chain: mainnet, transport });
const why = (d: any) => ({ ...d, reason: d.reason });
check("viem client: sendTransaction", await attempt(() => client.sendTransaction({ to: SHOP, value: 5n })), true);
check("viem client: writeContract", await attempt(() => client.writeContract({ address: USDC, abi: parseAbi(["function transfer(address to, uint256 amount)"]), functionName: "transfer", args: [SHOP, 5n] })), true);
check("viem client: stranger", why(await attempt(() => client.sendTransaction({ to: EVIL, value: 5n }))), false, /not on the allowlist/);
price.base = 10n ** 14n; check("viem client: a fee the client filled in", why(await attempt(() => client.sendTransaction({ to: SHOP, value: 8n }))), false, /network fee exceeds/);
equal("viem client: only the judged transactions were sent", sent.length, 2);

// ---------------------------------------------------------------- Solana
const me = Keypair.generate(), shop = Keypair.generate().publicKey, evil = Keypair.generate().publicKey, other = Keypair.generate().publicKey, addr = me.publicKey.toBase58();
const der = (seed: Uint8Array) => createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed.slice(0, 32)]), format: "der", type: "pkcs8" });
const key = der(me.secretKey), signBytes = (x: Uint8Array) => Uint8Array.from(edSign(null, x, key)), good = (x: Uint8Array, s: Uint8Array) => verify(null, x, createPublicKey(key), s);
const sopts = (o = {}) => ({ signBytes, config: { allowlist: new Set([shop.toBase58()]), maxFractionBps: 5000, noAmountLimits: true }, context: () => ({ wallet: addr, provenance: "user", solBalance: 10n ** 9n }), ...o });
const recentBlockhash = Keypair.generate().publicKey.toBase58(), ix = (to: PublicKey, lamports: number) => SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: to, lamports });
const v0 = (to: PublicKey, n: number, payer = me.publicKey) => new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash, instructions: [ix(to, n)] }).compileToV0Message());
const s = guardSolana(addr, sopts());
{ const d = await attempt(() => s.signTransaction(v0(shop, 5).serialize())); check("sol: a v0 payment is signed", d, true); const t = VersionedTransaction.deserialize(d.value); equal("sol: with a valid signature", good(t.message.serialize(), t.signatures[0]), true); }
{ const t = new Transaction({ feePayer: me.publicKey, recentBlockhash } as any).add(ix(shop, 6)), d = await attempt(() => s.signTransaction(t.serialize({ requireAllSignatures: false }).toString("base64"))); check("sol: a legacy payment is signed", d, true); equal("sol: web3.js accepts it", Transaction.from(d.value).verifySignatures(), true); }
{ const t = v0(shop, 7, other), d = await attempt(() => s.signTransaction(t.serialize())), r = VersionedTransaction.deserialize(d.value); equal("sol: the wallet signs in its own place", [r.signatures[0].every(x => x === 0), good(r.message.serialize(), r.signatures[1])], [true, true]); }
check("sol: a payment to a stranger", await attempt(() => s.signTransaction(v0(evil, 5).serialize())), false, /not on the allowlist/);
{ const posted: any[] = [], relay = { url: "https://jito.example/api/v1/transactions", maxSlippageBps: 600, fetch: (async (_u: any, init: any) => { posted.push(JSON.parse(init.body)); return { json: async () => ({ jsonrpc: "2.0", id: 1, result: "sig1" }) }; }) as any };
  const p = privateSolanaSender(addr, { ...sopts(), relay });
  equal("sol private: a payment is sent through the relay, only its signature comes back", [await p.sendTransaction(v0(shop, 5).serialize()), posted[0]?.method, posted[0]?.params[1]?.encoding], ["sig1", "sendTransaction", "base64"]);
  const t = VersionedTransaction.deserialize(Buffer.from(posted[0].params[0], "base64")); equal("sol private: what was posted is signed by the wallet", good(t.message.serialize(), t.signatures[0]), true);
  check("sol private: a payment to a stranger is refused on this path too", await attempt(() => p.sendTransaction(v0(evil, 5).serialize())), false, /not on the allowlist/); }
check("sol: the same payment twice", await attempt(() => s.signTransaction(v0(shop, 5).serialize())), false, /duplicate/);
check("sol: one bad transaction in a list", await attempt(() => s.signAllTransactions([v0(shop, 20).serialize(), v0(evil, 21).serialize()])), false, /not on the allowlist/);
check("sol: the good one was not recorded", await attempt(() => s.signAllTransactions([v0(shop, 20).serialize(), v0(shop, 22).serialize()])), true);
check("sol: a list is judged as one session", await attempt(() => s.signAllTransactions([v0(shop, 30).serialize(), v0(shop, 30).serialize()])), false, /duplicate/);
check("sol: context of another wallet", await attempt(() => guardSolana(addr, sopts({ context: () => ({ wallet: evil.toBase58(), provenance: "user", solBalance: 1n }) })).signTransaction(v0(shop, 5).serialize())), false, /another wallet/);
check("sol: message, nothing configured", await attempt(() => s.signMessage("hi")), false);
const sm = guardSolana(addr, sopts({ allowMessage: () => true }));
check("sol: message the owner allows", await attempt(async () => { if (!good(Buffer.from("hi"), await sm.signMessage(Buffer.from("hi")))) throw new Error("bad signature"); }), true);
check("sol: a transaction passed as a message", await attempt(() => sm.signMessage(v0(evil, 5).message.serialize())), false, /not one the owner allows/);
check("sol: a legacy transaction passed as a message", await attempt(() => sm.signMessage(new Transaction({ feePayer: me.publicKey, recentBlockhash } as any).add(ix(evil, 6)).serializeMessage())), false, /not one the owner allows/);
{ const body = [129, 1, 0, 1, 0, 0, 0, 0, ...new Uint8Array(32), 1, 3, ...me.publicKey.toBytes(), ...shop.toBytes(), ...SystemProgram.programId.toBytes(), 2, 2, 12, 0, 0, 1, 2, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, ...new Uint8Array(64)];
  check("sol: a version 1 transaction", await attempt(() => guardSolana(addr, sopts()).signTransaction(Uint8Array.from(body))), false, /version 1 .* not supported/); }
{ const e = await attempt(() => s.signMessage("hi")); equal("a refusal carries its decision", [e.refusal, e.decision?.allow], [true, false]); }
equal("viem: no nonce manager is invented", "nonceManager" in guardAccount(account, opts()), "nonceManager" in account && !!account.nonceManager);
equal("sol: nothing else is exposed", Object.keys(s).sort(), ["address", "signAllTransactions", "signMessage", "signTransaction"]);
finish();
})();
