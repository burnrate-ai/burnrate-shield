// Uniswap Universal Router: follows the money through execute(commands, inputs) and reduces it to ONE swap with a
// guaranteed minimum output. Anything else is refused: unknown commands, commands allowed to fail, funds left in the
// router (anyone can take those), payments to third parties, more than one input or output asset.
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, parseAbi, parseAbiParameters, type Hex } from "viem";

// fees: interface fees paid to others, `bips` of what the router holds then, which is at least `held` (so at least `amount`)
export interface RouterSwap { tokenIn: string; tokenOut: string; amountIn: bigint; minOut: bigint; permits: { token: string; spender: string; amount: bigint }[]; fees: { token: string; recipient: string; bips: bigint; amount: bigint; held: bigint }[] }
const ABI = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline)", "function execute(bytes commands, bytes[] inputs)"]);
export const EXECUTE = new Set(["0x3593564c", "0x24856bc3"]);
const SENDER = "0x" + "0".repeat(39) + "1", ROUTER = "0x" + "0".repeat(39) + "2", ETH = "0x" + "0".repeat(40), ALL = 1n << 255n;   // sentinels of the router
const P = {
  v3: parseAbiParameters("address, uint256, uint256, bytes, bool"), v2: parseAbiParameters("address, uint256, uint256, address[], bool"), pay: parseAbiParameters("address, address, uint256"), two: parseAbiParameters("address, uint256"),
  v4: parseAbiParameters("bytes, bytes[]"), settle: parseAbiParameters("address, uint256, bool"),
  // V4 swaps (v4-periphery IV4Router): exact input single / multi-hop, exact output single / multi-hop.
  single: parseAbiParameters("((address, address, uint24, int24, address) key, bool zeroForOne, uint128 amount, uint128 limit, bytes hookData)"),
  multi: parseAbiParameters("(address currency, (address, uint24, int24, address, bytes)[] path, uint128 amount, uint128 limit)"),
  permit: parseAbiParameters("((address token, uint160 amount, uint48 expiration, uint48 nonce) details, address spender, uint256 sigDeadline), bytes"),
};
export const FEE_BIPS = 100n;                              // the largest interface fee (PAY_PORTION) read as part of a swap: 1%
const fail = (why: string): never => { throw new Error(`Universal Router: ${why}`); };
const asset = (t: string) => t === ETH ? "native" : t.toLowerCase();
const add = (m: Map<string, bigint>, k: string, n: bigint) => m.set(k, (m.get(k) ?? 0n) + n);
// A V4 swap's currencies and, for an exact-input swap, its guaranteed minimum output. Read only if the bytes re-encode
// exactly to the same layout, so a router version with another layout is never misread; null otherwise.
// `paid`: what an exact-input swap through pools WITHOUT hooks can make the wallet owe, at most (a hook can charge more).
function v4Swap(c: string, d: Hex): { input: string; output: string; min: bigint; paid?: bigint } | null {
  try {
    if (c === "06" || c === "08") {
      const [p] = decodeAbiParameters(P.single, d) as any;
      if (encodeAbiParameters(P.single, [p]).toLowerCase() !== d.toLowerCase()) return null;
      const [c0, c1] = [asset(p.key[0]), asset(p.key[1])], [input, output] = p.zeroForOne ? [c0, c1] : [c1, c0];
      return { input, output, min: c === "06" ? p.limit : 0n, paid: c === "06" && p.key[4] === ETH ? p.amount : undefined };
    }
    const [p] = decodeAbiParameters(P.multi, d) as any;
    if (encodeAbiParameters(P.multi, [p]).toLowerCase() !== d.toLowerCase() || !p.path.length) return null;
    const ends = [asset(p.currency), asset(p.path.at(-1)[0])];             // exact output paths run backwards
    return c === "07" ? { input: ends[0], output: ends[1], min: p.limit, paid: p.path.every((h: any) => h[3] === ETH) ? p.amount : undefined } : { input: asset(p.path[0][0]), output: ends[0], min: 0n };
  } catch { return null; }
}

