// Asserting regression suite for the audit fixes (exit 1 on any failure). Run: npx tsx audit-test.ts
import { inspect, newState, rollbackPay, ShieldConfig } from "./shield.js";
import { check, finish } from "./test-util.js";
import { inspectNear } from "./near-adapter.js";
import { inspectStarknet, normFelt } from "./starknet-adapter.js";
import { inspectAptos } from "./aptos-adapter.js";
import { priceGuard, coingecko, MINTS } from "./price-guard.js";

const t = (name: string, got: boolean, want: boolean, why = "") => check(name, { allow: got, reason: why }, want);
const strict = (): ShieldConfig => ({ allowlist: new Set(["0xvendor", "0xowner", "0xrouter"]), maxFractionBps: 5000 });
const perm = (): ShieldConfig => ({ ...strict(), strictAllowlist: false });
const ATK = "0xattacker";

// --- AUDIT-1 unknown kind / contract_call
let d = inspect({ kind: "erc721_transfer", to: ATK, asset: "NFT", amount: 0n, balance: 1n } as any, strict());
t("core: unknown kind refused", d.allow, false, d.reason);
d = inspect({ kind: "contract_call", to: ATK, asset: "ETH", amount: 0n, balance: 100n, provenance: "user" }, strict());
t("core: contract_call to non-allowlisted target refused (strict)", d.allow, false, d.reason);
d = inspect({ kind: "contract_call", to: "0xrouter", asset: "ETH", amount: 0n, balance: 100n, provenance: "user" }, strict());
t("core: contract_call to allowlisted target allowed (strict)", d.allow, true, d.reason);
d = inspect({ kind: "contract_call", to: "0xrouter", asset: "ETH", amount: 0n, balance: 100n, provenance: "untrusted_data" }, strict());
t("core: injected contract_call refused even to an allowlisted target", d.allow, false, d.reason);
d = inspect({ kind: "contract_call", to: "0xdapp", asset: "ETH", amount: 0n, balance: 100n, provenance: "user" }, perm());
t("core: contract_call refused with strict off too", d.allow, false, d.reason);
d = inspect({ kind: "contract_call", to: "0xdapp", asset: "ETH", amount: 80n, balance: 100n, provenance: "user" }, { ...perm(), allowUndecodedCalls: true }, newState(100n));
t("core: contract_call carrying 80% of balance hits the drain cap (strict off)", d.allow, false, d.reason);
d = inspect({ kind: "eth_transfer", to: 5 as any, asset: "ETH", amount: 1n, balance: 100n }, strict());
t("core: malformed action refused without throwing", d.allow, false, d.reason);

// --- AUDIT-2 config validation
d = inspect({ kind: "eth_transfer", to: ATK, asset: "ETH", amount: 100n, balance: 100n }, { allowlist: new Set(), strictAllowlist: false } as any);
t("core: missing maxFractionBps refuses instead of disabling the cap", d.allow, false, d.reason);
d = inspect({ kind: "swap", to: "p", asset: "ETH", amount: 0n, balance: 100n, slippageBps: 9000 }, { ...strict(), maxSlippageBps: NaN });
t("core: NaN maxSlippageBps refuses instead of disabling the rule", d.allow, false, d.reason);

// --- AUDIT-3 per-asset velocity
{
  const st = newState(10n ** 18n); let bal = 1_000_000_000n, out = 0n;
  for (let i = 0; i < 12; i++) {
    const amt = (bal * 49n) / 100n - BigInt(i);
    if (inspect({ kind: "erc20_transfer", to: ATK, asset: "USDC", amount: amt, balance: bal, provenance: "user" }, perm(), st).allow) { bal -= amt; out += amt; }
  }
  t("core: USDC drip capped under 50% in a session opened on ETH", out * 2n < 1_000_000_000n, true, `out=${out}`);
  // and ETH accounting in the same session is independent of the USDC ledger
  d = inspect({ kind: "eth_transfer", to: "0xnew", asset: "ETH", amount: 10n ** 17n, balance: 10n ** 18n, provenance: "user" }, perm(), st);
  t("core: 10% ETH payment to a new payee still allowed after the USDC cap fired", d.allow, true, d.reason);
}
{
  const st = newState(0n); let out = 0n;
  for (let i = 0; i < 4; i++) { const a = 24n - BigInt(i); if (inspect({ kind: "eth_transfer", to: ATK, asset: "ETH", amount: a, balance: 100n }, perm(), st).allow) out += a; }
  t("core: velocity fires when the session was opened with balance 0", out < 50n, true, `out=${out}`);
}
{
  const st = newState(100n), c = perm();
  const tx = { kind: "eth_transfer" as const, to: "0xnew", asset: "ETH", amount: 30n, balance: 100n };
  inspect(tx, c, st); rollbackPay(st, tx, c);
  d = inspect({ ...tx, amount: 31n }, c, st);
  t("core: rollbackPay returns the per-asset velocity budget", d.allow, true, d.reason);
}

