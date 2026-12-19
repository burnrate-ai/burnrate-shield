// Starknet adapter 0.4.1: lending (Vesu V2 pools and vTokens), STRK delegation pools and JediSwap v2 path swaps, honest and
// hostile. Offline. Layouts are those of the deployed classes (see starknet-lending.ts and starknet-swaps.ts).
import { newState, type ShieldConfig, type ShieldState } from "./shield.js";
import { check, equal, finish } from "./test-util.js";
import { ETH, inspectStarknetInvoke, STARKNET_ROUTERS, STRK, type StarknetTxContext } from "./starknet-adapter.js";
import { hex, selector, type StarknetInvoke } from "./starknet-hash.js";
import { readLendingCall } from "./starknet-lending.js";

const ACC = "0x3a11ce" + "0".repeat(56) + "1";
const USDC = "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const SHOP = "0x5409", THIEF = "0x7e1f", GAME = "0x6a3e";
const VESU = "0x451fe483d5921a2919ddd81d0de6696669bccdacd859f72a4fba7656b97c3b5", VUSDC = "0x387e8ddbb1ab36ca08874d9abc702ef4872ad600dcf76b7f240b71d7bc4e65";
const POOL = "0x2cb02c72e8a0975e69e88298443e984d965a49eab38f5bdde1f5072daa09cfe", POOL2 = "0x2cb02c72e8a0975e69e88298443e984d965a49eab38f5bdde1f5072daa09cff";
const JEDI2 = Object.keys(STARKNET_ROUTERS).find(k => STARKNET_ROUTERS[k] === "jediswap_v2")!;
const E18 = 10n ** 18n;
const ctx = (o: Partial<StarknetTxContext> = {}): StarknetTxContext => ({
  account: ACC, chainId: "SN_MAIN", provenance: "user", balances: { [STRK]: (1000n * E18).toString(), [ETH]: (10n * E18).toString(), [USDC]: "5000000000", [VUSDC]: "4000000000" },
  erc20s: [STRK, ETH, USDC, VUSDC], routers: [JEDI2], swapTokens: [STRK, ETH, USDC], quoteOut: (_i, _o, a) => a,
  vesuPools: [VESU], vTokens: { [VUSDC]: USDC }, stakingPools: { [POOL]: STRK, [POOL2]: STRK }, contracts: [GAME], ...o,
});
const cfg = (o: Partial<ShieldConfig> = {}): ShieldConfig => ({ allowlist: new Set([SHOP, GAME]), spenders: new Set([VESU, VUSDC, POOL, JEDI2]), maxFractionBps: 5000, noAmountLimits: true, ...o });
type C = [to: string, ep: string, data: (bigint | number | string)[]];
const exec = (calls: C[]) => [calls.length, ...calls.flatMap(([to, ep, d]) => [to, ep.startsWith("0x") ? ep : selector(ep), d.length, ...d])].map(x => hex(BigInt(x)));
const RB = { l1_gas: { max_amount: "0x100", max_price_per_unit: "0x5000" }, l2_gas: { max_amount: "0x200000", max_price_per_unit: "0x3b9aca00" }, l1_data_gas: { max_amount: "0x200", max_price_per_unit: "0x1000" } };
const v3 = (calldata: string[]): StarknetInvoke => ({ type: "INVOKE", version: "0x3", sender_address: ACC, calldata, nonce: "0x7", resource_bounds: RB, tip: "0x0", paymaster_data: [], account_deployment_data: [] });
const go = (calls: C[], c: Partial<StarknetTxContext> = {}, k: Partial<ShieldConfig> = {}, s: ShieldState = newState(0n)) => inspectStarknetInvoke(v3(exec(calls)), ctx(c), cfg(k), s);
// Vesu V2 modify_position(collateral_asset, debt_asset, user, collateral: Amount, debt: Amount), Amount = (denomination, abs: u256, is_negative)
const amt = (x: bigint, neg = false, assets = 1) => [assets, x, 0, neg ? 1 : 0];
const modify = (coll: (number | bigint)[], debt: (number | bigint)[], user = ACC, collAsset = STRK, debtAsset = USDC): C => [VESU, "modify_position", [collAsset, debtAsset, user, ...coll, ...debt]];
const ZERO = amt(0n);

