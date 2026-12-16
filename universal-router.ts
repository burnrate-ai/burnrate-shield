// Uniswap Universal Router: follows the money through execute(commands, inputs) and reduces it to ONE swap with a
// guaranteed minimum output. Anything else is refused: unknown commands, commands allowed to fail, funds left in the
// router (anyone can take those), payments to third parties, more than one input or output asset.
import { decodeAbiParameters, decodeFunctionData, parseAbi, parseAbiParameters, type Hex } from "viem";

export interface RouterSwap { tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; permits: { token: string; spender: string; amount: bigint }[] }
const ABI = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline)", "function execute(bytes commands, bytes[] inputs)"]);
export const EXECUTE = new Set(["0x3593564c", "0x24856bc3"]);
const SENDER = "0x" + "0".repeat(39) + "1", ROUTER = "0x" + "0".repeat(39) + "2", ETH = "0x" + "0".repeat(40), ALL = 1n << 255n;   // sentinels of the router
const P = {
  v3: parseAbiParameters("address, uint256, uint256, bytes, bool"), v2: parseAbiParameters("address, uint256, uint256, address[], bool"), pay: parseAbiParameters("address, address, uint256"), two: parseAbiParameters("address, uint256"),
  v4: parseAbiParameters("bytes, bytes[]"), settle: parseAbiParameters("address, uint256, bool"),
  permit: parseAbiParameters("((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline), bytes"),
};
const fail = (why: string): never => { throw new Error(`Universal Router: ${why}`); };
const asset = (t: string) => t === ETH ? "native" : t.toLowerCase();
const add = (m: Map<string, bigint>, k: string, n: bigint) => m.set(k, (m.get(k) ?? 0n) + n);

export function readUniversalRouter(data: Hex, value: bigint, wallet: string, router: string, weth: string | undefined): RouterSwap {
  const { args } = decodeFunctionData({ abi: ABI, data }), commands = args[0].slice(2).match(/../g) ?? [], inputs = args[1];
  if (!commands.length || commands.length !== inputs.length) fail("commands and inputs do not match");
  const spent = new Map<string, bigint>(), got = new Map<string, bigint>(), held = new Map<string, { min: bigint; exact: boolean }>(), permits: RouterSwap["permits"] = [];
  const to = (a: string) => { const x = a.toLowerCase(); return x === SENDER || x === wallet ? "wallet" : x === ROUTER || x === router ? "router" : fail(`pays ${x}`); };
  // What the router holds: at least `min`, and no more than that only if `exact` (a swap may pay out more than its minimum).
  const keep = (asset: string, n: bigint, exact: boolean) => { const h = held.get(asset); held.set(asset, { min: (h?.min ?? 0n) + n, exact: exact && (h?.exact ?? true) }); };
  if (value > 0n) { add(spent, "native", value); keep("native", value, true); }
  const take = (asset: string, n: bigint): { min: bigint; exact: boolean } => {
    const h = held.get(asset) ?? fail(`uses ${asset} it does not hold`);
    if (n !== ALL && n > h.min) fail(`uses more ${asset} than it is sure to hold`);
    if (n === ALL || (h.exact && n === h.min)) held.delete(asset); else held.set(asset, { min: h.min - n, exact: h.exact });
    return n === ALL ? h : { min: n, exact: true };
  };
  const give = (recipient: string, asset: string, n: bigint, exact: boolean) => { if (to(recipient) === "wallet") add(got, asset, n); else keep(asset, n, exact); };
  // Uniswap V4. The swap parameters differ between router versions, so they are NOT read: the settlement around them is
  // enough. SETTLE_ALL reverts above its maximum, TAKE_ALL below its minimum, and the pool manager reverts if anything
  // is left unsettled, whatever the swaps and their hooks did.
  const v4 = (d: Hex) => {
    const [actions, params] = decodeAbiParameters(P.v4, d), list = actions.slice(2).match(/../g) ?? [];
    if (list.length !== params.length) fail("V4 actions and parameters do not match");
    const settle = (a: string, most: bigint, fromUser: boolean) => {
      if (fromUser && a !== "native") { if (most >= ALL) fail("bad amount"); add(spent, a, most); return; }
      const h = held.get(a) ?? fail(`uses ${a} it does not hold`); held.set(a, { min: h.min > most ? h.min - most : 0n, exact: false });      // it may use less
    };
    list.forEach((c, i) => {
      if (["06", "07", "08", "09"].includes(c)) return;
      if (c === "0c") { const [t, most] = decodeAbiParameters(P.two, params[i]); return settle(asset(t), most, true); }
      if (c === "0b") { const [t, n, user] = decodeAbiParameters(P.settle, params[i]); if (n === 0n && user) fail("an open-ended V4 settlement"); return settle(asset(t), n === 0n ? ALL : n, user); }
      if (c === "0f") { const [t, least] = decodeAbiParameters(P.two, params[i]); add(got, asset(t), least); return; }
      if (c === "0e") { const [t, r, n] = decodeAbiParameters(P.pay, params[i]); return give(r, asset(t), n, false); }              // n = 0: all of it, however little
      fail(`V4 action 0x${c} is not supported`);
    });
  };
  const swap = (recipient: string, amountIn: bigint, min: bigint, path: string[], fromUser: boolean) => {
    if (path.length < 2) fail("bad path");
    if (fromUser) { if (amountIn >= ALL) fail("bad amount"); add(spent, path[0], amountIn); } else take(path[0], amountIn);
    give(recipient, path.at(-1)!, min, false);
  };
  commands.forEach((c, i) => {
    const d = inputs[i];
    switch (c) {
      case "00": { const [r, a, m, path, u] = decodeAbiParameters(P.v3, d), hex = path.slice(2).toLowerCase(); if (hex.length < 86 || (hex.length - 40) % 46) fail("bad V3 path");
        return swap(r, a, m, Array.from({ length: (hex.length - 40) / 46 + 1 }, (_, k) => "0x" + hex.slice(k * 46, k * 46 + 40)), u); }
      case "08": { const [r, a, m, path, u] = decodeAbiParameters(P.v2, d); return swap(r, a, m, path.map(x => x.toLowerCase()), u); }
      case "0a": { const [p] = decodeAbiParameters(P.permit, d); permits.push({ token: p.details.token.toLowerCase(), spender: p.spender.toLowerCase(), amount: p.details.amount }); return; }
      case "0b": { const [r, n] = decodeAbiParameters(P.two, d); if (!weth) fail("wrappedNative is not set"); const x = take("native", n); give(r, weth!, x.min, x.exact); return; }
      case "0c": { const [r, m] = decodeAbiParameters(P.two, d); if (!weth) fail("wrappedNative is not set"); const x = take(weth!, ALL); give(r, "native", m > x.min ? m : x.min, x.exact); return; }
      case "04": { const [t, r, m] = decodeAbiParameters(P.pay, d), a = asset(t); if (to(r) !== "wallet") fail("sweeps to itself"); if (!held.has(a)) return; const x = take(a, ALL); add(got, a, m > x.min ? m : x.min); return; }
      case "10": return v4(d);
      default: fail(`command 0x${c} is not supported`);
    }
  });
  for (const [a, h] of held) if (h.min > 0n || !spent.has(a)) fail(`leaves ${a} in the router, where anyone can take it`);
  for (const a of spent.keys()) got.delete(a);            // change handed back is not a second output
  if (spent.size !== 1 || got.size !== 1) fail("does not reduce to one swap");
  const [[tokenIn, amountIn]] = spent, [[tokenOut, minOut]] = got;
  return { tokenIn, tokenOut, amountIn, minOut, permits };
}