// --- AUDIT-4 allowlist normalisation, AUDIT-5 revoke
const CS = "0xAbCd000000000000000000000000000000000001";
d = inspect({ kind: "eth_transfer", to: CS, asset: "ETH", amount: 1n, balance: 100n }, { allowlist: new Set([CS]), maxFractionBps: 5000 });
t("core: checksummed allowlist entry matches", d.allow, true, d.reason);
d = inspect({ kind: "approve", to: ATK, asset: "USDC", amount: 0n, balance: 1000n, revoke: true, provenance: "user" }, strict());
t("core: owner revoke of an approval to a non-allowlisted spender allowed", d.allow, true, d.reason);
d = inspect({ kind: "approve", to: ATK, asset: "USDC", amount: 0n, balance: 1000n, revoke: true, provenance: "untrusted_data" }, strict());
t("core: injected revoke still refused", d.allow, false, d.reason);
d = inspect({ kind: "approve", to: ATK, asset: "USDC", amount: 5n, balance: 1000n, revoke: true, provenance: "user" }, strict());
t("core: 'revoke' with a non-zero amount is not a revoke", d.allow, false, d.reason);

// --- NEAR
const ncfg = (): ShieldConfig => ({ allowlist: new Set(["alice.near", "app.near"]), maxFractionBps: 5000 });
const nctx = { provenance: "user", balances: { NEAR: "1000", "wrap.near": "1000" } };
const n = (c: any, cfg = ncfg()) => inspectNear(c, nctx, cfg, newState(1000n));
t("near: DeleteAccount to attacker refused", n({ method: "DeleteAccount", args: { beneficiary_id: "attacker.near" } }).allow, false);
t("near: DeployContract refused", n({ method: "DeployContract", args: {} }).allow, false);
t("near: agent-supplied swapTargets ignored", n({ method: "ft_transfer_call", receiverId: "wrap.near", args: { receiver_id: "attacker.near", amount: "1000" }, swapTargets: ["attacker.near"] }).allow, false);
t("near: owner-supplied swap target still maps to a swap", inspectNear({ method: "ft_transfer_call", receiverId: "wrap.near", args: { receiver_id: "dex.near", amount: "10" } }, { ...nctx, swapTargets: ["dex.near"], swapLossBps: () => 0 }, ncfg(), newState(1000n)).allow, true);
t("near: nft_transfer to attacker refused", n({ method: "nft_transfer", receiverId: "nft.near", args: { receiver_id: "attacker.near", token_id: "1" } }).allow, false);
t("near: nft_transfer to allowlisted payee allowed", n({ method: "nft_transfer", receiverId: "nft.near", args: { receiver_id: "alice.near", token_id: "1" } }).allow, true);
t("near: wrapped FunctionCall(ft_transfer) to attacker refused", n({ method: "FunctionCall", receiverId: "wrap.near", args: { method_name: "ft_transfer", args: { receiver_id: "attacker.near", amount: "1000" } } }).allow, false);
t("near: Stake to attacker key refused", n({ method: "Stake", args: { stake: "1000", public_key: "ed25519:x" } }).allow, false);
t("near: unknown call to non-allowlisted contract refused (strict)", n({ method: "do_thing", receiverId: "evil.near" }).allow, false);
t("near: unknown call to allowlisted contract allowed", n({ method: "do_thing", receiverId: "app.near" }).allow, true);
t("near: unknown call refused with strict off too", n({ method: "do_thing", receiverId: "any.near" }, { ...ncfg(), strictAllowlist: false }).allow, false);
t("near: undecodable amount refused, not thrown", n({ method: "ft_transfer", receiverId: "wrap.near", args: { receiver_id: "alice.near", amount: "1e3" } }).allow, false);

