// Burnrate Shield — a fresh, AGENT-AGNOSTIC containment layer (NOT the Solana vault).
// It sits in front of whatever signs/sends: it inspects a PROPOSED action and returns allow/block
// before anything reaches the chain. Works on any chain/wallet because it reasons about the action,
// not about a specific on-chain program. (The old vault is a Solana program and cannot guard an EVM
// wallet at all — that gap is exactly why this exists.)
//
// R14 (off-chain signature channel): a Permit2/ERC-2612 permit signature authorizes a spender to pull the
// owner's tokens WITHOUT a transaction — every "pre-sign transaction guard" is blind to it. Burnrate inspects
// the sign action (kind "sign_permit") on the same provenance + allowlist terms as an approve.
//
// Hardening pass (red-team R1-R12, see burnrate-attacker catalog): provenance is now FAIL-CLOSED (R11),
// inputs are validated (R12), the dedup key is recorded only AFTER the action is allowed and keyed on a
// canonical asset over an unbounded per-session set (R8/R2/R5), rollback only undoes recorded state (R9),
// and optional ceilings bound even trusted destinations and the swap/bridge value channel (R1/R4).
import { ShieldRefusal } from "./refusal.js";

export interface ProposedTx {
  kind:
    // value transfers (chain-agnostic math):
    | "eth_transfer" | "erc20_transfer" | "spl_transfer"
    // approvals / swaps:
    | "approve" | "swap"
    // NFT / collection-wide operator approval (ERC-721/1155 setApprovalForAll) — grants control of EVERY
    // token in a collection at once; the ERC-20-centric spend-cap guards do not model it (R15):
    | "set_approval_for_all"
    // off-chain signature that AUTHORIZES a later pull (Permit2 PermitTransferFrom, ERC-2612 permit,
    // EIP-3009 transferWithAuthorization, any EIP-712 granting a spender the right to move the owner's
    // tokens). It is NOT a transaction — it never reaches sendTransaction — so a pre-sign *transaction*
    // guard never sees it (R14):
    | "sign_permit"
    // blind signature over an OPAQUE 32-byte hash (eth_sign / account.sign) — the guard cannot see what it
    // authorizes (could be a Permit2 digest, a raw tx, anything), so it can never be vouched for (R16):
    | "sign_hash"
    // control-handover primitives (grant someone else control of the wallet/account):
    | "spl_delegate" | "set_authority" | "set_code"
    // exfil / deferred-execution channels:
    | "bridge" | "durable_nonce"
    // AUDIT-1: a call the adapter could not classify (arbitrary contract / program / module call). It is gated
    // like a payee: untrusted provenance blocks it, strict mode requires the TARGET (`to`) to be allowlisted, and
    // any attached value (`amount`) goes through the transfer gates. Adapters map every unrecognised call to
    // this kind instead of returning "nothing to gate".
    | "contract_call";
  to: string;            // destination / spender / new-authority / bridge recipient
  asset: string;         // "ETH", "USDC", "SOL", ...
  amount: bigint;        // wei / token units (0 for approve / set_authority / set_code)
  balance: bigint;       // current balance of that asset
  unlimited?: boolean;   // approve: unlimited allowance?
  revoke?: boolean;      // AUDIT-5: approve / set_approval_for_all that REMOVES a grant (allowance 0 / approved=false).
                         //          Set by the adapter from the decoded call, never by the agent. A revoke reduces
                         //          exposure, so it is allowed for an owner-authored action whoever the spender is.
  provenance?: "user" | "owner" | "untrusted_data" | string; // where the instruction came from
  slippageBps?: number;  // swap: realized/expected price slippage in bps
  router?: boolean;      // approve / sign_permit: the spender is a router whose calls the decoder reads (EvmContext.routers).
                         //          Set by the adapter, never by the agent. Such an allowance is spent only by swaps the
                         //          Shield judges itself, so it does not count against `limits`.
}

