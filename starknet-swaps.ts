// Reads the swap calls of the Starknet DEX routers whose deployed classes were checked on mainnet (starknet_getClassAt,
// 2026-12-18; selectors and argument layouts below are from those ABIs, not from memory):
//   AVNU exchange      multi_route_swap, swap_exact_token_to                     (pulls the input with an allowance)
//   Ekubo router v2/v3 swap, multihop_swap, multi_multihop_swap, clear, clear_minimum, clear_minimum_to_recipient
//                      (the input is transferred to the router first; the output stays there until a clear sends it out)
//   JediSwap v1        swap_exact_tokens_for_tokens, swap_tokens_for_exact_tokens (Cairo 0, Uniswap V2 style)
//   JediSwap v2        exact_input_single, exact_output_single, exact_input, exact_output (path: 3 felts per pool,
//                      [token_in, token_out, fee]; exact_output lists the pools from the output back to the input)
//   10KSwap            swapExactTokensForTokens, swapTokensForExactTokens, ...SupportingFeeOnTransferTokens
// Anything else sent to one of these routers is refused: a router call nobody reads can send the proceeds anywhere.
import { felt, StarknetRefuse } from "./starknet-hash.js";

export type RouterKind = "avnu" | "ekubo" | "jediswap" | "jediswap_v2" | "10kswap";
export const STARKNET_ROUTERS: Record<string, RouterKind> = {
  "0x4270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f": "avnu",
  "0x199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e": "ekubo",
  "0x4505a9f06f2bd639b6601f37a4dc0908bb70e8e0e0c34b1220827d64f4fc066": "ekubo",
  "0x41fd22b238fa21cfcf5dd45a8548974d8263b3a531a60388411c5e230f97023": "jediswap",
  "0x359550b990167afd6635fa574f3bdadd83cb51850e1d00061fe693158c23f80": "jediswap_v2",
  "0x7a6f98c03379b9513ca84cca1373ff452a7462a3b61598f0af5bb27ad7f76d1": "10kswap",
};

const U128 = 1n << 128n;
const hexOf = (x: bigint) => "0x" + x.toString(16);
// Reads Cairo-serialized arguments and insists that they use up the calldata exactly, as the contract's own decoder does.
export class Felts {
  private i = 0;
  constructor(private readonly d: bigint[], private readonly what: string) {}
  felt(): bigint { if (this.i >= this.d.length) throw new StarknetRefuse(`${this.what}: calldata is shorter than the arguments`); return this.d[this.i++]; }
  address(): string { return hexOf(this.felt()); }
  u128(): bigint { const x = this.felt(); if (x >= U128) throw new StarknetRefuse(`${this.what}: a u128 argument is out of range`); return x; }
  u256(): bigint { const low = this.u128(); return low + (this.u128() << 128n); }
  bool(): boolean { const x = this.felt(); if (x > 1n) throw new StarknetRefuse(`${this.what}: a bool argument is neither 0 nor 1`); return x === 1n; }
  len(max = 64): number { const n = this.felt(); if (n > BigInt(max)) throw new StarknetRefuse(`${this.what}: an array of ${n} elements is longer than this decoder reads`); return Number(n); }
  skip(n: number): void { for (let k = 0; k < n; k++) this.felt(); }
  done(): void { if (this.i !== this.d.length) throw new StarknetRefuse(`${this.what}: calldata is longer than the arguments`); }
}

// A swap that pulls its input itself and pays `recipient` at least `minOut`.
export interface PullSwap { op: "swap"; tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; recipient: string; fee?: { bps: bigint; recipient: string } }
// Ekubo: swaps spend what was transferred to the router; clears pay it out.
export interface EkuboSwap { op: "ekubo_swap"; legs: { tokenIn: string; tokenOut: string }[] }
export interface EkuboClear { op: "ekubo_clear"; token: string; min: bigint; recipient: string | null }   // null = the caller
export type RouterOp = PullSwap | EkuboSwap | EkuboClear;

// The routes only steer AVNU's own trading: the Shield judges a swap by its head (tokens, amounts, minimum, beneficiary, fee).
// They are read to make sure the calldata ends where the contract's decoder ends. The deployed class (0x210cb66...) declares
// Route { sell_token, buy_token, swap: RouteSwap }, but mainnet transactions through it also use the older flat layout
// Route { sell_token, buy_token, exchange_address, percent, additional_swap_params }; a third felt above 1 is read that way.
function avnuRoutes(r: Felts): void {
  const rest = () => { r.u128(); r.skip(r.len(256)); };                        // percent, additional_swap_params
  for (let n = r.len(); n > 0; n--) {
    r.felt(); r.felt();                                                       // sell_token, buy_token
    const variant = r.felt();
    if (variant === 0n) { r.felt(); rest(); }                                 // Direct(exchange_address, ...)
    else if (variant === 1n) { r.felt(); rest(); for (let k = r.len(); k > 0; k--) { r.felt(); rest(); } }   // Branch(principal, alternatives)
    else rest();                                                              // flat layout: `variant` was the exchange address
  }
}
// Ekubo route: walk the pools from the token given; each pool must contain the token reached so far.
function ekuboLeg(r: Felts, nodes: number): { tokenIn: string; tokenOut: string } {
  const pools: [bigint, bigint][] = [];
  for (let k = 0; k < nodes; k++) { const t0 = r.felt(), t1 = r.felt(); r.u128(); r.u128(); r.felt(); r.u256(); r.u128(); pools.push([t0, t1]); }
  const token = r.felt(); r.u128(); const exactOut = r.bool();
  if (!pools.length) throw new StarknetRefuse("Ekubo swap with an empty route");
  let cur = token;
  for (const [t0, t1] of pools) {
    if (cur === t0) cur = t1; else if (cur === t1) cur = t0;
    else throw new StarknetRefuse("Ekubo route: a pool does not contain the token reached so far");
  }
  // exact input: the route runs from the input; exact output: from the output back to the input
  return exactOut ? { tokenIn: hexOf(cur), tokenOut: hexOf(token) } : { tokenIn: hexOf(token), tokenOut: hexOf(cur) };
}

