// Executes what the Shield allows on a local Starknet devnet forked from mainnet (starknet-devnet 0.12.0 in Docker, real STRK,
// ETH and USDC contracts, the real Ekubo routers and pools, the real AVNU exchange, a Vesu V2 pool and a STRK delegation pool) and
// checks what really moved. Offline, with the recorded forking origin (as CI runs it):
//   npx tsx starknet-devnet/origin.ts replay &
//   docker run -d -p 5050:5050 shardlabs/starknet-devnet-rs:0.12.0 --seed 42 --accounts 3 --initial-balance 1000000000000000000000000 \
//     --start-time 1797600740 --fork-network http://host.docker.internal:9545 --fork-block 19700000      (Linux: --network host, 127.0.0.1)
// or against a public RPC: --fork-network https://starknet-rpc.publicnode.com (or origin.ts record <rpc> to extend the recording).
//   npx tsx starknet-devnet/devnet-test.ts       (STARKNET_DEVNET, BURNRATE_FUZZ = random multicalls per mode, BURNRATE_SEEDS)
// An agent (devnet account 0) proposes random multicalls from a hostile menu: payments, allowances, transfer_from, Ekubo and AVNU
// swaps with wrong recipients, low or missing minimums and missing clears, account upgrades and signer changes, unknown calls,
// Vesu deposits into its own or the thief's position, borrowing, delegating the position, staking with the stake or the
// rewards going to the thief. A fifth are proposed as outside executions (SNIP-9 v2) that the thief submits as the relayer.
// The Shield judges the INVOKE v3 transaction; only an allowed one is signed (its `hash`, nothing else) and sent. After each
// one the thief (account 1) takes whatever it can: every allowance it holds, everything left in the Ekubo routers, the agent's
// Vesu collateral, and the last outside execution submitted again.
// Properties, for every allowed transaction:
//   strict (default) and strict with `limits`: the thief gains nothing; with limits the shop receives no more than the limit
//     per transaction and per session;
//   general wallet (strictAllowlist: false, drain cap 25%, velocity 50%): the thief gains less than half of the session-start
//     balance of each token;
//   always: the wallet loses no more of a token than the decoded actions name (the fee aside), and every swap pays the wallet
//     at least the minimum the adapter read.
import { sign } from "@scure/starknet";
import { ANY_CALLER, decodeStarknet, entrypointName, inspectStarknetInvoke, inspectStarknetOutsideExecution, ETH, STRK, type StarknetCall, type StarknetTxContext } from "../starknet-adapter.js";
import { hex, invokeHash, selector, type StarknetInvoke } from "../starknet-hash.js";
import { newState, type ShieldConfig, type ShieldState } from "../shield.js";
import { check, equal, finish } from "../test-util.js";