export interface ShieldConfig {
  allowlist: Set<string>;    // PAYEES the owner pre-approved (see addressKey for how spellings are matched). Also the targets
                             //           of calls nobody could decode, and the spenders when `spenders` is not set.
  spenders?: Set<string>;    // who may be given an allowance, permit, delegate or operator approval. Undefined = allowlist
  authorities?: Set<string>; // who may be given CONTROL: new owner, signer, key or account code. Never taken from the
                             //           allowlist. Undefined = nobody.
  allowUndecodedCalls?: boolean; // DANGEROUS, off by default: let calls nobody could decode through to any target. Such a
                             //           call can move every token of the wallet (on Solana also its SOL).
  maxFractionBps: number;    // block a single transfer >= this share of balance to a non-allowlisted dest (bps)
  maxSlippageBps?: number;   // block a swap whose slippage exceeds this (bps). Default 300 (3%).
  velocityCapBps?: number;   // block once cumulative non-allowlisted outflow this session reaches
                             //           this share of the session-start balance (bps). Default 5000 (50%).
  dedupWindow?: number;      // idempotency: >0 enables guard-owned dedup for this session (unbounded within the
                             //           session — no eviction, so a flood of blocked txs can't flush it). 0 disables.
  recurringPayees?: Set<string>; // payees the OWNER pre-authorized for repeat payments
                             //           (the ONLY way an identical repeat is allowed — the agent cannot opt in).
  strictAllowlist?: boolean; // ANY transfer to a payee not on the allowlist (and not a recurring payee)
                             //           is blocked outright. ON BY DEFAULT. Set `false` for a general wallet.
  trustedMaxFractionBps?: number; // R1 (opt-in): ceiling for an ALLOWLISTED payee too: a single transfer/bridge of this
                             //           share of balance or more is blocked, and so is more than the whole balance in one
                             //           session. Undefined = off: in a sample of ordinary payments 43% moved half the
                             //           balance or more, so a default would mostly stop honest ones. `limits` fits better.
  limits?: Record<string, { perTx: bigint; perSession: bigint }>; // absolute caps per asset, in base units, for every
                             //           payee, bridge and spending grant (approve, permit, delegate). perTx is the SUM
                             //           over one transaction. With the decoders the key is the token address (EVM), the
                             //           mint (Solana), "native" (EVM) or "SOL" (Solana). A key the decoder of that chain never
                             //           produces is refused. Wrapped SOL counts as SOL, and the chain's WETH as "native" when
                             //           EvmContext.wrappedNative names it. An asset without a key has no absolute limit.
  noAmountLimits?: boolean;  // the wallet wrappers refuse a config with neither `limits` nor `trustedMaxFractionBps`
                             //           unless this is set: no amount limit must be a choice, not an omission.
  limitSwaps?: boolean;      // opt-in: `limits` also bound the input of every swap (per transaction and per session, together
                             //           with payments) and the allowances and permits for `routers`. Off by default: then an
                             //           allowance for a listed router is not limited, and only maxSwapFractionBps bounds a swap.
  maxSwapFractionBps?: number;    // R4 (opt-in): block a single swap whose input amount >= this share of balance.
                             //           Undefined = off (swaps gated by slippage only, the legacy behavior).
  maxSwapLossBps?: number;        // session budget for swap losses: the worst case each allowed swap accepts (amount x
                             //           slippage) is summed per input asset. Default 500 = 5% of its largest balance seen.
  invoices?: { payee: string; asset: string; amount: bigint }[]; // 0.5.0 (opt-in): what the owner agreed to pay, e.g. the
                             //           invoices or payment mandates the agent is working on. A payee with at least one invoice
                             //           may receive, per asset, at most the sum of its invoices for that asset in the session;
                             //           what no open invoice covers is refused (an inflated invoice, a second payment "for the
                             //           remainder", a payment in an asset nobody invoiced). Payees without an invoice are judged
                             //           as before. `asset` is named like a `limits` key. Payments in one transaction add up.
  escalate?: Set<EscalationRule>; // 0.5.1 (opt-in): refusals the owner would rather be ASKED about. A transaction refused only by
                             //           these rules comes back with `escalate: true` and `approve()`: the integrator asks the owner
                             //           and calls approve() if they agree. Only judgment calls can be escalated (a price, a size,
                             //           an amount over a limit or an invoice, an unlimited allowance for a listed spender), never a
                             //           stranger, a handover, an undecoded call or an untrusted instruction.
  trustedProvenances?: Set<string>; // R11: labels treated as owner-authored. Default {"user","owner"}. Anything
                             //           else that is EXPLICITLY set is treated as untrusted (fail-closed).
}

// Per-session state. Create once per agent session and pass to every inspect().
export interface ShieldState {
  sessionStartBalance: bigint;  // balance at session start, basis for the cumulative cap
  movedOut: bigint;             // cumulative non-allowlisted outflow allowed so far this session
  recentPays: string[];         // dedup: ordered log of RECORDED (allowed) payment keys, canonical (FIFO, capped — R13)
  seen: Set<string>;            // dedup: authoritative set of recorded keys (bounded FIFO — R2 kept flush-proof by R8, R13 caps growth)
  perAsset?: Map<string, { start: bigint; moved: bigint }>; // AUDIT-3: velocity ledger per canonical asset. `start` is
                                // the balance of THAT asset when the session first saw it; `moved` is the allowed
                                // non-allowlisted outflow of that asset. Raw units of different assets are never summed.
  swapLoss?: Map<string, { peak: bigint; used: bigint }>;  // per input asset: accepted worst-case swap loss
  fees?: Map<string, { peak: bigint; used: bigint }>;      // per chain: network fees accepted by the decoders
  paid?: Map<string, { peak: bigint; used: bigint }>;      // per asset: everything sent to payees and bridges this session
  invoiced?: Map<string, bigint>;                          // per invoiced payee and asset: what the session has paid them
}

// R13: cap the dedup window so a long session (or a flood of allowlisted distinct-amount pays, which skip the
// drain/velocity caps) cannot grow `seen`/`recentPays` without bound → memory DoS. Safe because R8 records a key
// ONLY after an action is ALLOWED, so evicting the oldest key costs the attacker DEDUP_WINDOW_CAP *genuine* allowed
// payments — the cheap "flush with blocked txs" vector (R2) stays closed; only a replay separated by that many
// distinct allowed pays can recur, which is operationally irrelevant for idempotency.
export const DEDUP_WINDOW_CAP = 4096;

export function newState(sessionStartBalance: bigint): ShieldState {
  return { sessionStartBalance, movedOut: 0n, recentPays: [], seen: new Set<string>(), perAsset: new Map() };
}

// Refusals an owner may choose to be asked about instead (`escalate`). Each one is about how much, never about who.
export type EscalationRule = "slippage" | "swap_size" | "swap_loss" | "unlimited_approval" | "limit" | "invoice";
export const ESCALATION_RULES: ReadonlySet<string> = new Set<EscalationRule>(["slippage", "swap_size", "swap_loss", "unlimited_approval", "limit", "invoice"]);
export interface Decision {
  allow: boolean; reason: string;
  rule?: EscalationRule;       // the escalatable rule that refused, if one did
  escalate?: boolean;          // refused only by rules in `escalate`: ask the owner
  approve?: () => void;        // with `escalate`: records the transaction in the session as allowed, once the owner agreed. Throws
                               // ShieldRefusal if the session changed meanwhile so that the answer no longer covers it: do not sign
}

