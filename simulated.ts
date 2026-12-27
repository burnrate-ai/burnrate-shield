// For transactions that call a program or contract the decoder cannot read. The integrator simulates the transaction
// (simulateTransaction on Solana, eth_simulateV1 or a local fork on EVM) and passes what the wallet would look like
// afterwards. The same rules then judge the CHANGES.
//
// This limits how much such a call can take. It does not make an unknown program safe: a program can behave differently
// once it is really executed, and a loss is charged to the target, wherever the money went from there. So the target must still be listed by the owner, exactly as without a simulation.
import { addressKey, inspectAll, type Decision, type ProposedTx, type ShieldConfig, type ShieldState } from "./shield.js";
import { evmNames, evmToProposedTxs, evmFee, freezeRequest, markRouters, type EvmContext, type EvmDecision, type EvmTx } from "./evm-adapter.js";
import { SOLANA_NAMES, solanaFee, solanaToProposedTxs, type SolanaContext } from "./solana-adapter.js";

export interface SwapRules {
  swapTokens?: string[];                                                                   // tokens the owner agrees to receive
  quoteOut?: (tokenIn: string, tokenOut: string, amountIn: bigint) => bigint | undefined;  // trusted market quote
}
export interface SolanaAfter { solBalance: bigint; walletOwner?: string; tokenAccounts: Record<string, { owner: string; mint: string; amount: bigint; delegate?: string | null; delegated?: bigint; closeAuthority?: string | null }> }
export interface EvmAfter { nativeBalance: bigint; tokenBalances: Record<string, bigint>; allowances: { token: string; spender: string; amount: bigint }[]; operators: { collection: string; operator: string }[]; nftsLost: { collection: string; to: string; id: bigint }[]; code?: string }
// Money lost through a call nobody could read is capped at half the balance unless the owner says otherwise.
const capped = (cfg: ShieldConfig): ShieldConfig => cfg && { ...cfg, trustedMaxFractionBps: cfg.trustedMaxFractionBps ?? 5000 };
type Amounts = Map<string, bigint>;
const MOVES = new Set<ProposedTx["kind"]>(["eth_transfer", "erc20_transfer", "spl_transfer", "swap", "bridge", "contract_call"]);
const WSOL = new Set(["So11111111111111111111111111111111111111112", "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP"]);
const solAsset = (mint: string) => WSOL.has(mint) ? "SOL" : mint;     // wrapped SOL is SOL, as in the decoder
const add = (m: Amounts, k: string, n: bigint) => m.set(k, (m.get(k) ?? 0n) + n);

// What left the wallet without being named by a decoded action is charged to the unread call; something received in
// return turns it into a swap, judged against the owner's quote.
function changes(before: Amounts, after: Amounts, named: ProposedTx[], target: string, native: string, provenance: string | undefined, rules: SwapRules): ProposedTx[] {
  const lost: Amounts = new Map(), gained: Amounts = new Map(), out: ProposedTx[] = [];
  for (const k of new Set([...before.keys(), ...after.keys()])) { const d = (after.get(k) ?? 0n) - (before.get(k) ?? 0n); if (d > 0n) gained.set(k, d); if (d < 0n) lost.set(k, -d); }
  // Only what a named action MOVES explains a loss. A grant (approve, permit, delegate) moves nothing by itself: if the
  // unread call then uses it, the loss is that call's (2026-12-17 review, N5).
  for (const a of named) if (a.amount > 0n && MOVES.has(a.kind) && lost.has(a.asset)) { const rest = lost.get(a.asset)! - a.amount; if (rest > 0n) lost.set(a.asset, rest); else lost.delete(a.asset); }
  const fair = [...gained].filter(([t]) => (rules.swapTokens ?? []).some(x => addressKey(x) === addressKey(t)));
  for (const [asset, amount] of lost) {
    const base = { to: target, asset, amount, balance: before.get(asset) ?? 0n, provenance };
    const quote = lost.size === 1 && fair.length === 1 ? rules.quoteOut?.(asset, fair[0][0], amount) : undefined;
    if (quote == null || quote <= 0n) { out.push({ kind: asset === native ? "eth_transfer" : "erc20_transfer", ...base }); continue; }
    const got = fair[0][1];
    out.push({ kind: "swap", slippageBps: got >= quote ? 0 : Number(((quote - got) * 10000n + quote - 1n) / quote), ...base });
  }
  return out;
}
const unread = (xs: ProposedTx[]) => { const t = [...new Set(xs.filter(a => a.kind === "contract_call").map(a => a.to))]; return t.length === 1 ? t[0] : `several unread calls: ${t.join(", ") || "none"}`; };