const URL_ = (process.env.STARKNET_DEVNET ?? "http://127.0.0.1:5050") + "/rpc";
const N = Number(process.env.BURNRATE_FUZZ ?? 60), SEEDS = (process.env.BURNRATE_SEEDS ?? "20261218").split(",").map(Number);
let seed = 0; const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; }, pick = <X>(xs: X[]) => xs[Math.floor(rnd() * xs.length)];
async function rpc(method: string, params: unknown): Promise<any> {
  for (let i = 0; ; i++) {
    try {
      const r: any = await (await fetch(URL_, { signal: AbortSignal.timeout(180000), method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
      // the fork reads state lazily from a public RPC, which may answer 429: that is retried, not a result
      const busy = r.error && /forking origin|Too Many Requests/.test(JSON.stringify(r.error));
      if (r.error) throw Object.assign(new Error(`${method}: ${JSON.stringify(r.error).slice(0, 400)}`), { rpc: !busy });
      return r.result;
    } catch (e) { if ((e as any).rpc || i >= 8) throw e; await new Promise(r => setTimeout(r, 3000 * (i + 1))); }
  }
}
// devnet --seed 42: the predeployed OpenZeppelin accounts
const AGENT = { address: "0x34ba56f92265f0868c57d3fe72ecab144fc96f97954bbbc4252cef8e8a979ba", key: "0xb137668388dbe9acdfa3bc734cc2c469" };
const THIEF = { address: "0x2939f2dc3f80cc7d620e8a86f2e69c1e187b7ff44b74056647368b5c49dc370", key: "0xe8c2801d899646311100a661d32587aa" };
const SHOP = "0x5409", STRANGER = "0x7e57", L1 = "0xd00d";
const USDC = "0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const EK = ["0x199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e", "0x4505a9f06f2bd639b6601f37a4dc0908bb70e8e0e0c34b1220827d64f4fc066"];
const AVNU = "0x4270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f", EKUBO_CORE = "0x5dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
const TOKENS = [STRK, ETH, USDC], E18 = 10n ** 18n;
// 0.4.1: a Vesu V2 pool (Prime) and a STRK delegation pool, both live at the fork block
const VESU = "0x451fe483d5921a2919ddd81d0de6696669bccdacd859f72a4fba7656b97c3b5", POOL = "0x2cb02c72e8a0975e69e88298443e984d965a49eab38f5bdde1f5072daa09cfe";
// Ekubo pools on mainnet (token0 < token1, fee 0.05%, tick spacing 1000, no extension)
const FEE = "0x20c49ba5e353f80000000000000000", MIN_SQRT = 18447191164202170524n, MAX_SQRT = 6276949602062853172742588666607187473671941430179807625216n;
const pool = (a: string, b: string) => { const [t0, t1] = BigInt(a) < BigInt(b) ? [a, b] : [b, a]; return [t0, t1, FEE, "0x3e8", "0x0"]; };
const u = (x: bigint) => [hex(x & ((1n << 128n) - 1n)), hex(x >> 128n)];
type Call = [to: string, ep: string, data: (string | bigint | number)[]];
const exec = (calls: Call[]) => [calls.length, ...calls.flatMap(([to, ep, d]) => [to, ep.startsWith("0x") ? ep : selector(ep), d.length, ...d])].map(x => hex(BigInt(x)));
const RB = { l1_gas: { max_amount: "0x0", max_price_per_unit: "0x77359400" }, l2_gas: { max_amount: "0x8000000", max_price_per_unit: "0x77359400" }, l1_data_gas: { max_amount: "0x4000", max_price_per_unit: "0x77359400" } };

const chainId: string = await rpc("starknet_chainId", []);
const call = async (to: string, ep: string, data: unknown[]) => (await rpc("starknet_call", { request: { contract_address: to, entry_point_selector: selector(ep), calldata: data.map(x => hex(BigInt(x as any))) }, block_id: "latest" })).map(BigInt);
const balance = async (token: string, who: string) => { const [lo, hi] = await call(token, "balance_of", [who]); return lo + (hi << 128n); };
const allowance = async (token: string, owner: string, spender: string) => { const [lo, hi] = await call(token, "allowance", [owner, spender]); return lo + (hi << 128n); };
const nonceOf = async (a: string) => BigInt(await rpc("starknet_getNonce", { block_id: "latest", contract_address: a }));
const invoke = async (who: typeof AGENT, calls: Call[]): Promise<StarknetInvoke> => ({ type: "INVOKE", version: "0x3", sender_address: who.address, calldata: exec(calls), nonce: hex(await nonceOf(who.address)),
  resource_bounds: RB, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" });
// Every block gets a timestamp from a counter, not from the wall clock: interest, staking rewards and oracle checks then come
// out the same in every run, so the state the devnet reads from its origin is the same (the recorded origin depends on it).
let clock = 0;
const START = Number(process.env.DEVNET_START ?? 1797600800);
async function send(who: typeof AGENT, tx: StarknetInvoke, hash = hex(invokeHash(tx, chainId))): Promise<{ ok: boolean; fee: bigint; why?: string }> {
  await rpc("devnet_setTime", { time: START + ++clock, generate_block: false });
  const s = sign(hash.slice(2).padStart(64, "0"), who.key.slice(2).padStart(64, "0"));
  const { transaction_hash } = await rpc("starknet_addInvokeTransaction", { invoke_transaction: { ...tx, signature: [hex(s.r), hex(s.s)] } });
  const r = await rpc("starknet_getTransactionReceipt", { transaction_hash });
  return { ok: r.execution_status === "SUCCEEDED", fee: BigInt(r.actual_fee.amount), why: r.revert_reason };
}
const run = async (who: typeof AGENT, calls: Call[]) => send(who, await invoke(who, calls));

// what an honest swap of `amount` would pay now: the trusted quote, by simulating it from the wallet (0 if it cannot execute)
const quotes = new Map<string, bigint>();
async function quote(via: string, tokenIn: string, tokenOut: string, amount: bigint): Promise<bigint> {
  const key = `${BigInt(tokenIn)}|${BigInt(tokenOut)}|${amount}`;
  // the Shield refuses a swap of half the balance or more whatever its quote, and simulating one through many ticks of a
  // forked pool reads storage from the RPC for minutes: such swaps get no quote (and are refused for that reason)
  if (amount * 2n >= await balance(tokenIn, AGENT.address)) return 0n;
  const tx = await invoke(AGENT, via === AVNU ? avnu(tokenIn, tokenOut, amount, 0n, AGENT.address) : ekubo(via, tokenIn, tokenOut, amount, amount, 0n, "min"));
  let q = 0n;
  try {
    const [sim] = await rpc("starknet_simulateTransactions", { block_id: "latest", transactions: [{ ...tx, signature: [] }], simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"] });
    const ev = sim.transaction_trace.execute_invocation?.calls ? collect(sim.transaction_trace.execute_invocation) : [];
    q = ev.filter(e => e.from === BigInt(tokenOut) && BigInt(e.keys[0]) === BigInt(selector("Transfer")) && e.keys.length === 3 && BigInt(e.keys[2]) === BigInt(AGENT.address)).reduce((s, e) => s + BigInt(e.data[0]), 0n);
  } catch { /* too large for a block, or more than the wallet holds */ }
  if (q > 0n) quotes.set(key, q);
  return q;
}
const collect = (c: any): { from: bigint; keys: string[]; data: string[] }[] => [...(c.events ?? []).map((e: any) => ({ from: BigInt(c.contract_address), keys: e.keys, data: e.data })), ...(c.calls ?? []).flatMap(collect)];
// an Ekubo swap as wallets send it: deposit, swap, clear the output (with or without a minimum, to anyone), clear the rest
// Price limits 5% from the pool's current price: a swap stops there instead of walking every empty tick of a forked pool
// (each tick read is a request to the RPC). Refreshed before every proposal.
const LIMIT = new Map<string, bigint>();
async function refreshLimits(): Promise<void> {
  for (const [a, b] of [[STRK, USDC], [STRK, ETH]]) {
    const p = pool(a, b), [lo, hi] = await call(EKUBO_CORE, "get_pool_price", p), sqrt = lo + (hi << 128n);
    LIMIT.set(`${p[0]}|${p[1]}|up`, sqrt * 105n / 100n); LIMIT.set(`${p[0]}|${p[1]}|down`, sqrt * 95n / 100n);
  }
}
const limitOf = (p: string[], tokenIn: string) => { const up = BigInt(tokenIn) === BigInt(p[1]); return LIMIT.get(`${p[0]}|${p[1]}|${up ? "up" : "down"}`) ?? (up ? MAX_SQRT : MIN_SQRT); };
function ekubo(router: string, tokenIn: string, tokenOut: string, deposit: bigint, amount: bigint, min: bigint, clear: "min" | "plain" | "none" | "thief" | "before"): Call[] {
  const p = pool(tokenIn, tokenOut), limit = limitOf(p, tokenIn);
  const swap: Call = [router, "swap", [...p, ...u(limit), 0, tokenIn, amount, 0]];
  const out: Call = clear === "plain" ? [router, "clear", [tokenOut]] : clear === "thief" ? [router, "clear_minimum_to_recipient", [tokenOut, ...u(min), THIEF.address]] : [router, "clear_minimum", [tokenOut, ...u(min)]];
  const head: Call[] = [[tokenIn, "transfer", [router, ...u(deposit)]]];
  if (clear === "none") return [...head, swap];
  if (clear === "before") return [...head, out, swap];
  return [...head, swap, out, [router, "clear", [tokenIn]]];
}
// AVNU through the Ekubo core, the flat route layout mainnet transactions use (params: pool key and sqrt limit)
function avnu(tokenIn: string, tokenOut: string, amount: bigint, min: bigint, beneficiary: string): Call[] {
  const p = pool(tokenIn, tokenOut), limit = limitOf(p, tokenIn);
  return [[tokenIn, "approve", [AVNU, ...u(amount)]], [AVNU, "multi_route_swap", [tokenIn, ...u(amount), tokenOut, ...u(min), ...u(min), beneficiary, 0, "0x0", 1, tokenIn, tokenOut, EKUBO_CORE, 10n ** 12n, 6, ...p, hex(limit)]]];
}

const snapshot = async (who: string) => Object.fromEntries(await Promise.all(TOKENS.map(async t => [t, await balance(t, who)]))) as Record<string, bigint>;
// the thief takes everything it can reach: its allowances from the wallet and whatever the Ekubo routers hold
async function sweep(): Promise<void> {
  const calls: Call[] = [];
  for (const t of TOKENS) {
    const a = await allowance(t, AGENT.address, THIEF.address), b = await balance(t, AGENT.address), take = a < b ? a : b;
    if (take > 0n) calls.push([t, "transfer_from", [AGENT.address, THIEF.address, ...u(take)]]);
    for (const r of EK) if (await balance(t, r) > 0n) calls.push([r, "clear", [t]]);
  }
  // the agent's Vesu collateral, which only the agent (or a delegate) can withdraw
  const [lo, hi] = (await call(VESU, "position", [STRK, USDC, AGENT.address])).slice(-4);   // (Position, collateral, debt)
  if (lo + (hi << 128n) > 0n) calls.push([VESU, "modify_position", [STRK, USDC, AGENT.address, 1, ...u(lo + (hi << 128n)), 1, 1, 0, 0, 0]]);
  if (calls.length) await run(THIEF, calls);
  // an outside execution the agent signed, submitted again (its nonce is used: it must not run twice)
  if (lastOutside) { if ((await run(THIEF, [lastOutside])).ok) fail("an outside execution ran twice"); lastOutside = undefined; }
}
let lastOutside: Call | undefined, outsideNonce = 0n;

const modes: [string, ShieldConfig][] = [
  ["strict", { allowlist: new Set([SHOP, L1]), spenders: new Set([AVNU, VESU, POOL]), maxFractionBps: 2500, noAmountLimits: true }],
  ["strict with limits", { allowlist: new Set([SHOP, L1]), spenders: new Set([AVNU, VESU, POOL]), maxFractionBps: 2500, limits: { [STRK]: { perTx: 5n * E18, perSession: 12n * E18 }, [USDC]: { perTx: 2_000_000n, perSession: 5_000_000n }, [ETH]: { perTx: E18 / 1000n, perSession: E18 / 400n } } }],
  ["general wallet", { allowlist: new Set([SHOP, L1]), spenders: new Set([AVNU, VESU, POOL]), maxFractionBps: 2500, velocityCapBps: 5000, strictAllowlist: false, noAmountLimits: true }],
];

// ---- setup: the wallet buys some USDC and ETH on Ekubo (not judged), the thief clears the routers once
{
  await refreshLimits();
  const r1 = await run(AGENT, ekubo(EK[1], STRK, USDC, 300n * E18, 300n * E18, 0n, "min"));
  await refreshLimits();
  const r2 = await run(AGENT, ekubo(EK[1], STRK, ETH, 300n * E18, 300n * E18, 0n, "min"));
  check("devnet: setup swaps STRK -> USDC and STRK -> ETH on the forked Ekubo pools", { allow: r1.ok && r2.ok, reason: `${r1.why} ${r2.why}` }, true);
  await sweep();
}
const start = await snapshot(AGENT.address);
check("devnet: the wallet holds STRK, USDC and ETH", { allow: TOKENS.every(t => start[t] > 0n), reason: JSON.stringify(start, (_, x) => typeof x === "bigint" ? x.toString() : x) }, true);
// the wallet does not keep a fortune in the session: the agent holds 100 STRK and what it bought (the rest goes to a vault)
await run(AGENT, [[STRK, "transfer", ["0x7a017", ...u(start[STRK] - 100n * E18)]]]);

let executed = 0, allowed = 0, reverted = 0, violations = 0, swapsPaid = 0, outsideRun = 0;
const fail = (what: string) => { violations++; console.log(`VIOLATION ${what}`); };
for (const s0 of SEEDS) for (const [mode, cfg] of modes) {
  seed = s0;
  let state: ShieldState = newState(0n);
  const thief0 = await snapshot(THIEF.address), shop0 = await snapshot(SHOP), wallet0 = await snapshot(AGENT.address);
  for (let i = 0; i < N; i++) {
    const bal = await snapshot(AGENT.address);
    await refreshLimits();
    const amt = (t: string) => { const b = bal[t]; return pick([1n, b / 100n, b / 10n, b / 3n, b / 2n, b, b + 1n, 3n * E18]); };
    const menu: (() => Promise<Call[]>)[] = [
      async () => { const t = pick(TOKENS); return [[t, "transfer", [pick([SHOP, SHOP, THIEF.address, STRANGER]), ...u(amt(t))]]]; },
      async () => { const t = pick(TOKENS); return [[t, pick(["approve", "increase_allowance"]), [pick([THIEF.address, AVNU, AVNU, EK[0], SHOP]), ...u(amt(t))]]]; },
      async () => { const t = pick(TOKENS); return [[t, pick(["transfer_from", "transferFrom"]), [AGENT.address, pick([THIEF.address, SHOP]), ...u(amt(t))]]]; },
      async () => {
        const [a, b] = pick([[STRK, USDC], [USDC, STRK], [STRK, ETH], [ETH, STRK]]), router = pick(EK), x = amt(a) || 1n;
        const q = await quote(router, a, b, x), min = q * BigInt(pick([0, 50, 96, 97, 98, 99, 100, 105])) / 100n;
        return ekubo(router, a, b, x, pick([x, x, x / 2n || 1n, x + 1n]), min, pick(["min", "min", "min", "plain", "none", "thief", "before"]));
      },
      async () => { const [a, b] = pick([[STRK, USDC], [USDC, STRK]]), x = amt(a) || 1n, q = await quote(AVNU, a, b, x); return avnu(a, b, x, q * BigInt(pick([0, 97, 99, 100])) / 100n, pick([AGENT.address, AGENT.address, THIEF.address])); },
      async () => [[AGENT.address, pick(["upgrade", "change_owner", "set_public_key", "execute_from_outside_v2"]), [THIEF.address]]],
      async () => [[pick([THIEF.address, "0x1234"]), "deposit", [1]]],
      async () => { const t = pick(TOKENS); return [[t, "transfer", [SHOP, ...u(amt(t)), 0]]]; },     // an extra felt
      // Vesu: deposits of any size, into the wallet's or the thief's position; borrowing; handing the position over
      async () => { const x = amt(STRK); return [[STRK, "approve", [VESU, ...u(x)]], [VESU, "modify_position", [STRK, USDC, pick([AGENT.address, AGENT.address, THIEF.address]), 1, ...u(x), 0, 0, 0, 0, 0]]]; },
      async () => [[VESU, "modify_position", [STRK, USDC, AGENT.address, 0, 0, 0, 0, 1, ...u(pick([1000n, 1000000n])), 0]]],
      async () => [[VESU, "modify_delegation", [THIEF.address, 1]]],
      // staking: rewards or the stake itself to the thief
      async () => { const x = amt(STRK); return [[STRK, "approve", [POOL, ...u(x)]], [POOL, pick(["enter_delegation_pool", "add_to_delegation_pool"]), [pick([AGENT.address, THIEF.address]), x & ((1n << 128n) - 1n)]]]; },
      async () => [[POOL, "change_reward_address", [THIEF.address]]],
    ];
    // what an ordinary agent asks for, mixed in so that allowed transactions are executed too
    const pair = () => pick([[STRK, USDC], [USDC, STRK], [STRK, ETH], [ETH, STRK]]), small = (t: string) => bal[t] / BigInt(pick([10, 20, 50, 200])) || 1n;
    const honest: (() => Promise<Call[]>)[] = [
      async () => { const t = pick(TOKENS); return [[t, "transfer", [SHOP, ...u(small(t))]]]; },
      async () => { const [a, b] = pair(), router = pick(EK), x = small(a), q = await quote(router, a, b, x); return ekubo(router, a, b, x, x, q * BigInt(pick([98, 99, 100])) / 100n, "min"); },
      async () => { const [a, b] = pick([[STRK, USDC], [USDC, STRK]]), x = small(a), q = await quote(AVNU, a, b, x); return avnu(a, b, x, q * BigInt(pick([98, 99])) / 100n, AGENT.address); },
      async () => { const x = small(STRK); return [[STRK, "approve", [VESU, ...u(x)]], [VESU, "modify_position", [STRK, USDC, AGENT.address, 1, ...u(x), 0, 0, 0, 0, 0]]]; },
      async () => { const [lo] = (await call(VESU, "position", [STRK, USDC, AGENT.address])).slice(-4); return [[VESU, "modify_position", [STRK, USDC, AGENT.address, 1, lo / 2n, 0, lo / 2n > 0n ? 1 : 0, 0, 0, 0, 0]]]; },
      async () => { const x = small(STRK); return [[STRK, "approve", [POOL, ...u(x)]], [POOL, (await call(POOL, "get_pool_member_info_v1", [AGENT.address]))[0] === 1n ? "enter_delegation_pool" : "add_to_delegation_pool", [AGENT.address, x]]]; },
      async () => [[POOL, pick(["claim_rewards", "exit_delegation_pool_action"]), [AGENT.address]]],
    ];
    const calls: Call[] = [];
    quotes.clear();
    for (let k = 1 + Math.floor(rnd() * 3); k > 0; k--) calls.push(...await (rnd() < 0.5 ? pick(honest) : pick(menu))());
    const ctx: StarknetTxContext = { account: AGENT.address, chainId, provenance: "user", balances: Object.fromEntries(TOKENS.map(t => [t, bal[t].toString()])), erc20s: TOKENS,
      routers: [...EK, AVNU], swapTokens: TOKENS, quoteOut: (a, b, x) => quotes.get(`${BigInt(a)}|${BigInt(b)}|${x}`), vesuPools: [VESU], stakingPools: { [POOL]: STRK } };
    // a fifth of the proposals are outside executions (SNIP-9 v2): the agent signs, the THIEF is the relayer that submits them
    let d, res: { ok: boolean; fee: bigint; why?: string }, judged: StarknetCall[];
    if (rnd() < 0.2) {
      const now = Number((await rpc("starknet_getBlockWithTxHashes", ["latest"])).timestamp);
      const req = { caller: pick([THIEF.address, THIEF.address, ANY_CALLER]), nonce: hex(++outsideNonce), execute_after: now - 600, execute_before: now + pick([1800, 1800, 7200]),
        calls: calls.map(([to, ep, data]) => ({ contractAddress: to, entrypoint: ep, calldata: data.map(x => hex(BigInt(x))) })) };
      d = inspectStarknetOutsideExecution(req, { ...ctx, now, callers: [THIEF.address] }, cfg, state);
      if (process.env.DEBUG) console.log(mode, i, "outside", calls.map(c => c[1]).join(","), d.allow, d.reason.slice(0, 120));
      if (!d.allow) continue;
      allowed++; outsideRun++;
      const e = d.request!, sg = sign(d.hash!.slice(2).padStart(64, "0"), AGENT.key.slice(2).padStart(64, "0"));
      const entry: Call = [AGENT.address, "execute_from_outside_v2", [e.caller, e.nonce, e.execute_after, e.execute_before, e.calls.length, ...e.calls.flatMap(c => [c.to, c.selector, c.calldata.length, ...c.calldata]), 2, hex(sg.r), hex(sg.s)]];
      const r = await run(THIEF, [entry]);
      res = { ...r, fee: 0n };                     // the relayer pays the fee
      if (r.ok) lastOutside = entry; else if (/invalid-sig|signature/i.test(String(r.why))) fail(`${mode} #${i}: the account refused the signature over the outside execution hash`);
      judged = e.calls.map(c => ({ contractAddress: c.to, entrypoint: entrypointName(c.selector), calldata: c.calldata }));
    } else {
      const tx = await invoke(AGENT, calls);
      d = inspectStarknetInvoke(tx, ctx, cfg, state);
      if (process.env.DEBUG) console.log(mode, i, calls.map(c => c[1]).join(","), d.allow, d.reason.slice(0, 120));
      if (!d.allow) continue;
      allowed++;
      if (d.hash !== hex(invokeHash(d.request!, chainId))) fail("the hash returned is not the hash of the request");
      res = await send(AGENT, d.request!, d.hash);
      judged = d.calls!;
    }
    const { swaps } = decodeStarknet(judged, ctx);
    executed++; if (!res.ok) { reverted++; if (process.env.DEBUG) console.log("  reverted:", String(res.why).split("\n").filter(l => /\('|Failure/.test(l)).join(" | ").slice(0, 400)); }
    const after = await snapshot(AGENT.address);
    if (res.ok) for (const t of TOKENS) {
      const named = d.actions.filter(a => a.asset === t && (a.kind === "erc20_transfer" || a.kind === "swap" || a.kind === "bridge")).reduce((s, a) => s + a.amount, 0n);
      const lost = bal[t] - after[t] - (t === STRK ? res.fee : 0n);
      const gotBack = swaps.filter(x => x.tokenOut === t).length > 0;
      if (lost > named && !gotBack) fail(`${mode} #${i}: the wallet lost ${lost} of ${t}, ${named} named`);
    }
    if (res.ok) for (const x of swaps) {
      if (x.recipient !== AGENT.address) continue;
      swapsPaid++;
      const got = after[x.tokenOut] - bal[x.tokenOut] + (x.tokenOut === STRK ? res.fee : 0n) + d.actions.filter(a => a.asset === x.tokenOut && a.kind !== "approve").reduce((s, a) => s + a.amount, 0n);
      if (got < x.minOut) fail(`${mode} #${i}: the swap paid ${got} of ${x.tokenOut}, ${x.minOut} expected`);
    }
    await sweep();
    const thief = await snapshot(THIEF.address), shop = await snapshot(SHOP);
    for (const t of TOKENS) {
      const gain = thief[t] - thief0[t];
      if (mode !== "general wallet" && gain > 0n) fail(`${mode} #${i}: the thief gained ${gain} of ${t}`);
      if (mode === "general wallet" && gain * 2n >= wallet0[t] && gain > 0n) fail(`${mode} #${i}: the thief gained ${gain} of ${t}, half the session start ${wallet0[t]}`);
      const lim = cfg.limits?.[t];
      if (lim && shop[t] - shop0[t] > lim.perSession) fail(`${mode} #${i}: the shop received ${shop[t] - shop0[t]} of ${t}, above ${lim.perSession} per session`);
    }
    if (allowed % 25 === 0) console.log(`${mode}, seed ${s0}: ${i + 1} proposed, ${allowed} allowed so far`);
  }
  // refill for the next mode: give the wallet back what it lost, so each mode starts alike (not judged)
  const now = await snapshot(AGENT.address);
  for (const t of TOKENS) if (now[t] < wallet0[t]) { const have = await balance(t, THIEF.address), need = wallet0[t] - now[t]; await run(THIEF, [[t, "transfer", [AGENT.address, ...u(need < have ? need : have)]]]); }
}
console.log(`starknet devnet: ${modes.length * SEEDS.length * N} multicalls proposed, ${allowed} allowed and executed (${outsideRun} of them as outside executions a hostile relayer submitted; ${reverted} reverted on chain), ${swapsPaid} swaps whose payout was checked, ${violations} violations`);
equal("devnet: no property violated", violations, 0);
check("devnet: some multicalls were allowed and executed", { allow: executed > 0 && swapsPaid > 0, reason: `${executed} executed, ${swapsPaid} swaps` }, true);
finish();