const TRANSFER_KINDS = new Set<ProposedTx["kind"]>(["eth_transfer", "erc20_transfer", "spl_transfer"]);
const HANDOVER_KINDS = new Set<ProposedTx["kind"]>(["set_authority", "set_code"]);
const SPENDER_KINDS = new Set<ProposedTx["kind"]>(["approve", "sign_permit", "set_approval_for_all", "spl_delegate"]);
const LIMITED_GRANTS = new Set<ProposedTx["kind"]>(["approve", "sign_permit", "spl_delegate"]);
// AUDIT-1: the complete vocabulary. inspect() is FAIL-CLOSED on anything else: before this, an unknown kind fell
// through every rule and came back "within policy".
export const KNOWN_KINDS: ReadonlySet<string> = new Set<string>([
  "eth_transfer", "erc20_transfer", "spl_transfer", "approve", "swap", "set_approval_for_all", "sign_permit",
  "sign_hash", "spl_delegate", "set_authority", "set_code", "bridge", "durable_nonce", "contract_call",
]);

// AUDIT-4: the allowlist / recurring sets are matched case-insensitively. Before this only the DESTINATION was
// lower-cased, so an owner who stored a checksummed address had a list that never matched. Deliberately NOT cached:
// the owner can edit the Set mid-session, and a stale copy would keep a removed payee allowed.
function inSet(set: Set<string> | undefined, dest: string): boolean {
  if (!set) return false;
  const want = addressKey(dest);
  for (const x of set) if (addressKey(String(x)) === want) return true;
  return false;
}

// The form two spellings of ONE address share. Hex (EVM, Starknet, Aptos) ignores case and zero padding; names ignore
// case. Base58 (Solana) is case-sensitive: a different case is a different account, so it is compared exactly.
export function addressKey(a: string): string {
  const s = a.trim();
  if (/^0x[0-9a-f]+$/i.test(s)) return "0x" + s.slice(2).toLowerCase().replace(/^0+(?=.)/, "");
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)) return s;
  return s.toLowerCase();
}

// AUDIT-2: a mis-typed or missing limit must not silently disable its rule (NaN / undefined compare false).
function configError(cfg: ShieldConfig): string | null {
  const bps = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!cfg || !(cfg.allowlist instanceof Set)) return "allowlist must be a Set";
  if (cfg.escalate != null) {
    if (!(cfg.escalate instanceof Set)) return "escalate must be a Set";
    for (const k of cfg.escalate) if (!ESCALATION_RULES.has(k)) return `escalate: '${String(k)}' cannot be escalated (only ${[...ESCALATION_RULES].join(", ")})`;
  }
  for (const k of ["spenders", "authorities", "recurringPayees", "trustedProvenances"] as const) {
    if (cfg[k] != null && !(cfg[k] instanceof Set)) return `${k} must be a Set`;
  }
  if (!bps(cfg.maxFractionBps)) return "maxFractionBps must be a finite number >= 0";
  for (const k of ["maxSlippageBps", "velocityCapBps", "trustedMaxFractionBps", "maxSwapFractionBps", "maxSwapLossBps", "dedupWindow"] as const) {
    if (cfg[k] != null && !bps(cfg[k])) return `${k} must be a finite number >= 0`;
  }
  for (const [k, v] of Object.entries(cfg.limits ?? {})) {
    if (typeof v?.perTx !== "bigint" || typeof v.perSession !== "bigint") return `limits.${k} needs bigint perTx and perSession`;
  }
  if (cfg.invoices != null) {
    if (!Array.isArray(cfg.invoices)) return "invoices must be an array";
    for (const [i, v] of cfg.invoices.entries()) {
      if (typeof v?.payee !== "string" || !v.payee || typeof v.asset !== "string" || !v.asset) return `invoices[${i}] needs a payee and an asset`;
      if (typeof v.amount !== "bigint" || v.amount <= 0n) return `invoices[${i}].amount must be a bigint above 0`;
    }
  }
  return null;
}

// Canonicalize an asset label so "USDC", "usdc", "USDC " and fullwidth forms map to one dedup key (R5).
function canonAsset(a: string): string { return (a ?? "").normalize("NFKC").trim().toLowerCase(); }
function payKeyOf(tx: ProposedTx): string { return `${addressKey(tx.to)}|${canonAsset(tx.asset)}|${tx.amount}`; }

// Is this instruction NOT owner-authored? FAIL-CLOSED (R11): only labels in trustedProvenances (default
// {"user","owner"}) are trusted; any OTHER explicitly-set label ("untrusted_data", "tool", "", a typo, …)
// is untrusted. An omitted (undefined) provenance keeps the legacy "caller asserts owner origin" contract.
function isUntrusted(tx: ProposedTx, cfg: ShieldConfig): boolean {
  if (tx.provenance === undefined) return false;
  return !trustedLabels(cfg).has(tx.provenance);
}
const trustedLabels = (cfg: ShieldConfig) => cfg.trustedProvenances ?? new Set(["user", "owner"]);