export function readRouterCall(kind: RouterKind, entrypoint: string, calldata: unknown[]): RouterOp {
  const r = new Felts(calldata.map((x, i) => felt(x, `${entrypoint} calldata[${i}]`)), `${kind} ${entrypoint}`);
  const out = (op: RouterOp) => { r.done(); return op; };
  switch (`${kind}:${entrypoint}`) {
    case "avnu:multi_route_swap": {
      const tokenIn = r.address(), amountIn = r.u256(), tokenOut = r.address(); r.u256();
      const minOut = r.u256(), recipient = r.address(), bps = r.u128(), feeTo = r.address(); avnuRoutes(r);
      return out({ op: "swap", tokenIn, tokenOut, amountIn, minOut, recipient, ...(bps > 0n && { fee: { bps, recipient: feeTo } }) });
    }
    case "avnu:swap_exact_token_to": {
      const tokenIn = r.address(); r.u256(); const maxIn = r.u256(), tokenOut = r.address(), exactOut = r.u256();
      const recipient = r.address(), bps = r.u128(), feeTo = r.address(); avnuRoutes(r);
      return out({ op: "swap", tokenIn, tokenOut, amountIn: maxIn, minOut: exactOut, recipient, ...(bps > 0n && { fee: { bps, recipient: feeTo } }) });
    }
    case "ekubo:swap": return out({ op: "ekubo_swap", legs: [ekuboLeg(r, 1)] });
    case "ekubo:multihop_swap": return out({ op: "ekubo_swap", legs: [ekuboLeg(r, r.len())] });
    case "ekubo:multi_multihop_swap": { const legs = []; for (let n = r.len(); n > 0; n--) legs.push(ekuboLeg(r, r.len())); return out({ op: "ekubo_swap", legs }); }
    case "ekubo:expires": r.felt(); return out({ op: "ekubo_swap", legs: [] });   // asserts a deadline, moves nothing
    case "ekubo:clear": return out({ op: "ekubo_clear", token: r.address(), min: 0n, recipient: null });
    case "ekubo:clear_minimum": return out({ op: "ekubo_clear", token: r.address(), min: r.u256(), recipient: null });
    case "ekubo:clear_minimum_to_recipient": return out({ op: "ekubo_clear", token: r.address(), min: r.u256(), recipient: r.address() });
    case "jediswap:swap_exact_tokens_for_tokens": case "jediswap:swap_tokens_for_exact_tokens":
    case "10kswap:swapExactTokensForTokens": case "10kswap:swapTokensForExactTokens": case "10kswap:swapExactTokensForTokensSupportingFeeOnTransferTokens": {
      const a = r.u256(), b = r.u256(), path: string[] = [];
      for (let n = r.len(8); n > 0; n--) path.push(r.address());
      const recipient = r.address(); r.felt();                                 // to, deadline
      if (path.length < 2) throw new StarknetRefuse("swap path shorter than two tokens");
      const exactOut = /exact_tokens$|ExactTokens$/.test(entrypoint);          // amountOut, amountInMax
      return out({ op: "swap", tokenIn: path[0], tokenOut: path[path.length - 1], amountIn: exactOut ? b : a, minOut: exactOut ? a : b, recipient });
    }
    case "jediswap_v2:exact_input_single": case "jediswap_v2:exact_output_single": {
      const tokenIn = r.address(), tokenOut = r.address(); r.felt();          // fee (u32)
      const recipient = r.address(); r.felt(); const a = r.u256(), b = r.u256(); r.u256();   // deadline; amounts; sqrt price limit
      const exactOut = entrypoint === "exact_output_single";                  // amount_out, amount_in_maximum
      return out({ op: "swap", tokenIn, tokenOut, amountIn: exactOut ? b : a, minOut: exactOut ? a : b, recipient });
    }
    case "jediswap_v2:exact_input": case "jediswap_v2:exact_output": {
      // the router reads the path as pools of [first, second, fee]; each pool must start with the token the last one ended on
      const n = r.len(30);
      if (n === 0 || n % 3 !== 0) throw new StarknetRefuse("JediSwap v2 path is not a list of pools");
      const path: bigint[] = [];
      for (let k = 0; k < n; k++) path.push(r.felt());
      for (let k = 3; k < n; k += 3) if (path[k] !== path[k - 2]) throw new StarknetRefuse("JediSwap v2 path: a pool does not start with the token the previous one ends on");
      const recipient = r.address(); r.felt(); const a = r.u256(), b = r.u256();   // deadline; amount, limit
      const first = hexOf(path[0]), last = hexOf(path[n - 2]), exactOut = entrypoint === "exact_output";
      return out({ op: "swap", tokenIn: exactOut ? last : first, tokenOut: exactOut ? first : last, amountIn: exactOut ? b : a, minOut: exactOut ? a : b, recipient });
    }
  }
  throw new StarknetRefuse(`router call ${entrypoint} is not a swap this decoder understands`);
}