export function readUniversalRouter(data: Hex, value: bigint, wallet: string, router: string, weth: string | undefined): RouterSwap {
  const { args } = decodeFunctionData({ abi: ABI, data }), commands = args[0].slice(2).match(/../g) ?? [], inputs = args[1];
  if (!commands.length || commands.length !== inputs.length) fail("commands and inputs do not match");
  const spent = new Map<string, bigint>(), got = new Map<string, bigint>(), held = new Map<string, { min: bigint; exact: boolean }>(), permits: RouterSwap["permits"] = [], fees: RouterSwap["fees"] = [];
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
  // Uniswap V4. SETTLE_ALL reverts above its maximum, TAKE_ALL below its minimum, and the pool manager reverts if
  // anything is left unsettled, whatever the swaps and their hooks did. An exact-input swap also reverts below its own
  // amountOutMinimum (measured after hook fees); that minimum is read only from a layout that re-encodes exactly, and it
  // is credited to the next TAKE of that currency only if no later swap spends from it.
  const v4 = (d: Hex) => {
    const [actions, params] = decodeAbiParameters(P.v4, d), list = actions.slice(2).match(/../g) ?? [];
    if (list.length !== params.length) fail("V4 actions and parameters do not match");
    const owed = new Map<string, bigint>();                 // currency -> what exact-input swaps are sure to have produced
    const claim = (a: string) => { const n = owed.get(a) ?? 0n; owed.delete(a); return n; };
    // currency -> the most the swaps can make the wallet owe in it, while every swap is a read exact-input one without
    // hooks: SETTLE_ALL pays the debt, not its maximum (2026-12-17 re-score, E1i). `open`: some swap is not bounded.
    const due = new Map<string, bigint>(); let open = false;
    const debt = (a: string, most: bigint) => { const d = due.get(a); if (open || d == null || d > most) return most; due.set(a, 0n); return d; };
    const settle = (a: string, most: bigint, fromUser: boolean) => {
      if (fromUser && a !== "native") { if (most >= ALL) fail("bad amount"); add(spent, a, most); return; }
      const h = held.get(a) ?? fail(`uses ${a} it does not hold`); held.set(a, { min: h.min > most ? h.min - most : 0n, exact: false });      // it may use less
    };
    list.forEach((c, i) => {
      if (["06", "07", "08", "09"].includes(c)) {
        const s = v4Swap(c, params[i]);
        if (!s) { owed.clear(); open = true; return; }
        if (s.paid == null) open = true; else add(due, s.input, s.paid);
        owed.delete(s.input);
        if (s.min > 0n) add(owed, s.output, s.min);
        return;
      }
      if (c === "0c") { const [t, most] = decodeAbiParameters(P.two, params[i]), a = asset(t); return settle(a, a === "native" ? most : debt(a, most), true); }
      if (c === "0b") { const [t, n, user] = decodeAbiParameters(P.settle, params[i]); if (n === 0n && user) fail("an open-ended V4 settlement"); return settle(asset(t), n === 0n ? ALL : n, user); }
      if (c === "0f") { const [t, least] = decodeAbiParameters(P.two, params[i]), sure = claim(asset(t)); add(got, asset(t), least > sure ? least : sure); return; }
      if (c === "0e") { const [t, r, n] = decodeAbiParameters(P.pay, params[i]), sure = claim(asset(t)); return give(r, asset(t), n === 0n ? sure : n, false); }  // n = 0: all of it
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
      // PAY_PORTION: an interface fee, a share of what the router holds, up to FEE_BIPS (2026-12-17 re-score, E4h). It comes
      // out of the proceeds; the recipient is reported as a payee of the share of the sure amount, so the payee rules apply.
      case "06": { const [t, r, bips] = decodeAbiParameters(P.pay, d), a = asset(t), x = r.toLowerCase();
        if (bips > FEE_BIPS || x === ROUTER || x === router) fail(`pays ${bips} bips of ${a} to ${x}, more than an interface fee`);
        const h = take(a, ALL), fee = (h.min * bips + 9999n) / 10000n; keep(a, h.min - fee, false);
        if (x !== SENDER && x !== wallet) fees.push({ token: a, recipient: x, bips, amount: fee, held: h.min }); return; }
      case "04": { const [t, r, m] = decodeAbiParameters(P.pay, d), a = asset(t); if (to(r) !== "wallet") fail("sweeps to itself"); if (!held.has(a)) return; const x = take(a, ALL); add(got, a, m > x.min ? m : x.min); return; }
      case "10": return v4(d);
      default: fail(`command 0x${c} is not supported`);
    }
  });
  for (const [a, h] of held) if (h.min > 0n || !spent.has(a)) fail(`leaves ${a} in the router, where anyone can take it`);
  for (const a of spent.keys()) got.delete(a);            // change handed back is not a second output
  if (spent.size !== 1 || got.size !== 1) fail("does not reduce to one swap");
  const [[tokenIn, amountIn]] = spent, [[tokenOut, minOut]] = got;
  return { tokenIn, tokenOut, amountIn, minOut, permits, fees };
}