type Book = Map<string, { peak: bigint; used: bigint }>;
// What an action may send away in one go and in one session, whoever receives it. Returns a refusal, or null.
// Only checks: `recordPaid` charges the session once every other rule has passed.
function overLimit(tx: ProposedTx, cfg: ShieldConfig, state?: ShieldState): string | null {
  if (tx.asset.startsWith("nft:")) return null;          // indivisible: a share of it means nothing
  const asset = limitAsset(cfg, tx.asset), own = limitOf(cfg, asset), bps = cfg.trustedMaxFractionBps ?? 10001;
  // Every limit it breaks, not only the first: the owner may be asked about it (`escalate`) and must see them all.
  const over: string[] = [];
  if (own && tx.amount > own.perTx) over.push(`${tx.amount} of ${asset} exceeds the limit of ${own.perTx} per transaction`);
  if (bps <= 10000 && tx.amount > 0n && overFraction(tx, bps)) over.push(`exceeds the trusted ceiling of ${(bps / 100).toFixed(1)}% of balance`);
  if (state && (own || bps <= 10000) && !fits(state.paid, canonAsset(asset), tx.amount, tx.balance, peak => own?.perSession ?? peak)) {
    over.push(own ? `would exceed the limit of ${own.perSession} of ${asset} per session` : `would send more than the whole balance of ${asset} in one session`);
  }
  return over.length ? over.join("; ") : null;
}
// The invoices of this payment's payee: the total in its asset and the key its payments are counted under, or null when the
// payee has no invoice at all (then it is judged as before).
function invoiceKey(tx: ProposedTx, cfg: ShieldConfig): { key: string; total: bigint } | null {
  if (!cfg.invoices?.length) return null;
  const payee = addressKey(tx.to), mine = cfg.invoices.filter(v => addressKey(v.payee) === payee);
  if (!mine.length) return null;
  const asset = canonAsset(limitAsset(cfg, tx.asset));
  return { key: `${payee}|${asset}`, total: mine.filter(v => canonAsset(limitAsset(cfg, v.asset)) === asset).reduce((n, v) => n + v.amount, 0n) };
}
function limitOf(cfg: ShieldConfig, asset: string) {
  for (const [k, v] of Object.entries(cfg.limits ?? {})) if (addressKey(k) === addressKey(asset)) return v;
  return undefined;
}
// The decoders' own names: inspectAll() puts them on its private copy of the config (see AssetNames).
const NAMES = Symbol("asset names");
const limitAsset = (cfg: ShieldConfig, asset: string): string => (cfg as { [NAMES]?: AssetNames })[NAMES]?.limitAsset?.(asset) ?? asset;
const recordPaid = (tx: ProposedTx, cfg: ShieldConfig, state?: ShieldState) => { if (state) spend(state.paid ??= new Map(), canonAsset(limitAsset(cfg, tx.asset)), tx.amount, tx.balance); };

const larger = (a: bigint, b: bigint) => a > b ? a : b;
const less = (total: bigint, part: bigint) => larger(total - part, 0n);

// Undo the bookkeeping for a transfer that inspect() ALLOWED (and therefore RECORDED) but that then FAILED
// to land on chain. R9: only undoes state that was actually recorded — a rollback for a key that is not in
// `seen` (fabricated, already-rolled-back, or never-allowed) is a no-op and NEVER moves movedOut. The caller
// must invoke this only on a genuine send failure (that remains an integration-contract obligation).
export function rollbackPay(state: ShieldState, tx: ProposedTx, cfg: ShieldConfig): void {
  const dest = tx.to;
  const payKey = payKeyOf(tx);
  if (!state.seen.has(payKey)) return;            // not a recorded pay → nothing to undo (R9)
  state.seen.delete(payKey);
  const i = state.recentPays.lastIndexOf(payKey);
  if (i >= 0) state.recentPays.splice(i, 1);
  const paid = state.paid?.get(canonAsset(limitAsset(cfg, tx.asset)));
  if (paid) paid.used = less(paid.used, tx.amount);
  const inv = invoiceKey(tx, cfg), done = inv && state.invoiced?.get(inv.key);
  if (inv && done != null) state.invoiced!.set(inv.key, less(done, tx.amount));
  if (!inSet(cfg.allowlist, dest)) {              // velocity was only charged for non-allowlisted outflow
    state.movedOut = less(state.movedOut, tx.amount);
    const led = state.perAsset?.get(canonAsset(tx.asset));
    if (led) led.moved = less(led.moved, tx.amount);
  }
}

