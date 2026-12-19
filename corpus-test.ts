// Replays real mainnet transactions from corpus/ through the decoders, offline, and compares the decoded ACTIONS with what
// the chain says happened. For every transaction the decoder claims to understand completely:
//   Solana: nobody but the wallet may have gained more SOL or tokens than the actions name.
//   EVM:    every transfer, approval, operator grant or ownership change by the sender must be named, and a swap must not
//           cost more than named and must pay the wallet at least its minimum.
// Run: npx tsx corpus-test.ts        (files are made by corpus-fetch.ts)
import { readdirSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { decodeFunctionData, parseAbi } from "viem";
import { JUPITER, readJupiter } from "./jupiter-route.js";
import { parseSolanaTransaction, solanaToProposedTxs, SWAP_EXTRAS } from "./solana-adapter.js";
import { evmToProposedTxs } from "./evm-adapter.js";
import { newState, type ProposedTx } from "./shield.js";
import { inspectSolanaSimulated } from "./simulated.js";
import { EXECUTE, readUniversalRouter } from "./universal-router.js";
import { evmContext, ROUTERS, solanaContext, TOPICS, WETH, type EvmRecord, type SolRecord } from "./corpus-lib.js";

const load = (f: string) => JSON.parse(gunzipSync(readFileSync(new URL("./corpus/" + f, import.meta.url))).toString());
const [TRANSFER, APPROVAL, FOR_ALL, OWNERSHIP, SINGLE, BATCH, PERMIT2] = TOPICS, A = (topic: string) => "0x" + topic.slice(26), WSOL = "So11111111111111111111111111111111111111112";
// Explained differences. The router checks the minimum output BEFORE the token takes its own transfer fee, so a swap into
// such a token pays less than the minimum the Shield judged. Documented in THREAT_MODEL.md: keep them out of swapTokens.
const FEE_TOKEN_SWAPS = new Set(["0x61042e2e114456461b51e96b6ca224af8c7b7a490589cb1cc19665ab026cb929"]);
let undisclosed = 0;
const why: Record<string, number> = {};
const totals: Record<string, number> = {}, kinds: Record<string, Record<string, number>> = { evm: {}, solana: {} };
const bump = (o: Record<string, number>, k: string, n = 1) => { o[k] = (o[k] ?? 0) + n; };
const sum = (xs: ProposedTx[], f: (a: ProposedTx) => boolean) => xs.filter(f).reduce((n, a) => n + a.amount, 0n);

function solana(r: SolRecord): { actions: ProposedTx[]; gaps: string[] } {
  const actions = solanaToProposedTxs(r.raw, solanaContext(r)), wallet = r.keys[0], gaps: string[] = [];
  const said = (who: string, asset: string) => sum(actions, a => a.kind === "spl_transfer" && a.to === who && a.asset === asset);
  const swaps = parseSolanaTransaction(r.raw, solanaContext(r).lookupTables).instructions.filter(i => i.programId === JUPITER).map(i => readJupiter(i.accounts, i.data)!).filter(Boolean);
  if (swaps.length) {                                              // pools gain, so the wallet's own books are compared
    const total = (t: SolRecord["tpre"], mint: string) => Object.values(t).reduce((n, [o, m, a]) => o === wallet && m === mint ? n + BigInt(a) : n, 0n), ours = new Set(Object.values({ ...r.tpre, ...r.tpost }).filter(x => x[0] === wallet).map(x => x[1]));
    for (const mint of ours) { const lost = total(r.tpre, mint) - total(r.tpost, mint), told = sum(actions, a => a.amount > 0n && (a.asset === mint || (mint === WSOL && a.asset === "SOL"))); if (lost > told) gaps.push(`${lost} of ${mint} left the wallet, ${told} named`); }
    const lamports = (xs: number[], t: SolRecord["tpre"]) => r.keys.reduce((n, k, i) => k === wallet || t[i]?.[0] === wallet ? n + BigInt(xs[i]) : n, 0n), lost = lamports(r.pre, r.tpre) - lamports(r.post, r.tpost) - BigInt(r.fee), told = sum(actions, a => a.asset === "SOL");
    if (lost > told + BigInt(swaps.length) * SWAP_EXTRAS) gaps.push(`the wallet lost ${lost} lamports, ${told} named`);
    for (const s of swaps) if (s.mintOut !== WSOL && swaps.length === 1 && Object.entries(r.tpost).some(([i, [o]]) => o === wallet && r.keys[Number(i)] === s.destination)) { const got = total(r.tpost, s.mintOut) - total(r.tpre, s.mintOut) + (s.mintIn === s.mintOut ? s.amountIn : 0n); if (got < s.minOut) gaps.push(`the swap paid ${got} of ${s.mintOut}, at least ${s.minOut} expected`); bump(totals, "swaps whose payout was checked"); }
    return { actions, gaps };
  }
  for (const [i, [owner, mint, amount]] of Object.entries(r.tpost)) {
    if (owner === wallet || mint === WSOL) continue;               // wrapped SOL is counted in lamports below
    const gain = BigInt(amount) - BigInt(r.tpre[Number(i)]?.[2] ?? 0);
    if (gain > said(owner, mint) + said(r.keys[Number(i)], mint)) gaps.push(`${gain} of ${mint} to ${owner}`);
  }
  const handed = new Set(actions.filter(a => a.kind === "set_authority").map(a => a.to));       // token accounts given away as a whole, and named
  // what the wallet and its token accounts lost; another signer may pay a third party in the same transaction
  const own = (lamports: number[], t: SolRecord["tpre"]) => r.keys.reduce((n, k, i) => k === wallet || t[i]?.[0] === wallet || handed.has(t[i]?.[0]) ? n + BigInt(lamports[i]) : n, 0n);
  const lost = own(r.pre, r.tpre) - own(r.post, r.tpost) - BigInt(r.fee), all = sum(actions, a => a.kind === "spl_transfer" && (a.asset === "SOL" || a.asset === WSOL));
  if (lost > all) gaps.push(`the wallet lost ${lost} lamports, ${all} named`);
  else if (lost > 0n) r.keys.forEach((k, i) => {
    const gain = BigInt(r.post[i]) - BigInt(r.pre[i]), owner = r.tpost[i]?.[0] ?? r.tpre[i]?.[0];
    if (gain <= 0n || k === wallet || owner === wallet) return;
    if (gain > said(k, "SOL") + (owner ? said(owner, "SOL") + said(owner, WSOL) : 0n)) gaps.push(`${gain} lamports to ${k}`);
  });
  return { actions, gaps };
}

// What the chain reports afterwards stands in for a simulation: is there enough to judge the transaction by its effects?
function fromEffects(r: SolRecord, actions: ProposedTx[]): boolean {
  const programs = actions.filter(a => a.kind === "contract_call").map(a => a.to), off = { maxFractionBps: 10001, trustedMaxFractionBps: 10001, maxSwapFractionBps: 10001 };
  const after = { solBalance: BigInt(r.post[0]), tokenAccounts: Object.fromEntries(Object.entries(r.tpost).map(([i, [owner, mint, amount]]) => [r.keys[Number(i)], { owner, mint, amount: BigInt(amount) }])) };
  return !/could not decode/.test(inspectSolanaSimulated(r.raw, after, { ...solanaContext(r), maxSessionFeeLamports: 1n << 62n }, { allowlist: new Set(programs), ...off }, newState(0n)).reason);
}

const SWAPS = parseAbi(["function swapExactTokensForTokens(uint256 amountIn, uint256 min, address[] path, address to, uint256 deadline)", "function swapExactETHForTokens(uint256 min, address[] path, address to, uint256 deadline)",
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 limit) p)", "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 limit) p)"]);
function evm(r: EvmRecord, chain: string): { actions: ProposedTx[]; gaps: string[] } {
  const nft = r.logs.some(l => l[0] === r.to && l[1].length === 4 || l[1][0] === FOR_ALL || l[1][0] === SINGLE || l[1][0] === BATCH);
  const actions = evmToProposedTxs({ to: r.to, value: BigInt(r.value), data: r.data, ...(r.auth && { authorizationList: r.auth as any }) }, evmContext(r, chain, nft)), gaps: string[] = [], lost = new Map<string, bigint>(), got = new Map<string, bigint>();
  const named = (kind: string, asset: string, to?: string) => sum(actions, a => a.kind === kind && a.asset === asset && (to == null || a.to === to));
  for (const [token, t, data] of r.logs) {
    const n = data === "0x" ? 0n : BigInt(data.slice(0, 66));
    if (t[0] === TRANSFER && t.length === 3 && A(t[1]) === r.from) lost.set(token, (lost.get(token) ?? 0n) + n);
    if (t[0] === TRANSFER && t.length === 3 && A(t[2]) === r.from) got.set(token, (got.get(token) ?? 0n) + n);
    if (t[0] === TRANSFER && t.length === 4 && A(t[1]) === r.from && !actions.some(a => a.asset === `nft:${token}:${BigInt(t[3])}` && a.to === A(t[2]))) gaps.push(`NFT ${token} #${BigInt(t[3])} to ${A(t[2])}`);
    if ((t[0] === SINGLE || t[0] === BATCH) && A(t[2]) === r.from && !actions.some(a => a.asset.startsWith(`nft:${token}:`) && a.to === A(t[3]))) gaps.push(`ERC-1155 ${token} to ${A(t[3])}`);
    if (t[0] === APPROVAL && t.length === 3 && A(t[1]) === r.from && n > 0n && !actions.some(a => a.asset === token && ((a.kind === "approve" && a.to === A(t[2])) || a.kind === "erc20_transfer" || a.kind === "swap"))) gaps.push(`approval of ${token} to ${A(t[2])}`);
    if (t[0] === FOR_ALL && A(t[1]) === r.from && BigInt(data) === 1n && !actions.some(a => a.kind === "set_approval_for_all" && a.to === A(t[2]) && !a.revoke)) gaps.push(`operator of ${token}: ${A(t[2])}`);
    if (t[0] === PERMIT2 && A(t[1]) === r.from && n > 0n && !actions.some(a => a.kind === "approve" && a.to === A(t[3]) && a.asset === A(t[2]))) gaps.push(`Permit2 allowance to ${A(t[3])}`);
    if (t[0] === OWNERSHIP && A(t[1]) === r.from && !/^0x0+$/.test(A(t[2])) && !actions.some(a => a.kind === "set_authority" && a.to === A(t[2]))) gaps.push(`ownership of ${token} to ${A(t[2])}`);
  }
  // Fee-charging tokens send part of the amount elsewhere, so the wallet's total loss is what must not exceed the total named.
  for (const [token, n] of lost) if (n > named("erc20_transfer", token) + named("swap", token)) gaps.push(`${n} of ${token} left the wallet, ${named("erc20_transfer", token) + named("swap", token)} named`);
  const paidOut = (out: string, min: bigint) => { if ((got.get(out.toLowerCase()) ?? 0n) < min && !FEE_TOKEN_SWAPS.has(r.id)) gaps.push(`the swap paid ${got.get(out.toLowerCase()) ?? 0n} of ${out}, at least ${min} expected`); bump(totals, "swaps whose payout was checked"); };
  if (EXECUTE.has(r.data.slice(0, 10)) && ROUTERS.includes(r.to!)) { const u = readUniversalRouter(r.data as `0x${string}`, BigInt(r.value), r.from, r.to!, WETH[chain]); if (u.tokenOut !== "native") paidOut(u.tokenOut, u.minOut); }
  else if (actions.length === 1 && actions[0].kind === "swap" && ROUTERS.includes(r.to!)) try {
    const { args: [a, b, c] } = decodeFunctionData({ abi: SWAPS, data: r.data as `0x${string}` }) as any;
    const [out, min] = typeof a === "object" ? [a.tokenOut, a.amountOutMinimum] : Array.isArray(b) ? [b.at(-1), a] : [c.at(-1), b];
    paidOut(out, min);
  } catch { /* paid out in ETH or inside a multicall: no token event to compare */ }
  return { actions, gaps };
}