// ---------- Vesu V2 pool
{
  const dep = 100n * E18;
  const d = go([[STRK, "approve", [VESU, dep, 0]], modify(amt(dep), ZERO)]);
  check("vesu: approve + deposit collateral into the wallet's own position", d, true);
  equal("vesu: the deposit is read as a swap into the position, with no loss", d.actions.map(a => [a.kind, a.to, a.amount, a.slippageBps]), [["approve", VESU, dep, undefined], ["swap", VESU, dep, 0]]);
  equal("vesu: the allowance for a listed pool is spent only by the wallet's own calls", d.actions[0].router, true);
  check("vesu: the pool allowance does not count against limits", go([[STRK, "approve", [VESU, dep, 0]], modify(amt(dep), ZERO)], {}, { noAmountLimits: undefined, limits: { [STRK]: { perTx: 1n, perSession: 1n } } }), true);
  check("vesu: with limitSwaps the deposit counts against limits", go([[STRK, "approve", [VESU, dep, 0]], modify(amt(dep), ZERO)], {}, { noAmountLimits: undefined, limitSwaps: true, limits: { [STRK]: { perTx: 1n, perSession: 1n } } }), false, /exceeds the limit of 1 per transaction/);
  check("vesu: with limitSwaps the deposit itself counts against limits", go([modify(amt(dep), ZERO)], {}, { noAmountLimits: undefined, limitSwaps: true, limits: { [STRK]: { perTx: 1n, perSession: 1n } } }), false, /swap blocked: .*exceeds the limit/);
  check("vesu: a deposit of half the balance is refused (per-swap cap)", go([modify(amt(500n * E18), ZERO)]), false, /per-swap cap/);
  check("vesu: just under half is allowed", go([modify(amt(500n * E18 - 1n), ZERO)]), true);
  check("vesu: a deposit given in shares (Native) is refused", go([modify(amt(dep, false, 0), ZERO)]), false, /in shares/);
  check("vesu: a deposit into another user's position is refused", go([modify(amt(dep), ZERO, THIEF)]), false, /another user/);
  check("vesu: withdrawing collateral (paid to the caller) moves nothing out", go([modify(amt(dep, true), ZERO)]), true);
  check("vesu: borrowing is off by default", go([modify(ZERO, amt(1000000n))]), false, /allowBorrow/);
  check("vesu: borrowing to the wallet with allowBorrow", go([modify(ZERO, amt(1000000n))], { allowBorrow: true }), true);
  check("vesu: repaying in assets", go([[USDC, "approve", [VESU, 1000000, 0]], modify(ZERO, amt(1000000n, true))]), true);
  check("vesu: repaying in shares is refused", go([modify(ZERO, amt(1000000n, true, 0))]), false, /repayment given in shares/);
  check("vesu: a zero amount is no movement", go([modify(amt(0n, true), amt(0n, false, 0))]), true);
  check("vesu: zero amounts given in shares are no movement either", go([modify(amt(0n, false, 0), amt(0n, true, 0))]), true);
  check("vesu: a deposit of a token whose balance is unknown is refused", go([modify(amt(1n), ZERO, ACC, "0x1234")]), false, /balance of token 0x1234 is unknown/);
  check("vesu: delegating the position (others may withdraw and borrow) is a handover", go([[VESU, "modify_delegation", [THIEF, 1]]]), false, /set_authority hands/);
  check("vesu: delegation to an authority", go([[VESU, "modify_delegation", [SHOP, 1]]], {}, { authorities: new Set([SHOP]) }), true);
  check("vesu: revoking a delegation", go([[VESU, "modify_delegation", [THIEF, 0]]]), true);
  check("vesu: a donation to the reserve is a payment to the pool", go([[VESU, "donate_to_reserve", [STRK, 1, 0]]]), false, /is not on the allowlist \(strict mode\)/);
  check("vesu: donation allowed when the pool is a listed payee", go([[VESU, "donate_to_reserve", [STRK, 1, 0]]], {}, { allowlist: new Set([VESU]) }), true);
  check("vesu: flash_loan is not read", go([[VESU, "flash_loan", [ACC, STRK, 1, 0, 0, 0]]]), false, /not one this decoder understands/);
  check("vesu: liquidate_position is not read", go([[VESU, "liquidate_position", [STRK, USDC, THIEF, 0, 0, 0, 0]]]), false, /not one this decoder understands/);
  check("vesu: an extra felt is refused", go([[VESU, "modify_position", [STRK, USDC, ACC, ...amt(1n), ...ZERO, 0]]]), false, /longer than the arguments/);
  check("vesu: a missing felt is refused", go([[VESU, "modify_position", [STRK, USDC, ACC, ...amt(1n), 1, 0, 0]]]), false, /shorter than the arguments/);
  check("vesu: a denomination other than Native or Assets is refused", go([modify([2, 1, 0, 0], ZERO)]), false, /denomination/);
  check("vesu: a sign that is not a bool is refused", go([modify([1, 1, 0, 2], ZERO)]), false, /bool/);
  check("vesu: a u256 half out of range is refused", go([modify([1, 1n << 128n, 0, 0], ZERO)]), false, /u128/);
  check("vesu: the call given by its selector is read the same", go([[VESU, selector("modify_position"), [STRK, USDC, ACC, ...amt(500n * E18), ...ZERO]]]), false, /per-swap cap/);
  check("vesu: an unlisted pool is an undecoded call", go([modify(amt(1n), ZERO)], { vesuPools: [] }), false, /undecoded-call/);
  check("vesu: injected deposit refused", go([modify(amt(1n), ZERO)], { provenance: "untrusted_data" }), false, /did not originate from the owner/);
}
// ---------- Vesu vToken (ERC-4626)
{
  check("vtoken: deposit for the wallet", go([[USDC, "approve", [VUSDC, 1000000, 0]], [VUSDC, "deposit", [1000000, 0, ACC]]]), true);
  check("vtoken: deposit for someone else is a payment to them", go([[VUSDC, "deposit", [1000000, 0, THIEF]]]), false, /is not on the allowlist \(strict mode\)/);
  check("vtoken: deposit for a listed payee", go([[VUSDC, "deposit", [1000000, 0, SHOP]]]), true);
  check("vtoken: withdraw to the wallet", go([[VUSDC, "withdraw", [1000000, 0, ACC, ACC]]]), true);
  check("vtoken: withdraw to a stranger is a payment", go([[VUSDC, "withdraw", [1000000, 0, THIEF, ACC]]]), false, /is not on the allowlist \(strict mode\)/);
  check("vtoken: withdraw to a stranger in a general wallet is held to the drain cap", go([[VUSDC, "withdraw", [3000000000, 0, THIEF, ACC]]], {}, { strictAllowlist: false }), false, /blocked/);
  const r = go([[VUSDC, "redeem", [7, 0, SHOP, ACC]]]);
  check("vtoken: redeem to a listed payee", r, true);
  equal("vtoken: redeem to someone else pays out the shares", r.actions.map(a => [a.kind, a.to, a.asset, a.amount]), [["erc20_transfer", SHOP, VUSDC, 7n]]);
  check("vtoken: withdrawing shares the wallet does not own is refused", go([[VUSDC, "withdraw", [1, 0, ACC, THIEF]]]), false, /does not own/);
  check("vtoken: redeem of another owner's shares is refused", go([[VUSDC, "redeem", [1, 0, ACC, THIEF]]]), false, /does not own/);
  check("vtoken: mint by shares is refused", go([[VUSDC, "mint", [1, 0, ACC]]]), false, /not one this decoder understands/);
  check("vtoken: a vToken transfer is read as an ERC-20 transfer", go([[VUSDC, "transfer", [THIEF, 1, 0]]]), false, /is not on the allowlist \(strict mode\)/);
  check("vtoken: a vToken transfer to a payee", go([[VUSDC, "transfer", [SHOP, 1, 0]]]), true);
  check("vtoken: deposit of half the balance refused", go([[VUSDC, "deposit", [2500000000, 0, ACC]]]), false, /per-swap cap/);
}
// ---------- STRK delegation pool
{
  const a = 10n * E18;
  const d = go([[STRK, "approve", [POOL, a, 0]], [POOL, "enter_delegation_pool", [ACC, a]]]);
  check("staking: approve + enter a delegation pool, rewards to the wallet", d, true);
  equal("staking: staking is read as a swap into the pool with no loss", d.actions[1], { kind: "swap", to: POOL, amount: a, slippageBps: 0, asset: STRK, balance: 1000n * E18, provenance: "user" });
  check("staking: rewards to a stranger are refused", go([[POOL, "enter_delegation_pool", [THIEF, a]]]), false, /unrecognised call to non-allowlisted target 0x7e1f/);
  check("staking: rewards to a listed payee", go([[POOL, "enter_delegation_pool", [SHOP, a]]]), true);
  check("staking: staking half the balance is refused", go([[POOL, "enter_delegation_pool", [ACC, 500n * E18]]]), false, /per-swap cap/);
  check("staking: amount above u128 refused", go([[POOL, "enter_delegation_pool", [ACC, 1n << 128n]]]), false, /u128/);
  check("staking: adding to the wallet's own stake", go([[POOL, "add_to_delegation_pool", [ACC, a]]]), true);
  check("staking: adding to someone else's stake is a payment", go([[POOL, "add_to_delegation_pool", [THIEF, a]]]), false, /is not on the allowlist \(strict mode\)/);
  check("staking: exit intent", go([[POOL, "exit_delegation_pool_intent", [a]]]), true);
  check("staking: exit action (paid to the member)", go([[POOL, "exit_delegation_pool_action", [ACC]]]), true);
  check("staking: claim rewards (paid to the reward address)", go([[POOL, "claim_rewards", [ACC]]]), true);
  check("staking: switching to a listed pool", go([[POOL, "switch_delegation_pool", ["0x5", POOL2, a]]]), true);
  check("staking: switching to an unlisted pool is refused", go([[POOL, "switch_delegation_pool", ["0x5", THIEF, a]]]), false, /did not list/);
  check("staking: reward address changed to the wallet", go([[POOL, "change_reward_address", [ACC]]]), true);
  check("staking: reward address changed to a stranger is refused", go([[POOL, "change_reward_address", [THIEF]]]), false, /non-allowlisted target 0x7e1f/);
  check("staking: rewards to a stranger refused in a general wallet too", go([[POOL, "change_reward_address", [THIEF]]], {}, { strictAllowlist: false }), false, /non-allowlisted target/);
  check("staking: an unknown pool function is refused", go([[POOL, "set_staker_removed", []]]), false, /not one this decoder understands/);
  check("staking: claim with an extra felt is refused", go([[POOL, "claim_rewards", [ACC, 0]]]), false, /longer than the arguments/);
  check("staking: exit intent with an extra felt is refused", go([[POOL, "exit_delegation_pool_intent", [1, 0]]]), false, /longer than the arguments/);
  check("staking: switch with a missing felt is refused", go([[POOL, "switch_delegation_pool", ["0x5", POOL2]]]), false, /shorter than the arguments/);
  check("staking: a pool token without a balance is refused", go([[POOL, "enter_delegation_pool", [ACC, 1]]], { stakingPools: { [POOL]: "0x99" } }), false, /balance of token 0x99 is unknown/);
}
// readLendingCall directly
{
  const site = { kind: "staking_pool" as const, contract: POOL, account: ACC, asset: STRK, allowBorrow: false, stakingPools: new Set([POOL]) };
  equal("readLendingCall: enter with rewards elsewhere", readLendingCall(site, "enter_delegation_pool", [SHOP, 5]), [{ op: "deposit", asset: STRK, amount: 5n }, { op: "payee", to: SHOP }]);
  equal("readLendingCall: Vesu withdraw and repay together", readLendingCall({ ...site, kind: "vesu_pool" }, "modify_position", [STRK, USDC, ACC, ...amt(3n, true), ...amt(4n, true)]), [{ op: "deposit", asset: USDC, amount: 4n }]);
  equal("readLendingCall: Vesu deposit and borrow together (allowBorrow)", readLendingCall({ ...site, kind: "vesu_pool", allowBorrow: true }, "modify_position", [STRK, USDC, ACC, ...amt(3n), ...amt(4n)]), [{ op: "deposit", asset: STRK, amount: 3n }]);
}
// ---------- JediSwap v2 path swaps (exact_input: [token_in, token_out, fee] per pool)
{
  const path = [USDC, ETH, 500, ETH, STRK, 3000];
  const d = go([[USDC, "approve", [JEDI2, 1000000, 0]], [JEDI2, "exact_input", [6, ...path, ACC, 1, 1000000, 0, 995000, 0]]]);
  check("jediswap v2: two-pool exact_input to the wallet", d, true);
  equal("jediswap v2: the path's first and last tokens", d.actions[1], { kind: "swap", to: JEDI2, amount: 1000000n, slippageBps: 50, asset: USDC, balance: 5000000000n, provenance: "user" });
  check("jediswap v2: proceeds to a stranger are a payment", go([[JEDI2, "exact_input", [6, ...path, THIEF, 1, 1000000, 0, 995000, 0]]]), false, /is not on the allowlist \(strict mode\)/);
  check("jediswap v2: a zero recipient (the router keeps the output) is a payment", go([[JEDI2, "exact_input", [6, ...path, 0, 1, 1000000, 0, 995000, 0]]]), false, /0x0/);
  check("jediswap v2: a path whose pools do not join is refused", go([[JEDI2, "exact_input", [6, USDC, ETH, 500, USDC, STRK, 3000, ACC, 1, 1000000, 0, 995000, 0]]]), false, /does not start with the token/);
  check("jediswap v2: a path that is not whole pools is refused", go([[JEDI2, "exact_input", [5, USDC, ETH, 500, ETH, STRK, ACC, 1, 1000000, 0, 995000, 0]]]), false, /not a list of pools/);
  check("jediswap v2: an empty path is refused", go([[JEDI2, "exact_input", [0, ACC, 1, 1000000, 0, 995000, 0]]]), false, /not a list of pools/);
  check("jediswap v2: an output the owner did not approve is refused", go([[JEDI2, "exact_input", [3, USDC, "0x99", 500, ACC, 1, 1000000, 0, 995000, 0]]]), false, /swapTokens/);
  check("jediswap v2: no minimum is refused by the slippage rule", go([[JEDI2, "exact_input", [6, ...path, ACC, 1, 1000000, 0, 0, 0]]]), false, /slippage/);
  check("jediswap v2: a longer path than read is refused", go([[JEDI2, "exact_input", [33, ...Array(33).fill(USDC), ACC, 1, 1, 0, 1, 0]]]), false, /longer than this decoder reads/);
  check("jediswap v2: an extra felt is refused", go([[JEDI2, "exact_input", [6, ...path, ACC, 1, 1000000, 0, 995000, 0, 0]]]), false, /longer than the arguments/);
  // exact_output lists the pools from the output back to the input: [token_out, token_mid, fee, token_mid, token_in, fee]
  const o = go([[STRK, "approve", [JEDI2, 10n * E18, 0]], [JEDI2, "exact_output", [6, USDC, ETH, 500, ETH, STRK, 3000, ACC, 1, 1000000, 0, 10n * E18, 0]]], { quoteOut: (_i, _o, a) => a === 10n * E18 ? 1000000n : a });
  check("jediswap v2: exact_output STRK -> USDC", o, true);
  equal("jediswap v2: exact_output spends at most the maximum of the input", [o.actions[1].asset, o.actions[1].amount], [STRK, 10n * E18]);
  check("jediswap v2: exact_output of a token the owner did not approve", go([[JEDI2, "exact_output", [3, "0x99", STRK, 500, ACC, 1, 1, 0, E18, 0]]]), false, /swapTokens/);
}
finish();