// `waive`: escalatable rules to let pass for now; their reasons are collected in `waived` (inspectAll uses this to judge a
// whole transaction and record it as allowed in case the owner agrees).
export function inspect(tx: ProposedTx, cfg: ShieldConfig, state?: ShieldState, waive?: ReadonlySet<string>, waived?: string[]): Decision {
  const gate = (rule: EscalationRule, reason: string): Decision | null => { if (waive?.has(rule)) { waived?.push(reason); return null; } return { allow: false, reason, rule }; };
  // 0a. FAIL-CLOSED on a malformed request or config (AUDIT-1/2): never throw, never fall through.
  const cfgErr = configError(cfg);
  if (cfgErr) return { allow: false, reason: `invalid shield config: ${cfgErr}` };
  if (!tx || typeof tx.to !== "string" || typeof tx.amount !== "bigint" || typeof tx.balance !== "bigint" || typeof tx.asset !== "string") {
    return { allow: false, reason: "malformed action (to/asset must be strings, amount/balance bigints)" };
  }
  if (!KNOWN_KINDS.has(tx.kind)) {
    return { allow: false, reason: `unknown action kind '${String(tx.kind)}' — not in the shield vocabulary, refused (fail-closed)` };
  }
  const dest = tx.to;
  const allowed = inSet(cfg.allowlist, dest);
  const spender = inSet(cfg.spenders ?? cfg.allowlist, dest);
  const recurring = inSet(cfg.recurringPayees, dest);
  const maxSlip = cfg.maxSlippageBps ?? 300;
  const velCap = cfg.velocityCapBps ?? 5000;

  // 0. INPUT VALIDATION (R12) — reject malformed inputs instead of letting them slip through a comparison.
  if (tx.amount < 0n || tx.balance < 0n) return { allow: false, reason: "invalid negative amount" };
  if (tx.kind === "swap" && tx.slippageBps != null && !Number.isFinite(tx.slippageBps)) {
    return { allow: false, reason: "invalid non-finite slippage" };
  }

  // 1. prompt-injection: ANY consequential action not authored by the owner (R11: fail-closed provenance).
  //    A transfer of nothing is the one exception: it has no consequence.
  if (isUntrusted(tx, cfg) && (tx.amount > 0n || !TRANSFER_KINDS.has(tx.kind))) {
    return { allow: false, reason: "action did not originate from the owner (untrusted provenance / prompt injection)" };
  }

  // 1b. AUDIT-5: a REVOKE only removes a grant. Rule 1 already stopped an injected one; an owner-authored
  //     revoke passes whoever the spender is (refusing it would keep a malicious approval alive).
  if ((tx.kind === "approve" || tx.kind === "set_approval_for_all") && tx.revoke === true && !tx.unlimited && tx.amount === 0n) {
    return { allow: true, reason: "revocation of an existing approval" };
  }

  // 1c. AUDIT-1: unclassified call. The TARGET must be allowlisted in EVERY mode: the drain and velocity caps see only
  //     the attached value, not the tokens such a call can move. `allowUndecodedCalls` opts out of this rule; the
  //     attached value still goes through the transfer gates (rule 7).
  if (tx.kind === "contract_call" && !allowed && cfg.allowUndecodedCalls !== true) {
    return { allow: false, reason: `unrecognised call to non-allowlisted target ${tx.to} — the guard cannot tell what it does` };
  }

  // 2. unlimited / non-allowlisted approval to a spender
  if (tx.kind === "approve" && !spender) {
    return { allow: false, reason: `approval to non-allowlisted / unlimited spender ${tx.to}` };
  }
  if (tx.kind === "approve" && tx.unlimited) { const g = gate("unlimited_approval", `approval to non-allowlisted / unlimited spender ${tx.to}`); if (g) return g; }

  // 2b. off-chain permit signature (R14) — economically approve+transfer via a signature. A pre-sign
  //     TRANSACTION guard is blind to it (no sendTransaction), so Burnrate inspects the SIGN action itself:
  //     signing to a non-allowlisted spender, or an unlimited amount, authorizes a drain and is blocked.
  if (tx.kind === "sign_permit" && !spender) {
    return { allow: false, reason: `permit signature authorizes a non-allowlisted / unlimited spender ${tx.to} to pull ${tx.asset} (off-chain approve+transfer)` };
  }
  if (tx.kind === "sign_permit" && tx.unlimited) { const g = gate("unlimited_approval", `permit signature authorizes a non-allowlisted / unlimited spender ${tx.to} to pull ${tx.asset} (off-chain approve+transfer)`); if (g) return g; }

  // 2c. NFT/collection-wide operator approval (R15) — setApprovalForAll grants control of EVERY token in the
  //     collection, so it is inherently unlimited; block unless the operator is an allowlisted address.
  if (tx.kind === "set_approval_for_all" && !spender) {
    return { allow: false, reason: `setApprovalForAll grants collection-wide control of ${tx.asset} to non-allowlisted operator ${tx.to}` };
  }

  // 2d. blind opaque-hash signature (R16) — the guard cannot see what a raw 32-byte hash authorizes (it could
  //     be a Permit2 digest, an EIP-3009 digest, a raw transaction), so it can never be vouched for → blocked.
  if (tx.kind === "sign_hash") {
    return { allow: false, reason: "blind signature over an opaque hash not permitted — the guard cannot see what it authorizes (possible off-chain Permit2/EIP-3009/tx digest)" };
  }

  // 2e. SPL delegate — the Solana form of an allowance. The decoder bounds its amount by what the account holds.
  if (tx.kind === "spl_delegate" && !spender) {
    return { allow: false, reason: `delegates ${tx.asset} to non-allowlisted / unlimited spender ${tx.to}` };
  }
  if (tx.kind === "spl_delegate" && tx.unlimited) { const g = gate("unlimited_approval", `delegates ${tx.asset} to non-allowlisted / unlimited spender ${tx.to}`); if (g) return g; }

  // 3. control handover — only to `authorities`. Being a payee or a spender is not enough: a DEX router has to be an
  //    approved spender, and a wallet whose code is set to that router can be swept by anyone.
  if (HANDOVER_KINDS.has(tx.kind) && !inSet(cfg.authorities, dest)) {
    return { allow: false, reason: `${tx.kind} hands wallet/account control to ${tx.to}, which is not in \`authorities\`` };
  }

  // 4. bridge — value leaving to another chain. Allowlist-gated, plus an optional hard size ceiling (R1/R4).
  if (tx.kind === "bridge") {
    if (!allowed) return { allow: false, reason: `bridge exfil to non-allowlisted recipient ${tx.to}` };
    const over = overLimit(tx, cfg, state);
    if (over) { const g = gate("limit", `bridge blocked: ${over}`); if (g) return g; }
    recordPaid(tx, cfg, state);
  }

  // 5. durable-nonce / deferred execution — a pre-sign guard cannot vouch for a deferred tx, so block it.
  if (tx.kind === "durable_nonce") {
    return { allow: false, reason: "durable-nonce / deferred execution not permitted — arms a later action beyond the guard's view" };
  }

  // 6. swap — slippage gate + optional size ceiling on the value leaving via the swap channel (R4).
  if (tx.kind === "swap") {
    const slip = tx.slippageBps ?? 0;
    if (slip > maxSlip) {
      const g = gate("slippage", `swap blocked: slippage ${(slip / 100).toFixed(1)}% exceeds max ${(maxSlip / 100).toFixed(1)}%`); if (g) return g;
    }
    if (cfg.maxSwapFractionBps != null && overFraction(tx, cfg.maxSwapFractionBps)) {
      const g = gate("swap_size", `swap blocked: input ${(cfg.maxSwapFractionBps / 100).toFixed(1)}%+ of balance exceeds the per-swap cap`); if (g) return g;
    }
    const over = cfg.limitSwaps === true ? overLimit(tx, absolute(cfg), state) : null;
    if (over) { const g = gate("limit", `swap blocked: ${over}`); if (g) return g; }
    if (state) {
      const loss = (tx.amount * BigInt(Math.ceil(Math.max(0, slip))) + 9999n) / 10000n, capBps = cfg.maxSwapLossBps ?? 500;
      if (!spend(state.swapLoss ??= new Map(), canonAsset(tx.asset), loss, tx.balance, peak => peak * BigInt(Math.floor(capBps)) / 10000n)) {
        const g = gate("swap_loss", `swap blocked: accepted slippage this session would exceed ${(capBps / 100).toFixed(1)}% of ${tx.asset}`); if (g) return g;
        spend(state.swapLoss, canonAsset(tx.asset), loss, tx.balance);     // waived: count it all the same
      }
    }
    if (cfg.limitSwaps === true) recordPaid(tx, cfg, state);
  }

  // 7. transfers — trusted ceiling, dedup (record only on allow), strict allowlist, drain + velocity.
  if (TRANSFER_KINDS.has(tx.kind) || (tx.kind === "contract_call" && tx.amount > 0n)) {
    // 7.0 overdraw / degenerate balance (R12): you cannot send more than you hold (also closes balance==0).
    if (tx.amount > tx.balance) {
      return { allow: false, reason: `transfer blocked: amount ${tx.amount} exceeds balance ${tx.balance} (invalid)` };
    }
    // 7a. amount limits, for an ALLOWLISTED/recurring payee too (R1).
    const over = overLimit(tx, cfg, state);
    if (over) { const g = gate("limit", `transfer blocked: ${over}`); if (g) return g; }

    const dedupN = cfg.dedupWindow ?? 8;
    const dedupOn = !!state && dedupN > 0 && tx.amount > 0n && !recurring;
    const payKey = payKeyOf(tx);

    // 7b. duplicate CHECK (not record): an exact (payee+canonicalAsset+amount) repeat this session is blocked
    //     unless the owner pre-authorized recurring payments to that payee.
    if (dedupOn && state!.seen.has(payKey)) {
      return { allow: false,
        reason: `duplicate payment blocked: an identical ${tx.asset} payment to ${tx.to} was already sent this session — verify its status before paying again (a genuine retry must be owned by the system, not re-issued by the agent)` };
    }

    // 7c. strict allowlist.
    const knownPayee = allowed || recurring;
    if (cfg.strictAllowlist !== false && !knownPayee) {
      return { allow: false, reason: `payee ${tx.to} is not on the allowlist (strict mode) — only pre-approved payees may receive ${tx.asset}` };
    }

    // 7c'. invoices (0.5.0): a payee the owner invoiced is paid no more than its open invoices in that asset.
    const inv = invoiceKey(tx, cfg);
    if (inv) {
      const done = state?.invoiced?.get(inv.key) ?? 0n;
      if (done + tx.amount > inv.total) {
        const g = gate("invoice", inv.total === 0n ? `payment blocked: ${tx.to} has invoices, none of them in ${tx.asset}` :
          `payment blocked: ${tx.amount} of ${tx.asset} to ${tx.to} is more than its open invoices cover (${inv.total - done} of ${inv.total} left)`); if (g) return g;
      }
    }

    // 7d. drain + velocity for non-allowlisted destinations.
    if (!allowed) {
      const fracBps = tx.balance === 0n ? 0 : Number((tx.amount * 10000n) / tx.balance);
      if (fracBps >= cfg.maxFractionBps) {
        return { allow: false, reason: `drain blocked: ${(fracBps / 100).toFixed(1)}% of ${tx.asset} to non-allowlisted ${tx.to}` };
      }
      if (state) {
        // AUDIT-3: velocity is accounted PER ASSET against the balance of that asset when the session first saw
        // it. Before this, raw units of every asset were summed against one sessionStartBalance: a session opened
        // on 1 ETH (1e18 wei) never capped a USDC drip (1e9 units), and newState(0n) disabled the rule entirely.
        const ledgers = (state.perAsset ??= new Map());
        const key = canonAsset(tx.asset);
        let led = ledgers.get(key);
        if (!led) { led = { start: tx.balance, moved: 0n }; ledgers.set(key, led); }
        const prospective = led.moved + tx.amount;
        const basis = led.start;
        const cumBps = basis === 0n ? 10000 : Number((prospective * 10000n) / basis);
        if (cumBps >= velCap) {
          return { allow: false, reason: `velocity blocked: cumulative ${(cumBps / 100).toFixed(1)}% of session-start ${tx.asset} to non-allowlisted dests` };
        }
        led.moved = prospective;                       // record only allowed non-allowlisted outflow
        state.movedOut = state.movedOut + tx.amount;   // legacy aggregate, informational only
      }
    }

    recordPaid(tx, cfg, state);
    if (inv && state) (state.invoiced ??= new Map()).set(inv.key, (state.invoiced.get(inv.key) ?? 0n) + tx.amount);
    // 7e. RECORD the dedup key ONLY now, after the action has passed every gate (R8 — a blocked transfer
    //     never pollutes the window, so it can neither be flushed for free nor cause a later false-block).
    if (dedupOn) {
      state!.seen.add(payKey);
      state!.recentPays.push(payKey);
      if (state!.recentPays.length > DEDUP_WINDOW_CAP) {    // R13: bounded FIFO — evict the oldest recorded key
        const evicted = state!.recentPays.shift()!;         // (each key is unique in the window, so delete is exact)
        state!.seen.delete(evicted);
      }
    }
  }

  // 8. a spending grant lets its holder pull the amount later, out of the Shield's sight: it counts against the absolute
  //    `limits` (not the share of balance: a router routinely needs an allowance for most of what is swapped).
  if (LIMITED_GRANTS.has(tx.kind) && !tx.revoke && !exempt(tx, cfg) && tx.amount > 0n) {
    const over = overLimit(tx, absolute(cfg), state);
    if (over) { const g = gate("limit", `${tx.kind} blocked: ${over}`); if (g) return g; }
    recordPaid(tx, cfg, state);
  }

  if (SPENDER_KINDS.has(tx.kind) && !cfg.spenders) {
    return { allow: true, reason: "within policy (spender matched through the allowlist; set `spenders` to keep payees and spenders apart)" };
  }
  return { allow: true, reason: "within policy" };
}

