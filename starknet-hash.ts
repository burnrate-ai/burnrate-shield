// Starknet INVOKE transaction hashes, computed from the transaction itself so the integrator signs exactly the hash the
// Shield judged. v3 (the only version Starknet accepts since 0.14): Poseidon over the fields of SNIP-8. v1: Pedersen
// chain (computeHashOnElements). Checked in starknet-corpus-test.ts against the hashes mainnet reports for every record.
import { computeHashOnElements, keccak, poseidonHashMany } from "@scure/starknet";

export type Num = bigint | string | number;
export const FELT_P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const U64 = 1n << 64n, U128 = 1n << 128n;

export class StarknetRefuse extends Error {}
// A field element as Starknet reads it: 0 <= x < P. Hex or decimal strings, numbers and bigints; anything else is refused.
export function felt(v: unknown, what = "felt"): bigint {
  let x: bigint;
  if (typeof v === "bigint") x = v;
  else if (typeof v === "number" && Number.isSafeInteger(v)) x = BigInt(v);
  else if (typeof v === "string" && /^(0x0*[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v.trim())) x = BigInt(v.trim());
  else throw new StarknetRefuse(`${what} is not a field element`);
  if (x < 0n || x >= FELT_P) throw new StarknetRefuse(`${what} is outside the field`);
  return x;
}
export const hex = (x: bigint) => "0x" + x.toString(16);
const shortString = (s: string) => BigInt("0x" + [...new TextEncoder().encode(s)].map(b => b.toString(16).padStart(2, "0")).join(""));
export const selector = (name: string) => hex(keccak(new TextEncoder().encode(name)));

export const CHAIN_IDS: Record<string, bigint> = { SN_MAIN: shortString("SN_MAIN"), SN_SEPOLIA: shortString("SN_SEPOLIA") };
export const chainIdOf = (c: Num): bigint => typeof c === "string" && CHAIN_IDS[c] != null ? CHAIN_IDS[c] : felt(c, "chain id");

const INVOKE = shortString("invoke");
export interface ResourceBound { max_amount: Num; max_price_per_unit: Num }
export interface StarknetInvoke {
  type?: string;
  version: Num;                         // 3 or 1 (query versions 2^128 + v are refused: they cannot execute)
  sender_address: Num;
  calldata: Num[];                      // the account's __execute__ calldata
  nonce: Num;
  // v3
  resource_bounds?: { l1_gas: ResourceBound; l2_gas: ResourceBound; l1_data_gas?: ResourceBound };
  tip?: Num;
  paymaster_data?: Num[];
  account_deployment_data?: Num[];
  nonce_data_availability_mode?: "L1" | "L2" | Num;
  fee_data_availability_mode?: "L1" | "L2" | Num;
  // v1
  max_fee?: Num;
  proof_facts?: Num[];                  // Starknet 0.14.2 (SNIP-36): hashed when present; the adapter refuses them
  proof?: unknown;
  transaction_hash?: Num;               // optional: if given, it must equal the hash computed here
  signature?: unknown;                  // ignored
}

export function txVersion(tx: StarknetInvoke): 1 | 3 {
  const v = felt(tx.version, "version");
  if (v === 3n || v === 1n) return Number(v) as 1 | 3;
  if (v >= U128) throw new StarknetRefuse("a query version cannot be executed; sign the transaction version itself");
  throw new StarknetRefuse(`INVOKE version ${v} is not supported (only 1 and 3)`);
}
const da = (m: unknown, what: string): bigint => {
  if (m === "L1" || m === 0 || m === "0x0" || m === 0n) return 0n;
  if (m === "L2" || m === 1 || m === "0x1" || m === 1n) return 1n;
  throw new StarknetRefuse(`${what} is not L1 or L2`);
};
function bound(name: string, b: ResourceBound | undefined): bigint {
  if (b == null) throw new StarknetRefuse(`resource bound ${name} is missing`);
  const amount = felt(b.max_amount, `${name}.max_amount`), price = felt(b.max_price_per_unit, `${name}.max_price_per_unit`);
  if (amount >= U64) throw new StarknetRefuse(`${name}.max_amount exceeds 64 bits`);
  if (price >= U128) throw new StarknetRefuse(`${name}.max_price_per_unit exceeds 128 bits`);
  return (shortString(name) << 192n) | (amount << 128n) | price;
}
// The most the transaction can pay: v3 in FRI (STRK), v1 in WEI (ETH).
export function maxFeeOf(tx: StarknetInvoke): bigint {
  if (txVersion(tx) === 1) return felt(tx.max_fee, "max_fee");
  const rb = tx.resource_bounds;
  if (rb == null) throw new StarknetRefuse("resource_bounds are missing");
  const cost = (b?: ResourceBound) => b == null ? 0n : felt(b.max_amount) * felt(b.max_price_per_unit);
  return cost(rb.l1_gas) + cost(rb.l2_gas) + cost(rb.l1_data_gas) + felt(tx.tip ?? 0, "tip") * felt(rb.l2_gas.max_amount);
}

const feltArray = (xs: unknown, what: string): bigint[] => {
  if (!Array.isArray(xs)) throw new StarknetRefuse(`${what} is not an array`);
  return xs.map((x, i) => felt(x, `${what}[${i}]`));
};
export function invokeHash(tx: StarknetInvoke, chainId: Num): bigint {
  const chain = chainIdOf(chainId), sender = felt(tx.sender_address, "sender_address"), nonce = felt(tx.nonce, "nonce");
  const calldata = feltArray(tx.calldata, "calldata");
  if (txVersion(tx) === 1) {
    const h = computeHashOnElements([INVOKE, 1n, sender, 0n, BigInt(computeHashOnElements(calldata) as string), felt(tx.max_fee, "max_fee"), chain, nonce]);
    return BigInt(h as string);
  }
  const rb = tx.resource_bounds;
  if (rb == null) throw new StarknetRefuse("resource_bounds are missing");
  const tip = felt(tx.tip ?? 0, "tip");
  if (tip >= U64) throw new StarknetRefuse("tip exceeds 64 bits");
  // Since Starknet 0.13.4 the L1 data gas bound is part of the hash; before it only L1 and L2 gas were.
  const bounds = [tip, bound("L1_GAS", rb.l1_gas), bound("L2_GAS", rb.l2_gas), ...(rb.l1_data_gas != null ? [bound("L1_DATA", rb.l1_data_gas)] : [])];
  const modes = (da(tx.nonce_data_availability_mode ?? "L1", "nonce_data_availability_mode") << 32n) | da(tx.fee_data_availability_mode ?? "L1", "fee_data_availability_mode");
  return poseidonHashMany([INVOKE, 3n, sender, poseidonHashMany(bounds), poseidonHashMany(feltArray(tx.paymaster_data ?? [], "paymaster_data")), chain, nonce, modes,
    poseidonHashMany(feltArray(tx.account_deployment_data ?? [], "account_deployment_data")), poseidonHashMany(calldata),
    ...(tx.proof_facts?.length ? [poseidonHashMany(feltArray(tx.proof_facts, "proof_facts"))] : [])]);
}