// --- Starknet
const USDC = "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8";
const ACC = "0x04a11ce0000000000000000000000000000000000000000000000000000000aa";
const scfg = (): ShieldConfig => ({ allowlist: new Set(["0xbeef", normFelt("0x00dead")]), maxFractionBps: 2500 });
const sn = (calls: any[], provenance = "user", cfg = scfg()) => inspectStarknet(calls, { account: ACC, balances: { [USDC.toUpperCase().replace("0X", "0x")]: "1000" }, erc20s: [USDC], provenance }, cfg, newState(1000n));
t("normFelt: padded, unpadded, decimal and bigint agree", normFelt("0x00A11CE") === normFelt("0xa11ce") && normFelt(659918n) === normFelt("0xa11ce") && normFelt("659918") === "0xa11ce", true);
t("starknet: upgrade via unpadded self address refused", sn([{ contractAddress: "0x4a11ce0000000000000000000000000000000000000000000000000000000aa", entrypoint: "upgrade", calldata: ["0xe"] }]).allow, false);
t("starknet: setPublicKey (camelCase) refused", sn([{ contractAddress: ACC, entrypoint: "setPublicKey", calldata: ["0x1"] }]).allow, false);
t("starknet: escape_owner refused", sn([{ contractAddress: ACC, entrypoint: "escape_owner", calldata: ["0x1"] }]).allow, false);
t("starknet: execute_from_outside_v2 refused", sn([{ contractAddress: ACC, entrypoint: "execute_from_outside_v2", calldata: [] }]).allow, false);
t("starknet: read-only self call ignored", sn([{ contractAddress: ACC, entrypoint: "get_public_key", calldata: [] }]).allow, true);
t("starknet: unknown router call refused (strict)", sn([{ contractAddress: "0xr0", entrypoint: "swap", calldata: [] }]).allow, false);
t("starknet: unknown call to an allowlisted payee refused (0.4.0: the owner lists contracts apart)", sn([{ contractAddress: "0x0BEEF", entrypoint: "deposit", calldata: [] }]).allow, false);
t("starknet: unknown call to a listed, allowlisted contract allowed", inspectStarknet([{ contractAddress: "0x0BEEF", entrypoint: "deposit", calldata: [] }], { account: ACC, balances: {}, contracts: ["0xbeef"], provenance: "user" }, scfg(), newState(1000n)).allow, true);
t("starknet: transfer to padded form of an allowlisted payee allowed", sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0x0000dead", 10, 0] }]).allow, true);
t("starknet: approve(attacker, 0) = revoke allowed", sn([{ contractAddress: USDC, entrypoint: "approve", calldata: ["0xa77", 0, 0] }]).allow, true);
t("starknet: approve(attacker, 0) on a listed balance not named as an ERC-20 is not a revoke", inspectStarknet([{ contractAddress: "0x5555", entrypoint: "approve", calldata: ["0xbad", 0, 0] }],
  { account: ACC, provenance: "user", balances: { "0x5555": "3" } }, scfg(), newState(0n)).allow, false);
t("allowlist: zero-padded hex entry matches", inspectStarknet([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0x0123", 10, 0] }],
  { account: ACC, provenance: "user", balances: { [USDC]: "1000" } }, { allowlist: new Set(["0x00000123"]), maxFractionBps: 5000 }, newState(0n)).allow, true);
t("allowlist: hex entry in another letter case matches", inspect({ kind: "eth_transfer", to: "0xabcdef", asset: "ETH", amount: 1n, balance: 100n }, { allowlist: new Set(["0xABCDEF"]), maxFractionBps: 5000 }).allow, true);
t("starknet: self-call with an allowlisted first felt refused", sn([{ contractAddress: ACC, entrypoint: "replace_signer", calldata: ["0xdead", "0xbad"] }]).allow, false);
t("starknet: approve above the balance refused", sn([{ contractAddress: USDC, entrypoint: "approve", calldata: ["0xdead", 1001, 0] }]).allow, false);
t("starknet: approve within the balance allowed", sn([{ contractAddress: USDC, entrypoint: "approve", calldata: ["0xdead", 1000, 0] }]).allow, true);
t("starknet: decrease_allowance on a named ERC-20 allowed", sn([{ contractAddress: USDC, entrypoint: "decrease_allowance", calldata: ["0xa77", 5, 0] }]).allow, true);
t("starknet: decrease_allowance on an unknown contract refused", sn([{ contractAddress: "0x5555", entrypoint: "decrease_allowance", calldata: ["0xa77", 5, 0] }]).allow, false);
t("starknet: approve(attacker, 5) refused", sn([{ contractAddress: USDC, entrypoint: "approve", calldata: ["0xa77", 5, 0] }]).allow, false);

// --- Aptos
const acfg = (): ShieldConfig => ({ allowlist: new Set(["0xshop", "0xdex::router"]), maxFractionBps: 2500, dedupWindow: 64 });
const ap = (fn: string, args: any[], provenance = "user", typeArguments?: string[]) => ({ p: { function: fn, functionArguments: args, typeArguments }, provenance });
const a = (x: ReturnType<typeof ap>, st = newState(1000n)) => inspectAptos(x.p, { provenance: x.provenance, balances: { APT: "1000", "0xm": "1000", "0x1::aptos_coin::AptosCoin": "1000" } }, acfg(), st);
t("aptos: batch_transfer to attacker refused", a(ap("0x1::aptos_account::batch_transfer", [["0xattacker"], ["10"]])).allow, false);
t("aptos: batch_transfer to allowlisted payee allowed", a(ap("0x1::aptos_account::batch_transfer", [["0xshop"], ["10"]])).allow, true);
{
  const st = newState(1000n);
  d = a(ap("0x1::aptos_account::batch_transfer", [["0xshop", "0xattacker"], ["10", "10"]]), st);
  t("aptos: mixed batch refused atomically", d.allow, false, d.reason);
  t("aptos: honest leg not recorded after a refused batch", a(ap("0x1::aptos_account::transfer", ["0xshop", "10"]), st).allow, true);
}
t("aptos: batch_transfer_coins to attacker refused", a(ap("0x1::aptos_account::batch_transfer_coins", [["0xattacker"], ["10"]], "user", ["0x1::aptos_coin::AptosCoin"])).allow, false);
t("aptos: batch_transfer_fungible_assets to attacker refused", a(ap("0x1::aptos_account::batch_transfer_fungible_assets", ["0xm", ["0xattacker"], ["10"]])).allow, false);
t("aptos: rotate_authentication_key_from_public_key refused", a(ap("0x1::account::rotate_authentication_key_from_public_key", [0, "0xpk"])).allow, false);
t("aptos: any other 0x1::account entry refused", a(ap("0x1::account::some_future_rotation", ["0xpk"])).allow, false);
t("aptos: revoke_signer_capability allowed", a(ap("0x1::account::revoke_signer_capability", ["0xwho"])).allow, true);
t("aptos: unknown module call refused (strict)", a(ap("0xevil::m::f", [])).allow, false);
t("aptos: unknown call to an allowlisted module allowed", a(ap("0xdex::router::swap", ["1"])).allow, true);
t("aptos: injected call to an allowlisted module refused", a(ap("0xdex::router::swap", ["1"], "untrusted_data")).allow, false);
t("aptos: mismatched batch refused, not thrown", a(ap("0x1::aptos_account::batch_transfer", [["0xshop"], []])).allow, false);

t("starknet: approve(attacker, 0) on an unknown contract is not a revoke (NFT token 0)", inspectStarknet([{ contractAddress: "0x99", entrypoint: "approve", calldata: ["0xbad", "0", "0"] }],
  { account: "0xacc", balances: {}, provenance: "user" }, { allowlist: new Set<string>(), maxFractionBps: 5000 }).allow, false);

// --- allowlist edited mid-session: swapping one entry for another must take effect at once
{
  const live = new Set(["0xOLD"]);
  const liveCfg: any = { allowlist: live, maxFractionBps: 5000 };
  const pay: any = { kind: "erc20_transfer", to: "0xold", asset: "USDC", amount: 1n, balance: 100n, provenance: "user" };
  t("allowlist: checksummed entry matches", inspect(pay, liveCfg).allow, true);
  live.delete("0xOLD"); live.add("0xNEW");
  t("allowlist: a removed payee is refused immediately", inspect(pay, liveCfg).allow, false);
}

(async () => {
// --- Price Guard: absent authority fields are missing data, not "renounced"
const MEME = "MemeMint1111111111111111111111111111111pump";
const mk = (info: any) => coingecko({ fetchImpl: (async (url: string) => ({ ok: true, status: 200, json: async () => String(url).includes("/token_price/")
  ? { data: { attributes: { token_prices: { [MINTS.SOL]: "140", [MEME]: "0.2" }, total_reserve_in_usd: { [MEME]: "300000" } } } }
  : { data: { attributes: info } } })) as any });
let g = await priceGuard({ inputMint: MINTS.SOL, outputMint: MEME, inAmount: 1, outAmount: 699 }, {}, mk({ symbol: "MEME" }));
t("price-guard: token info without authority fields refused (fail-closed)", g.allow, false, g.reason);
g = await priceGuard({ inputMint: MINTS.SOL, outputMint: MEME, inAmount: 1, outAmount: 699 }, {}, mk({ symbol: "MEME", mint_authority: "no", freeze_authority: "no" }));
t("price-guard: explicitly renounced authorities still allowed", g.allow, true, g.reason);
g = await priceGuard({ inputMint: MINTS.SOL, outputMint: MEME, inAmount: 1, outAmount: 699 }, { failOpen: true }, mk({ symbol: "MEME" }));
t("price-guard: failOpen opt-in keeps the old behaviour", g.allow, true, g.reason);

finish();
})();