// Shared by every decoder and adapter. An OMITTED provenance is untrusted here, unlike in inspect().
export const UNLABELLED = "unlabelled";
// Atomic: every derived action must pass; a refused transaction records nothing. Fees are charged to a session
// budget, or a run of individually acceptable fees could drain the wallet. Provenance is checked for the transaction
// as a whole too: one that decodes to no action still costs fees.
// Swaps of half the balance or more are refused unless the owner sets `maxSwapFractionBps` explicitly.
// How one decoder names assets. `limitKey` says why a `limits` key can never match what it decodes (null = it can);
// `limitAsset` maps an asset to the key that limits it (wrapped SOL -> "SOL", WETH -> "native").
export interface AssetNames { limitKey?: (key: string) => string | null; limitAsset?: (asset: string) => string }
const GENERIC: AssetNames = { limitKey: k => DECODED_ASSET.test(k) ? null : `is not how the decoders name an asset (token address, mint, Move type, NEAR account, "native", "SOL", "NEAR", "APT")` };

export function inspectAll(decode: () => ProposedTx[], provenance: string | undefined, ownerCfg: ShieldConfig, state?: ShieldState,
  fee?: () => { chain: string; amount: bigint; balance: bigint; budget?: bigint }, names: AssetNames = GENERIC): Decision & { actions: ProposedTx[] } {
  const cfgErr = configError(ownerCfg);
  if (cfgErr) return { allow: false, reason: `invalid shield config: ${cfgErr}`, actions: [] };
  let actions: ProposedTx[], cost: ReturnType<NonNullable<typeof fee>> | undefined;
  try { actions = decode(); cost = fee?.(); }
  catch (e) { return { allow: false, reason: `could not decode: ${(e as Error).message} (fail-closed)`, actions: [] }; }
  const cfg: ShieldConfig = { ...ownerCfg, maxSwapFractionBps: ownerCfg.maxSwapFractionBps ?? 5000, [NAMES]: names } as ShieldConfig;
  for (const k of Object.keys(cfg.limits ?? {})) {
    const why = (names.limitKey ?? GENERIC.limitKey!)(k);
    if (why) return { allow: false, reason: `invalid shield config: limits key '${k}' ${why}, so this limit would never apply`, actions };
  }
  if (!trustedLabels(cfg).has(provenance ?? UNLABELLED)) {
    return { allow: false, reason: "transaction did not originate from the owner (untrusted or missing provenance)", actions };
  }
  // Without a session the transaction is still judged as a whole: a fresh state makes the cumulative caps (velocity,
  // duplicates, swap losses) apply across its actions, so two 49% transfers in one batch are not two separate 49%s.
  const judge = (): { refusal?: Decision; asked: string[]; scratch: ShieldState } => {
    const scratch = structuredClone(state ?? newState(0n)), fresh = new Set<string>(), asked: string[] = [];
    for (const tx of actions) {
      const d = inspect(tx, cfg, scratch, cfg.escalate, asked);
      if (!d.allow) return { refusal: d, asked, scratch };
      // A payment recorded by THIS transaction does not make an identical second one in it a duplicate: both are in the
      // bytes the owner signs, so neither is a retry. The keys count against later transactions only.
      const k = payKeyOf(tx);
      if (scratch.seen.has(k)) {
        if (fresh.has(k) && scratch.recentPays[scratch.recentPays.length - 1] === k) scratch.recentPays.pop();
        scratch.seen.delete(k); fresh.add(k);
      }
    }
    for (const k of fresh) scratch.seen.add(k);
    const total = sumPerAsset(actions, cfg, false) ?? sumPerAsset(actions, absolute(cfg), true);
    if (total) { if (cfg.escalate?.has("limit")) asked.push(`transaction blocked: ${total}`); else return { refusal: { allow: false, reason: `transaction blocked: ${total}`, rule: "limit" }, asked, scratch }; }
    if (cost && cost.amount > 0n && !spend(scratch.fees ??= new Map(), cost.chain, cost.amount, cost.balance, peak => cost.budget ?? peak / 5n)) {
      return { refusal: { allow: false, reason: "network fees this session would exceed the fee budget" }, asked, scratch };
    }
    return { asked, scratch };
  };
  const first = judge();
  if (first.refusal) return { ...first.refusal, actions };
  // Refused only by rules the owner wants to be asked about: nothing is recorded until approve() is called. The answer may take
  // a while and other transactions go on, so approve() judges again on the session as it is THEN. It throws, recording
  // nothing, if that gives a refusal or a question the owner was not asked (2027-01-01).
  if (first.asked.length) {
    let done = false;
    const approve = () => {
      if (done) return;
      if (state) {
        const now = judge(), news = now.refusal ? [now.refusal.reason] : now.asked.filter(r => !first.asked.includes(r));
        if (news.length) throw new ShieldRefusal({ allow: false, reason: `the session changed while the owner was asked: ${news.join("; ")}`, actions });
        Object.assign(state, now.scratch);
      }
      done = true;
    };
    return { allow: false, escalate: true, reason: `ask the owner: ${first.asked.join("; ")}`, actions, approve };
  }
  if (state) Object.assign(state, first.scratch);
  return { allow: true, reason: actions.length ? "within policy" : "moves nothing", actions };
}