export function inspectSolanaSimulated(raw: string | Uint8Array, after: SolanaAfter, ctx: SolanaContext & SwapRules, cfg: ShieldConfig, state?: ShieldState): Decision & { actions: ProposedTx[]; request?: string | Uint8Array } {
  const bytes = typeof raw === "string" ? raw : Uint8Array.from(raw);
  const d = inspectAll(() => {
    const named = solanaToProposedTxs(bytes, ctx), target = unread(named), provenance = ctx.provenance, out = [...named], fee = solanaFee(bytes, { ...ctx, swapTokens: undefined }).amount;
    const before: Amounts = new Map([["SOL", ctx.solBalance]]), later: Amounts = new Map([["SOL", after.solBalance + fee]]), mine = (a: { owner: string }) => a.owner === ctx.wallet;
    for (const x of Object.values(ctx.tokenAccounts ?? {})) if (mine(x)) { if (x.amount == null) throw new Error(`the balance of a ${x.mint} account before the transaction is unknown`); add(before, solAsset(x.mint), x.amount); }
    for (const x of Object.values(after.tokenAccounts)) if (mine(x)) add(later, solAsset(x.mint), x.amount);
    // SOL locked as rent of the wallet's own new token accounts is still the wallet's
    const opened = BigInt(Object.entries(after.tokenAccounts).filter(([k, x]) => mine(x) && !ctx.tokenAccounts?.[k]).length) * 2_700_000n, gap = before.get("SOL")! - later.get("SOL")!;
    if (gap > 0n) add(later, "SOL", gap < opened ? gap : opened);
    const control = (kind: ProposedTx["kind"], to: string, asset: string) => out.push({ kind, to, asset, amount: 0n, balance: 0n, provenance });
    if (after.walletOwner != null && after.walletOwner !== "11111111111111111111111111111111") control("set_authority", after.walletOwner, "account");
    for (const [k, x] of Object.entries(after.tokenAccounts)) {
      const old = ctx.tokenAccounts?.[k];
      if (old && mine(old) && !mine(x)) control("set_authority", x.owner, x.mint);
      if (!mine(x)) continue;
      if (x.closeAuthority && x.closeAuthority !== ctx.wallet) control("set_authority", x.closeAuthority, x.mint);
      if (!x.delegate || x.delegate === ctx.wallet) continue;
      // What the delegate may take counts against `limits` (2026-12-17 review, N8), unless a named action or the context
      // already shows that much for the same delegate.
      const amount = x.delegated ?? x.amount, asset = solAsset(x.mint), was = old;
      const shown = named.some(a => a.kind === "spl_delegate" && a.to === x.delegate && a.asset === asset && a.amount >= amount) || (was?.delegate === x.delegate && (was.delegated ?? -1n) >= amount);
      out.push({ kind: "spl_delegate", to: x.delegate, asset, amount: shown ? 0n : amount, balance: before.get(asset) ?? 0n, unlimited: amount > x.amount, provenance });
    }
    return [...out, ...changes(before, later, named, target, "SOL", provenance, ctx)];
  }, ctx.provenance, capped(cfg), state, () => solanaFee(bytes, ctx), SOLANA_NAMES);
  return d.allow || d.escalate ? { ...d, request: bytes } : d;
}

export function inspectEvmSimulated(raw: EvmTx, after: EvmAfter, ctx: EvmContext, cfg: ShieldConfig, state?: ShieldState): EvmDecision<EvmTx> {
  let request: EvmTx = {};
  const lower = (m: Record<string, bigint>): [string, bigint][] => Object.entries(m).map(([k, v]) => [k.toLowerCase(), v]);
  const d = inspectAll(() => {
    request = freezeRequest(raw, ctx);
    const named = evmToProposedTxs(request, ctx), target = unread(named).replace("undecoded-call:", ""), provenance = ctx.provenance, out = [...named];
    for (const t of Object.keys(after.tokenBalances)) if (!lower(ctx.tokenBalances ?? {}).some(([k]) => k === t.toLowerCase())) throw new Error(`the balance of ${t} before the transaction is unknown`);
    for (const t of Object.keys(ctx.tokenBalances ?? {})) if (!lower(after.tokenBalances).some(([k]) => k === t.toLowerCase())) throw new Error(`the simulation does not report ${t}`);
    const before: Amounts = new Map([["native", ctx.nativeBalance], ...lower(ctx.tokenBalances ?? {})]), later: Amounts = new Map([["native", after.nativeBalance], ...lower(after.tokenBalances)]);
    for (const a of after.allowances) if (a.amount > 0n) out.push({ kind: "approve", to: a.spender.toLowerCase(), asset: a.token.toLowerCase(), amount: a.amount, balance: later.get(a.token.toLowerCase()) ?? 0n, unlimited: a.amount > (later.get(a.token.toLowerCase()) ?? 0n), provenance });
    for (const o of after.operators) out.push({ kind: "set_approval_for_all", to: o.operator.toLowerCase(), asset: o.collection.toLowerCase(), amount: 0n, balance: 0n, provenance });
    for (const n of after.nftsLost) out.push({ kind: "erc20_transfer", to: n.to.toLowerCase(), asset: `nft:${n.collection.toLowerCase()}:${n.id}`, amount: 1n, balance: 1n, provenance });
    if (after.code != null && after.code !== "0x") out.push({ kind: "set_code", to: /^0xef0100/i.test(after.code) ? "0x" + after.code.slice(8).toLowerCase() : "new-code", asset: "account", amount: 0n, balance: 0n, provenance });
    return markRouters([...out, ...changes(before, later, named, target, "native", provenance, ctx)], ctx);
  }, ctx.provenance, capped(cfg), state, () => evmFee(request, ctx), evmNames(ctx));
  return d.allow || d.escalate ? { ...d, request } : d;
}
