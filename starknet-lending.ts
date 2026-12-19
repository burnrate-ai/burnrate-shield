// Reads the calls of lending and staking contracts whose deployed classes were checked on mainnet (starknet_getClassAt,
// 2026-12-19; argument layouts below are from those ABIs and from real transactions, not from memory):
//   Vesu V2 pool        modify_position, modify_delegation, donate_to_reserve   (one contract per pool; tokens move to and
//                       from the CALLER only, never from `user`; a deposit or repay pulls the asset with an allowance)
//   Vesu vToken         deposit, withdraw, redeem                               (ERC-4626; mint by shares is refused)
//   STRK delegation     enter_delegation_pool, add_to_delegation_pool, exit_delegation_pool_intent,
//   pool                exit_delegation_pool_action, claim_rewards, switch_delegation_pool, change_reward_address
// Anything else sent to one of these contracts is refused. Not read (refused as unknown calls): Vesu V1 (its singleton saw 7
// transactions in 400,000 blocks), Nostra (paused since its September 2026 exploit), zkLend (wound down in 2025).
import { felt, StarknetRefuse } from "./starknet-hash.js";
import { Felts } from "./starknet-swaps.js";

export type LendingKind = "vesu_pool" | "vtoken" | "staking_pool";
// What a call does to the wallet:
//   deposit   the asset goes into the wallet's own position (read as a swap into the position, with no loss)
//   pay       the asset goes to someone else
//   delegate  someone else may withdraw or borrow from the wallet's position (a handover)
//   payee     future proceeds (staking rewards) go to `to`, which must be a payee the owner listed
//   none      nothing leaves the wallet
export type LendingOp =
  | { op: "deposit"; asset: string; amount: bigint }
  | { op: "pay"; asset: string; amount: bigint; to: string }
  | { op: "delegate"; to: string }
  | { op: "payee"; to: string }
  | { op: "none" };

export interface LendingSite { kind: LendingKind; contract: string; account: string; asset?: string; allowBorrow: boolean; stakingPools: Set<string> }

const hexOf = (x: bigint) => "0x" + x.toString(16);
// Vesu Amount { denomination: Native (0) | Assets (1), value: i257 { abs: u256, is_negative: bool } }
function amount(r: Felts): { assets: boolean; abs: bigint; negative: boolean } {
  const d = r.felt();
  if (d > 1n) throw new StarknetRefuse("Vesu amount denomination is neither Native nor Assets");
  const abs = r.u256(), negative = r.bool();
  return { assets: d === 1n, abs, negative };
}

export function readLendingCall(site: LendingSite, entrypoint: string, calldata: unknown[]): LendingOp[] {
  const r = new Felts(calldata.map((x, i) => felt(x, `${entrypoint} calldata[${i}]`)), `${site.kind} ${entrypoint}`);
  const done = (ops: LendingOp[]) => { r.done(); return ops; };
  const own = (a: string) => BigInt(a) === BigInt(site.account);
  switch (`${site.kind}:${entrypoint}`) {
    case "vesu_pool:modify_position": {
      const collateralAsset = r.address(), debtAsset = r.address(), user = r.address(), c = amount(r), d = amount(r);
      if (!own(user)) throw new StarknetRefuse("Vesu position of another user");
      const ops: LendingOp[] = [];
      // collateral: + is a deposit pulled from the wallet, - a withdrawal paid to the wallet (the caller)
      if (c.abs > 0n && !c.negative) {
        if (!c.assets) throw new StarknetRefuse("Vesu deposit given in shares: the assets it takes are not in the call");
        ops.push({ op: "deposit", asset: collateralAsset, amount: c.abs });
      }
      // debt: + borrows (paid to the wallet; it can get the collateral liquidated), - repays from the wallet
      if (d.abs > 0n && !d.negative && !site.allowBorrow) throw new StarknetRefuse("borrowing is not enabled (allowBorrow): a loan can get the collateral liquidated");
      if (d.abs > 0n && d.negative) {
        if (!d.assets) throw new StarknetRefuse("Vesu repayment given in shares: the assets it takes are not in the call");
        ops.push({ op: "deposit", asset: debtAsset, amount: d.abs });
      }
      return done(ops.length ? ops : [{ op: "none" }]);
    }
    case "vesu_pool:modify_delegation": {
      const delegatee = r.address(), on = r.bool();
      return done([on ? { op: "delegate", to: delegatee } : { op: "none" }]);
    }
    case "vesu_pool:donate_to_reserve": { const asset = r.address(), a = r.u256(); return done([{ op: "pay", asset, amount: a, to: site.contract }]); }
    case "vtoken:deposit": {
      const assets = r.u256(), receiver = r.address();
      return done([own(receiver) ? { op: "deposit", asset: site.asset!, amount: assets } : { op: "pay", asset: site.asset!, amount: assets, to: receiver }]);
    }
    case "vtoken:withdraw": case "vtoken:redeem": {
      const x = r.u256(), receiver = r.address(), owner = r.address();
      if (!own(owner)) throw new StarknetRefuse("vToken withdrawal from shares the wallet does not own");
      if (own(receiver)) return done([{ op: "none" }]);
      // withdraw names the assets paid out; redeem burns shares of the vToken, so the payment is counted in shares
      return done([{ op: "pay", asset: entrypoint === "withdraw" ? site.asset! : site.contract, amount: x, to: receiver }]);
    }
    case "staking_pool:enter_delegation_pool": {
      const reward = r.address(), a = r.u128();
      return done([{ op: "deposit", asset: site.asset!, amount: a }, ...(own(reward) ? [] : [{ op: "payee", to: reward } as LendingOp])]);
    }
    case "staking_pool:add_to_delegation_pool": {
      const member = r.address(), a = r.u128();
      return done([own(member) ? { op: "deposit", asset: site.asset!, amount: a } : { op: "pay", asset: site.asset!, amount: a, to: member }]);
    }
    // an exit is paid to the pool member only; rewards only to the member's reward address
    case "staking_pool:exit_delegation_pool_intent": r.u128(); return done([{ op: "none" }]);
    case "staking_pool:exit_delegation_pool_action": case "staking_pool:claim_rewards": r.felt(); return done([{ op: "none" }]);
    case "staking_pool:switch_delegation_pool": {
      r.felt(); const pool = r.address(); r.u128();
      if (!site.stakingPools.has(pool)) throw new StarknetRefuse(`switch to delegation pool ${pool}, which the owner did not list`);
      return done([{ op: "none" }]);
    }
    case "staking_pool:change_reward_address": { const to = r.address(); return done([own(to) ? { op: "none" } : { op: "payee", to }]); }
  }
  throw new StarknetRefuse(`${site.kind} call ${entrypoint} is not one this decoder understands`);
}
export const LENDING_FNS = ["modify_position", "modify_delegation", "donate_to_reserve", "deposit", "withdraw", "redeem", "mint", "enter_delegation_pool",
  "add_to_delegation_pool", "exit_delegation_pool_intent", "exit_delegation_pool_action", "claim_rewards", "switch_delegation_pool", "change_reward_address"];
export const normAddress = (a: unknown) => hexOf(felt(a, "address"));