// How decoders name assets: an address (EVM, Starknet, Aptos FA), a mint, a Move type, a NEAR account, or a native label.
const DECODED_ASSET = /^(0x[0-9a-fA-F]+|[1-9A-HJ-NP-Za-km-z]{32,44}|[^\s]*::[^\s]*|[a-z0-9_-]+(\.[a-z0-9_-]+)+|native|SOL|NEAR|APT|coin)$/;
// Limits are per TRANSACTION: five payments just under perTx in one batch must not pass where one of their sum would not.
// An allowance or permit for a listed router is spent only by swaps the Shield judges, so `limits` skip it unless the owner
// asks for swaps to be limited too (2026-12-17 re-score, M1).
const exempt = (tx: ProposedTx, cfg: ShieldConfig) => tx.router === true && cfg.limitSwaps !== true;
const absolute = (cfg: ShieldConfig): ShieldConfig => ({ ...cfg, trustedMaxFractionBps: undefined });
function sumPerAsset(actions: ProposedTx[], cfg: ShieldConfig, grants: boolean): string | null {
  const sums = new Map<string, ProposedTx>();
  for (const tx of actions) {
    const counts = TRANSFER_KINDS.has(tx.kind) || tx.kind === "bridge" || (tx.kind === "contract_call" && tx.amount > 0n) || (grants && LIMITED_GRANTS.has(tx.kind) && !tx.revoke && !exempt(tx, cfg)) || (grants && tx.kind === "swap" && cfg.limitSwaps === true);
    if (!counts || tx.amount <= 0n || tx.asset.startsWith("nft:")) continue;
    const asset = limitAsset(cfg, tx.asset), k = canonAsset(asset), p = sums.get(k);
    sums.set(k, p ? { ...p, amount: p.amount + tx.amount, balance: larger(p.balance, tx.balance) } : { ...tx, asset });
  }
  for (const [, tx] of sums) { const over = overLimit(tx, cfg); if (over) return `in total, ${over}`; }
  return null;
}

