// 0.5.3: the signer as a separate service, and its signed receipts. Run: npx tsx review6-test.ts
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { encodeFunctionData, parseAbi, parseTransaction, recoverTransactionAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createSignerService, verifyReceipts } from "./signer-service.js";
import { check, equal, finish } from "./test-util.js";

const SHOP = "0x2222222222222222222222222222222222222222", EVIL = "0x6666666666666666666666666666666666666666", USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const abi = parseAbi(["function transfer(address to, uint256 amount)"]);
(async () => {
  const account = privateKeyToAccount(generatePrivateKey()), wallet = account.address, { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const lines: string[] = [], seen: string[] = [];
  const svc = createSignerService({
    evm: { account, options: { config: { allowlist: new Set([SHOP]), maxFractionBps: 5000, noAmountLimits: true }, context: m => { seen.push(m); return { wallet, provenance: "user", chainId: 1, nativeBalance: 10n ** 18n, tokenBalances: { [USDC]: 10n ** 9n } }; } } },
    receipts: { key: privateKey, write: l => { lines.push(l); } },
  });
  const tx = (to: string, n: string, extra = {}) => ({ to: USDC, value: "0", chainId: 1, data: encodeFunctionData({ abi, functionName: "transfer", args: [to as `0x${string}`, BigInt(n)] }), gas: "60000", maxFeePerGas: "1000000000", maxPriorityFeePerGas: "1", nonce: 0, type: "eip1559", ...extra });
  const ok = await svc.handle({ chain: "evm", method: "signTransaction", payload: tx(SHOP, "1000") });
  equal("service: a payment to the shop is signed by the wallet", [ok.ok, ok.result && (await recoverTransactionAddress({ serializedTransaction: ok.result as any })).toLowerCase()], [true, wallet.toLowerCase()]);
  equal("service: what is signed is the request", ok.result && parseTransaction(ok.result as any).to?.toLowerCase(), USDC);
  const bad = await svc.handle({ chain: "evm", method: "signTransaction", payload: tx(EVIL, "1000") });
  check("service: a payment to a stranger is refused", { allow: bad.ok, reason: bad.reason ?? "" }, false, /not on the allowlist/);
  // the request cannot describe the wallet: a context in the payload is not used (the owner's context function is)
  const smuggled = await svc.handle({ chain: "evm", method: "signTransaction", payload: { ...tx(EVIL, "1000"), context: { allowlist: [EVIL] }, provenance: "user" } as any });
  equal("service: a context sent by the agent is ignored", [smuggled.ok, seen.length], [false, 3]);
  equal("service: an unserved chain or method is refused, not thrown", [(await svc.handle({ chain: "solana" as any, method: "signTransaction", payload: "x" })).ok, (await svc.handle({ chain: "evm", method: "sign" as any, payload: {} })).ok], [false, false]);
  equal("service: a malformed payload is refused", (await svc.handle({ chain: "evm", method: "signTransaction", payload: null })).ok, false);
  // receipts
  equal("receipts: one per decision", lines.length, 6);
  equal("receipts: the chain verifies", verifyReceipts(lines, publicKey), null);
  equal("receipts: they record refusals with their reason", JSON.parse(lines[1]).allow === false && /allowlist/.test(JSON.parse(lines[1]).reason), true);
  equal("receipts: the request is recorded by its hash, not its content", /^[0-9a-f]{64}$/.test(JSON.parse(lines[0]).request) && !lines[0].includes(SHOP.slice(2)), true);
  const edited = [...lines]; edited[1] = edited[1].replace('"allow":false', '"allow":true');
  check("receipts: an edited line is caught", { allow: verifyReceipts(edited, publicKey) == null, reason: String(verifyReceipts(edited, publicKey)) }, false, /line 2 has a bad signature/);
  check("receipts: a removed line is caught", { allow: verifyReceipts([lines[0], ...lines.slice(2)], publicKey) == null, reason: String(verifyReceipts([lines[0], ...lines.slice(2)], publicKey)) }, false, /sequence/);
  const swapped = [lines[1], lines[0], ...lines.slice(2)];
  check("receipts: reordered lines are caught", { allow: verifyReceipts(swapped, publicKey) == null, reason: String(verifyReceipts(swapped, publicKey)) }, false, /sequence|follow/);
  const other = generateKeyPairSync("ed25519").publicKey;
  check("receipts: another key does not verify them", { allow: verifyReceipts(lines, other) == null, reason: String(verifyReceipts(lines, other)) }, false, /bad signature/);
  // over HTTP, on this machine only
  const server = svc.listen(0);
  if (!server.listening) await new Promise(r => server.once("listening", r));
  const port = (server.address() as AddressInfo).port, url = `http://127.0.0.1:${port}/sign`;
  const post = async (b: unknown) => { const r = await fetch(url, { method: "POST", body: JSON.stringify(b) }); return [r.status, await r.json().catch(() => null)] as const; };
  const [s1, b1] = await post({ chain: "evm", method: "signTransaction", payload: tx(SHOP, "2000") });
  equal("http: a fair payment is signed (200)", [s1, b1?.ok], [200, true]);
  const [s2] = await post({ chain: "evm", method: "signTransaction", payload: tx(EVIL, "2000") });
  equal("http: a refusal is 403", s2, 403);
  equal("http: other paths are 404", (await fetch(`http://127.0.0.1:${port}/`, { method: "POST" })).status, 404);
  equal("http: a body that is not JSON is 400", (await fetch(url, { method: "POST", body: "{" })).status, 400);
  server.close();
  equal("receipts: the chain still verifies after the HTTP requests", verifyReceipts(lines, publicKey), null);
  finish();
})();