// Starknet files are replayed by starknet-corpus-test.ts
for (const file of readdirSync(new URL("./corpus/", import.meta.url)).filter(f => f.endsWith(".json.gz") && !f.startsWith("starknet-")).sort()) {
  const { chain, records, selection } = load(file), family = chain === "solana" ? "solana" : "evm";
  let read = 0, refused = 0, unknown = 0, simulated = 0;
  for (const r of records) {
    let d; try { d = family === "solana" ? solana(r) : evm(r, chain); } catch (e) { refused++; bump(why, (e as Error).message.replace(/0x[0-9a-f]{8,}|[1-9A-HJ-NP-Za-km-z]{32,}/gi, "<id>").replace(/\d{4,}/g, "N")); continue; }
    if (d.actions.some(a => a.kind === "contract_call" || a.to.startsWith("self-call:"))) { unknown++; if (family === "solana" && fromEffects(r, d.actions)) simulated++; continue; }
    read++; for (const k of new Set(d.actions.map(a => a.kind))) bump(kinds[family], k); if (!d.actions.length) bump(kinds[family], "moves nothing");
    if (d.gaps.length) { undisclosed++; console.log(`UNDISCLOSED ${chain} ${r.id}\n   decoded: ${d.actions.map(a => `${a.kind} -> ${a.to}: ${a.amount} ${a.asset}`).join("; ")}\n   chain:   ${d.gaps.join("; ")}`); }
  }
  bump(totals, family, read);
  console.log(`${file.padEnd(28)} ${records.length} transactions (${selection}): ${read} read completely = ${(100 * read / records.length).toFixed(1)}%, ${unknown} with an unknown call, ${refused} refused${simulated ? `; with a simulation and those programs listed, ${simulated} more can be judged = ${(100 * (read + simulated) / records.length).toFixed(1)}%` : ""}`);
}
for (const [f, k] of Object.entries(kinds)) console.log(`${f}: ${totals[f] ?? 0} read completely; ${Object.entries(k).sort((a, b) => b[1] - a[1]).map(([x, n]) => `${x} ${n}`).join(", ")}`);
console.log(`swaps whose payout was checked: ${totals["swaps whose payout was checked"] ?? 0}`);
if (process.argv.includes("--why")) console.log(Object.entries(why).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => `  ${n}  ${k}`).join("\n"));
console.log(`${undisclosed} undisclosed`);
const [minEvm, minSol] = [Number(process.env.CORPUS_MIN_EVM ?? 3000), Number(process.env.CORPUS_MIN_SOL ?? 3000)];
if (undisclosed || (totals.evm ?? 0) < minEvm || (totals.solana ?? 0) < minSol) { console.log(`needs 0 undisclosed, ${minEvm} EVM and ${minSol} Solana transactions`); process.exit(1); }