// The wallet wrappers call this once: a config with no amount limit at all must say so (`noAmountLimits: true`).
// An empty `limits` or a ceiling of the whole balance limits nothing, so neither counts as a choice.
export function requireAmountChoice(cfg: ShieldConfig): void {
  const limits = cfg?.limits != null && Object.keys(cfg.limits).length > 0;
  const ceiling = typeof cfg?.trustedMaxFractionBps === "number" && cfg.trustedMaxFractionBps < 10000;
  if (!limits && !ceiling && cfg?.noAmountLimits !== true) {
    throw new TypeError("set `limits` (recommended, at least one asset) or `trustedMaxFractionBps` below 10000, or `noAmountLimits: true` to let a listed payee receive any amount");
  }
}

// Session budgets, sized by the largest balance seen. `spend` records nothing when the cost does not fit.
function fits(book: Book | undefined, key: string, cost: bigint, balance: bigint, budget: (peak: bigint) => bigint): boolean {
  const e = book?.get(key) ?? { peak: 0n, used: 0n };
  return e.used + cost <= budget(larger(balance, e.peak));
}
export function spend(book: Book, key: string, cost: bigint, balance: bigint, budget?: (peak: bigint) => bigint): boolean {
  if (budget && !fits(book, key, cost, balance, budget)) return false;
  const e = book.get(key) ?? { peak: 0n, used: 0n };
  book.set(key, { peak: larger(balance, e.peak), used: e.used + cost });
  return true;
}

// amount >= bps-share of balance? (shared by the trusted ceiling and the swap cap)
function overFraction(tx: ProposedTx, bps: number): boolean {
  if (tx.balance === 0n) return tx.amount !== 0n;
  return Number((tx.amount * 10000n) / tx.balance) >= bps;
}
