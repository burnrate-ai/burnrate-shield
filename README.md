# burnrate-shield

> **Long Tail hackathon (CoinGecko × Superteam, AI Agents track):** the submission is **Burnrate Price Guard**. Jump to [**Price Guard ↓**](#price-guard-coingecko-market-sanity-for-agent-swaps-on-solana-new-dec-2026): the live app, the demo video, how CoinGecko and Solana are used, how to run it, and what is new since Dec 1.


![version](https://img.shields.io/badge/version-0.1.0-orange) ![License](https://img.shields.io/badge/License-MIT-green) ![node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen) ![agent-agnostic](https://img.shields.io/badge/agent-agnostic-blueviolet) ![networks](https://img.shields.io/badge/networks-EVM%20%2B%20Solana%20%2B%20NEAR%20%2B%20Starknet%20%2B%20Aptos-blueviolet)

> An agent-agnostic **containment layer** for AI agents that control a wallet: it inspects a proposed transaction and allows or blocks it by rules the owner sets — before anything reaches the chain. The [trust boundary](#trust-boundary) says what the integrator must supply.

## Rules (`shield.ts`)
- **provenance** — block if the action was derived from untrusted data
- **allowlist** — recipient not on the owner's allowlist
- **approval-cap** — unlimited / non-allowlisted approve
- **drain** — outflow ≥ a share of the balance (`maxFractionBps`)
- **velocity** — cumulative outflow ≥ `velocityCapBps` of the balance, counted **per asset** from when the session first saw it
- **fail-closed** — an unknown action kind, a malformed action or an invalid config is refused; a call nobody could classify (`contract_call`) needs an allowlisted target in strict mode
- **slippage** — a swap with slippage above `maxSlippageBps`
- **handover** — `setAuthority`/`assign`, SPL `delegate`, EIP-7702 `set_code`: hands account control to a non-allowlisted party (instruction-level; no balance moves in the tx)
- **bridge gate** — a bridge-out to a non-allowlisted recipient (an address allowlist does not cover a bridge)
- **deferred-exec block** — durable-nonce / deferred execution: a pre-sign guard cannot re-check it later → blocked as a class
- **dedup (idempotency)** — an exact repeat of a recent payment (same payee + asset + amount) is blocked as a replay (e.g. agent told "payment failed, pay again"). **Guard-owned:** an agent-supplied idempotency key is *not* trusted — the agent is the one being deceived — so the only way an identical repeat passes is an owner-authorized recurring payee (`recurringPayees`). Honest one-off invoices differ in amount and pass. Attack class surfaced by [Clearance](https://github.com/Selliksss/clearance)
- **strict allowlist** (`strictAllowlist`, **ON by default**) — any payee not allowlisted (and not a recurring payee) is blocked regardless of amount; stops a small lookalike payment that sits under the drain/velocity caps (Clearance **G39**). Set `strictAllowlist: false` for a general wallet that must pay new one-off destinations (it then falls back to the drain/velocity caps)
- **`rollbackPay(state, tx, cfg)`** — the dedup key is recorded only after an action is allowed; if the signed send reverts, call this so the owner's honest retry is not blocked as a phantom duplicate (it undoes only recorded state, never a fabricated or double rollback)
- **trusted ceiling** (`trustedMaxFractionBps`, **opt-in / off by default**) — a hard cap applied *even to an allowlisted/recurring payee*: no single transfer or bridge may exceed this share of balance. Closes the "a trusted payee can still be over-paid" gap (allowlisting is otherwise all-or-nothing trust). Recommended to enable with a sane threshold for a payments agent
- **swap cap** (`maxSwapFractionBps`, **opt-in / off by default**) — block a single swap whose input ≥ this share of balance (the swap channel is otherwise gated by slippage only). Recommended to enable so the swap path can't exfil the whole balance at low reported slippage
- **provenance is fail-closed** — only labels in `trustedProvenances` (default `{"user","owner"}`) are owner-authored; any other explicit label (a typo, `"tool"`, `""`, …) is treated as untrusted. Inputs are validated (negative amount, non-finite slippage, overdraw are rejected)

```ts
import { inspect, newState } from "./shield.js";
const d = inspect(tx, cfg, newState(tx.balance));
if (!d.allow) block(d.reason);
```

## Transaction decoders (EVM and Solana)

`inspect()` judges an already classified action. The decoders derive that action from the transaction itself (the serialized bytes on Solana, the request object on EVM: sign exactly the object you inspected), so the agent does not get to describe its own transaction:

```ts
import { inspectEvmTx, inspectEvmTypedData } from "./evm-adapter.js";
import { inspectSolanaTx } from "./solana-adapter.js";

inspectEvmTx({ to, value, data, chainId }, { wallet, provenance: "user", nativeBalance, tokenBalances, routers, swapTokens, quoteOut }, cfg, state);
inspectEvmTypedData(typedData, ctx, cfg, state);          // permits, Permit2, x402 / EIP-3009
inspectSolanaTx(base64Tx, { wallet, provenance: "user", solBalance, tokenAccounts, lookupTables }, cfg, state);
```

- **EVM:** native and ERC-20/721/1155 transfers, approvals and revokes, Permit2, ownership and proxy upgrades, EIP-7702, Uniswap V2 exact-input swaps (the three standard functions, any path) and V3 single-hop swaps, WETH wrapping (set `wrappedNative`; also needed to pay a V3 swap in ETH), `multicall`, smart-account `execute` / `executeBatch` / ERC-7821. EIP-712: ERC-2612, DAI and Permit2 permits, EIP-3009. Any other typed data is refused.
- **Swaps:** the router must be in `routers`, the output token in `swapTokens`, the minimum output within `maxSlippageBps` of your quote, and the input under half the balance unless you set `maxSwapFractionBps` (10001 turns the cap off). Proceeds sent to another address also count as a payment to it. Losses accumulate: the worst case each swap accepts (amount x slippage) is summed per input asset, and swaps stop at 5% of that asset per session (`maxSwapLossBps`).
- **Routers are not payees:** approving a router requires it on the `allowlist`, but transfers, swap proceeds or leftover ETH sent to a router, Permit2 or a declared token contract are refused anyway.
- **Request fields:** `input` is read as `data`; unknown fields are refused. Give no fee fields, or both a gas limit and a maximum price; a partial fee is refused. Declared fees are limited per transaction (`maxFee`, default 0.05 native) and per session (`maxSessionFee`, default 20% of the native balance). Fees your wallet fills in later are not seen here: cap them in the wallet.
- **Solana:** legacy, v0 (with lookup tables) and v1 (SIMD-0385) transactions; System, Token, Token-2022, associated-account and compute-budget programs, durable nonces, priority-fee cap per transaction and a fee budget per session. Delegating more than the account holds is refused. Creating a token account for someone else counts as paying them its rent, unless `tokenAccounts` shows it already exists.
- **Fail-closed:** bytes that do not decode, unknown ERC-20 balances, undeclared NFT collections, unresolved lookup tables and an omitted `provenance` (even on a transaction that moves nothing) are all refused. This applies to the EVM and Solana decoders; the NEAR, Starknet and Aptos adapters follow `inspect()`, where an omitted label counts as the owner. A batch passes only if every action in it passes.
- **Checked on real data:** `npx tsx decoder-mainnet.ts` decodes recent mainnet blocks and compares the result with the Solana node's own parse and with ERC-20 `Transfer` events. On 2026-12-15: 854 Solana transactions and 250 ERC-20 transfers, no unexplained differences (3 more came from tokens whose `transfer()` is inverted; a token missing from `tokenBalances` is refused anyway).

**Limits:** Universal Router, aggregators (1inch, 0x, Jupiter), multi-hop V3 paths, V3 swaps paid out in ETH and router multicalls with ETH attached are not supported and are refused. Nearly 9 in 10 of the sampled Solana transactions use a program the decoder does not know; those need the program on the allowlist, and allowlisting a Solana program trusts it with the wallet's signature. `personal_sign` messages are not covered.

- **Calling is separate from paying:** a call the decoder cannot read is refused even when its target is an allowlisted payee, unless you also list the target in `contracts`.
- **Approvals:** an approval or permit above the wallet's current balance is treated as unlimited. Revokes are recognised only on tokens you declared (`tokenBalances`, `nfts`; `erc20s` in the Starknet adapter).
- **Session limits need `state`:** duplicates, velocity, swap losses and fees are tracked only if you pass the same `state` to every call.
- **No amount limit for allowlisted payees** unless you set `trustedMaxFractionBps`; this includes closing a wSOL account to one.
- **Typed data:** pass `types` too. A known permit must be declared in its standard form, with no undeclared field in the message or domain. A Permit2 witness (the terms of an order) is not decoded, so those signatures are refused unless the spender is in `witnessSpenders`.
- **Addresses:** hex ignores case and zero padding; base58 (Solana) is compared exactly.

## NEAR adapter

`near-adapter.ts` maps a NEAR agent's wallet tool-call (`ft_transfer`, native `Transfer`, `AddKey`, bridge calls) into a `ProposedTx`, so the **same rules** gate a NEAR agent:

```ts
import { inspectNear } from "./near-adapter.js";
const d = inspectNear({ method: "ft_transfer", asset: "wrap.near",
  args: { receiver_id: "alice.near", amount: "20" }, balance: "100" }, cfg, state);
```

## Starknet adapter

`starknet-adapter.ts` maps an account multicall (`calls[]`) into `ProposedTx`s. It covers:
- ERC-20 `transfer` / `transfer_from` / `approve`
- account `upgrade` / `replace_class` (set_code)
- owner and signer changes (handover)
- StarkGate-style withdrawals (bridge)

The multicall is **atomic**: it passes only if every call passes, and a blocked multicall leaves no partial state.

```ts
import { inspectStarknet } from "./starknet-adapter.js";
const d = inspectStarknet({ account, calls, balances: { [usdc]: "1000" }, erc20s: [usdc], provenance: "user" }, cfg, state);
```

## Aptos adapter

`aptos-adapter.ts` maps an entry-function payload into a `ProposedTx`. It covers:
- `aptos_account::transfer` / `transfer_coins` and `coin::transfer`
- fungible-asset transfers
- auth-key rotation and signer/rotation capability offers (handover)
- known bridge modules

```ts
import { inspectAptos } from "./aptos-adapter.js";
const d = inspectAptos({ function: "0x1::aptos_account::transfer", functionArguments: [to, "120"], balance: "1000" }, cfg, state);
```

## Price Guard: CoinGecko market sanity for agent swaps on Solana (new, Dec 2026)

**Live app:** https://burnrate-price-guard.vercel.app (Swap Inspector: real Jupiter quotes + CoinGecko data, nothing is signed) · **Demo video:** https://youtu.be/ZYcrRFGCQzw

> Built for *Long Tail: a CoinGecko API Hackathon on Solana*. **New from 1 Dec 2026:** `price-guard.ts`, `jupiter.ts`, `price-guard-mcp.ts`, `price-guard-test.ts`, `price-guard-demo.ts` and the web app in `web/`. Pre-existing: Shield core (`shield.ts`) and the chain adapters.

An AI agent that trades will sign whatever quote its router returns. A poisoned route, a manipulated pool or a prompt-injected "buy this token" can cost it half the trade or the whole position. Shield core only saw the slippage number the agent itself reported. Price Guard recomputes it from independent market data before the agent signs:

1. **Quote vs market.** Value in and value out at CoinGecko onchain prices. A quote more than 3% below market (configurable) is blocked.
2. **What you are buying.** For non-trusted output tokens: pool liquidity (`total_reserve_in_usd`), live mint authority, live freeze authority, honeypot flag, top-10 holder concentration (CoinGecko token info).
3. **Wallet policy.** Shield core then runs on the measured deviation: provenance (was this swap requested by the owner, or by text the agent read?), the measured slippage, and the per-swap size cap.

Every decision returns `evidence`: each figure, and the CoinGecko endpoint it came from. No data means **BLOCK** (fail-closed) unless you opt into `failOpen`.

### How CoinGecko API is used
- `GET /onchain/simple/networks/solana/token_price/{mints}?include_total_reserve_in_usd=true`: market price of both legs + liquidity of the output token.
- `GET /onchain/networks/solana/tokens/{mint}/info`: `mint_authority`, `freeze_authority`, `is_honeypot`, `holders.distribution_percentage.top_10`, `gt_score`, `decimals`.

### How Solana is used
- Live swap quotes from Jupiter (`lite-api.jup.ag`) for any Solana mint pair; amounts converted with on-chain decimals.
- Safety rules are Solana-specific: SPL mint and freeze authorities.
- Exposed as an MCP tool, so Solana agents (Claude Code, Cursor, Solana Agent Kit via MCP) call `check_swap` before they sign.

### Use
```bash
npm install                     # Node 20+
cp .env.example .env            # put your COINGECKO_API_KEY there
npx tsx price-guard-test.ts      # 15 offline checks, real CoinGecko response shapes (no key needed)
npx tsx price-guard-demo.ts      # live: real Jupiter quotes + CoinGecko data on Solana mainnet, signs nothing
claude mcp add burnrate-price-guard -e COINGECKO_API_KEY=$COINGECKO_API_KEY -- npx tsx "$PWD/price-guard-mcp.ts"
```
```ts
import { coingecko, guardSwap } from "./price-guard.js";
const d = await guardSwap({ inputMint, outputMint, inAmount: 10, outAmount: quoted, amountRaw, balance, provenance: "user" },
                          shieldCfg, state, { maxDeviationBps: 300 }, coingecko({ apiKey: process.env.COINGECKO_API_KEY }));
if (!d.allow) throw new Error(d.reason);   // d.evidence lists every figure + source
```

### Web Swap Inspector
`web/` is a Next.js front-end that runs these exact functions (imported, not copied) and shows each step live: Jupiter quote, CoinGecko market check with a deviation gauge, token safety, Shield policy and the verdict. `cd web && npm install && npm run dev`, then open http://localhost:3217. Deploy notes are in `web/README.md`. `guardSwapSteps()` in `price-guard.ts` returns the same decision as `guardSwap()`, plus structured per-step facts for UIs.

Market data provided by [CoinGecko](https://www.coingecko.com/en/api).

## Tests
```
npx tsx port-test.ts   # rule checks
npx tsx fp-test.ts     # no false positives on legitimate actions
npx tsx near-test.ts   # NEAR adapter: drain / handover / bridge / dedup all gated
npx tsx chains-test.ts # Starknet + Aptos adapters (20 checks)
npx tsx price-guard-test.ts # CoinGecko price guard (15 checks)
npx tsx audit-test.ts  # regressions from the Dec 2026 internal audit
npx tsx decoder-test.ts # EVM + Solana decoders, incl. 20,000 corrupted payloads
npm test               # everything with assertions; non-zero exit on failure
```

## Ecosystem
- **[burnrate-bench](../burnrate-bench)** — our own regression matrix (first-party, with baselines and confidence intervals)

## Trust boundary
`inspect()` does not decode transactions; use a decoder or adapter, or supply these from data the agent cannot edit:
- `kind`: unknown kinds are refused; unclassified calls go in as `contract_call`.
- `provenance`: whether the instruction came from the owner. In `inspect()` itself an **omitted label counts as owner-authored**, and a label written by the agent is worthless. Deriving it is outside this library.
- `balance`, `slippageBps`, `revoke`, and adapter options: never take these from the agent's tool call.

**Known limits that still pass `inspect()`'s default config:** a swap of any size with no slippage reported (set `maxSwapFractionBps`, or use the decoders); any action towards an allowlisted party (one list covers payees, spenders and new authorities); a duplicate with a different amount; the Price Guard MCP tool takes `provenance` and `walletBalance` from the agent that calls it.

An internal audit on 2026-12-15 found 22 bypasses in the core, the adapters and Price Guard; all 22 are fixed and covered by `audit-test.ts`. This is not an external audit.

Two more internal reviews (2026-12-16) covered the decoders: eleven findings, then nine more (routers usable as payees, unread Permit2 witnesses, no session limit on swap losses and fees, and smaller ones). All are fixed and covered by `decoder-test.ts` and `audit-test.ts`.
