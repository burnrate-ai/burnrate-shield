# burnrate-shield

[![Zcash Build Weekend: 2nd place](https://img.shields.io/badge/Zcash%20Build%20Weekend-2nd%20place-c0c0c0?logo=zcash&logoColor=white)](https://buildz.cash/results/9bc9ff72-a22b-4ac9-9210-01022dabf9f9) [![Zcash Build Weekend: 3rd place](https://img.shields.io/badge/Zcash%20Build%20Weekend-3rd%20place-cd7f32?logo=zcash&logoColor=white)](https://buildz.cash/results/e68fbb2a-cdf8-46f3-a547-53d42af4ef50) [![Colosseum: first filter and community prize](https://img.shields.io/badge/Colosseum-first%20filter%20%2B%20%24100%20prize-9945ff?logo=solana&logoColor=white)](https://burnrate-hq.vercel.app/#results) [![Superteam KZ: verified](https://img.shields.io/badge/Superteam%20KZ-hackathon%20verified-14f195?logo=solana&logoColor=white)](https://superteam.kz/en/verify/achievement/STKZ-2026-NW81WIBMBG4N)

![version](https://img.shields.io/badge/version-0.5.5-orange) ![License](https://img.shields.io/badge/License-MIT-green) ![node](https://img.shields.io/badge/node-%E2%89%A520-brightgreen) ![agent-agnostic](https://img.shields.io/badge/agent-agnostic-blueviolet) ![networks](https://img.shields.io/badge/networks-EVM%20%2B%20Solana%20%2B%20NEAR%20%2B%20Starknet%20%2B%20Aptos-blueviolet) [![site](https://img.shields.io/badge/site-burnrate--hq.vercel.app-d97757)](https://burnrate-hq.vercel.app)

**Achievements**
- 🥈 **2nd place, Developer Tools & Infrastructure, Zcash Build Weekend 2026:** [Shield for Zcash](https://buildz.cash/results/9bc9ff72-a22b-4ac9-9210-01022dabf9f9), Shield ported to Zcash wallets ([repo](https://github.com/burnrate-ai/shield-zcash), [certificate](https://burnrate-hq.vercel.app/certs/zcash-shield-2nd.pdf)). Score 86.00, 33 entries, 5 judge reviews.
- 🥉 **3rd place, Governance & Coordination, Zcash Build Weekend 2026:** [Shield Treasury](https://buildz.cash/results/e68fbb2a-cdf8-46f3-a547-53d42af4ef50), a group treasury whose AI treasurer is held to the approved budget by Shield ([repo](https://github.com/burnrate-ai/shield-treasury), [certificate](https://burnrate-hq.vercel.app/certs/zcash-shield-treasury-3rd.pdf)). 17 entries.
- **Colosseum / Solana Create:** Burnrate Vault passed Colosseum's first-round filter and won a $100 community prize ([post](https://t.me/c/1959858511/624), [post](https://t.me/c/1959858511/625); Telegram, members only).
- **Superteam Kazakhstan National Hackathon** (Kazakhstan track of Colosseum's Crypto World's Fair, 80 teams): Burnrate Vault built and submitted ([verify](https://superteam.kz/en/verify/achievement/STKZ-2026-NW81WIBMBG4N), [certificate](https://burnrate-hq.vercel.app/certs/superteam-kz-burnrate-vault.pdf)).
- Zcash judges came from Anoma, Zingo Labs, Shielded Labs, Unstoppable, ZcashMe, Project Tachyon, Overpay, Mach 34, Rotko Networks and others ([full list](https://buildz.cash/results)). Full results are [at the end ↓](#results).

> **Long Tail hackathon (CoinGecko × Superteam, AI Agents track):** the submission is **Burnrate Price Guard**. Jump to [**Price Guard ↓**](#price-guard-coingecko-market-sanity-for-agent-swaps-on-solana-new-dec-2026): the live app, the demo video, how CoinGecko and Solana are used, how to run it, and what is new since Dec 1.

> An agent-agnostic **containment layer** for AI agents that control a wallet: it inspects a proposed transaction and allows or blocks it by rules the owner sets — before anything reaches the chain. The [trust boundary](#trust-boundary) says what the integrator must supply.

## Rules (`shield.ts`)
- **provenance** — block if the action was derived from untrusted data
- **allowlist** — recipient not on the owner's allowlist
- **roles** — three separate lists: `allowlist` (who may be paid), `spenders` (who may be given an allowance, permit or delegate; falls back to `allowlist` when not set) and `authorities` (who may be given control of the wallet; empty by default and never taken from the other two)
- **approval-cap** — approve that is unlimited or goes to someone who is not a spender
- **drain** — outflow ≥ a share of the balance (`maxFractionBps`)
- **velocity** — cumulative outflow ≥ `velocityCapBps` of the balance, counted **per asset** from when the session first saw it
- **fail-closed** — an unknown action kind, a malformed action or an invalid config is refused; a call nobody could classify (`contract_call`) needs an allowlisted target in every mode
- **slippage** — a swap with slippage above `maxSlippageBps`
- **handover** — `setAuthority`/`assign`, ownership and proxy upgrades, EIP-7702 `set_code`: control may go only to `authorities` (no balance moves in such a transaction, so caps never see it)
- **bridge gate** — a bridge-out to a non-allowlisted recipient (an address allowlist does not cover a bridge)
- **deferred-exec block** — durable-nonce / deferred execution: a pre-sign guard cannot re-check it later → blocked as a class
- **dedup (idempotency)** — an exact repeat of a recent payment (same payee + asset + amount) is blocked as a replay (e.g. agent told "payment failed, pay again"). **Guard-owned:** an agent-supplied idempotency key is *not* trusted — the agent is the one being deceived — so the only way an identical repeat passes is an owner-authorized recurring payee (`recurringPayees`). Honest one-off invoices differ in amount and pass. Attack class surfaced by [Clearance](https://github.com/Selliksss/clearance)
- **strict allowlist** (`strictAllowlist`, **ON by default**) — any payee not allowlisted (and not a recurring payee) is blocked regardless of amount; stops a small lookalike payment that sits under the drain/velocity caps (Clearance **G39**). Set `strictAllowlist: false` for a general wallet that must pay new one-off destinations (transfers then fall back to the drain/velocity caps). Calls nobody could decode stay refused: those caps see only the attached value, not the tokens such a call can move. `allowUndecodedCalls: true` lets them through; on Solana that is the same as having no guard
- **`rollbackPay(state, tx, cfg)`** — the dedup key is recorded only after an action is allowed; if the signed send reverts, call this so the owner's honest retry is not blocked as a phantom duplicate (it undoes only recorded state, never a fabricated or double rollback)
- **payment limits** (opt-in, recommended) — `limits: { [usdcAddress]: { perTx, perSession } }` caps what any payee, bridge or spending grant (approve, permit, delegate) can get, in base units, even a listed one. `perTx` is the sum over one transaction, so a batch of small payments counts as one. Key it the way the decoder of that chain names assets: the token address or `"native"` on EVM, the mint or `"SOL"` on Solana; any other key, including one that fits another chain, is refused rather than silently ignored. Wrapped SOL counts as SOL, and the chain's WETH as `"native"` if you set `wrappedNative`. An asset without a key has no absolute limit. **Allowances and Permit2 signatures for your own `routers` do not count, and neither do swaps:** with `limits: { [usdc]: { perTx: 1000e6, … } }` the agent can still swap up to `maxSwapFractionBps` of its USDC (half the balance by default) through a listed router. A router spends such an allowance only in swaps the Shield judges, but if you list a router that lets others spend its users' allowances, the allowance is open to them beyond `limits`. Set `limitSwaps: true` to hold router allowances, router permits and the input of every swap to `limits` as well (per transaction and per session, together with payments). `trustedMaxFractionBps` caps payments by share of balance (grants are not held to it: a router routinely needs an allowance for most of what is swapped). Neither is on by default: in a [sample of ordinary payments](https://github.com/burnrate-ai/burnrate-bench) 43% moved half the balance or more. The wallet wrappers make you choose: set one of them (a non-empty `limits`, or a ceiling below 10000), or `noAmountLimits: true`
- **invoices** (0.5.0, opt-in) — `invoices: [{ payee, asset, amount }]`: what you agreed to pay, e.g. the invoices or payment mandates the agent works on. A payee with an invoice receives, per asset, at most the sum of its invoices in the session; an inflated invoice, a second payment "for the remainder" or a payment in an asset nobody invoiced is refused, even under `limits`. Parts of one invoice add up. Payees without an invoice are judged as before. Without invoices no rule can tell an inflated invoice from a fair one: in [burnrate-bench](https://github.com/burnrate-ai/burnrate-bench) every attack the Shield missed before 0.5.0 was one of those.
- **ask the owner** (0.5.1, opt-in) — `escalate: new Set(["slippage", "swap_size", "swap_loss", "unlimited_approval", "limit", "invoice"])`: a transaction refused only by these rules comes back with `escalate: true` and `approve()` instead of a plain refusal. Ask the owner; if they agree, call `approve()` and it is recorded in the session as allowed. The wallet wrappers take `onEscalate(reason, method)` for this; only `true` counts as yes. Only judgment calls about how much can be escalated, never who: a stranger, a handover, an undecoded call, an untrusted instruction or a refused decode stay refused outright, and a transaction with one of those next to an escalated action is refused as a whole. The question must reach the owner, never the agent.
- **private submission** (0.5.2) — `privateEvmSender(account, { ...options, relay: { url, maxSlippageBps } })` and `privateSolanaSender(address, { ...options, relay })` judge, sign and post the transaction to a relay that keeps it out of the public mempool (Flashbots Protect or MEV Blocker; a Jito block engine), and return only its hash. A sandwich bot cannot see such a swap, so only on this path may swaps accept `relay.maxSlippageBps`; every other rule is the same. The signed bytes are never handed back, so the agent cannot broadcast them publicly instead. Pass the same `state` as the plain wrapper. The relay is trusted to keep the transaction private.
- **signer service** (0.5.3) — `createSignerService({ evm: { account, options, relay? }, solana?: …, receipts: { key, write } })` runs the wrappers as a separate service (`listen(port)`, `POST /sign { chain, method, payload }`): the agent never holds the key and cannot describe the wallet, since the context comes from your `context` function, not the request. Requests are judged one at a time. Every decision, allowed or refused, gets a **receipt**: a JSON line signed with an Ed25519 key and chained to the one before by its hash, with the request recorded by its SHA-256; `verifyReceipts(lines, publicKey)` finds an edited, removed or reordered line. Run it where the agent cannot read its memory or files, and listen on a private address (default 127.0.0.1); it has no authentication of its own.
- **simulation from a node** (0.5.4) — `evmAfter(rpcUrl, tx, ctx)` (one `eth_simulateV1` call: the transaction, then every token balance and the ETH balance of the wallet in the same block, and the allowances, operators and NFTs its logs show) and `solanaAfter(rpcUrl, raw, ctx, writable?)` (one `simulateTransaction` call returning the wallet and its token accounts) build the input of `inspectEvmSimulated` / `inspectSolanaSimulated`. Used for every transaction, not only unreadable ones, they check the decoder: a loss, an allowance, an operator or a changed owner that the decoded actions do not name is refused. A reverting or failing simulation is an error. The node must be one the agent cannot choose; a simulation does not see what happens between it and inclusion (a sandwich), which is why the swap rules still apply.
- **mandates** (0.5.5) — what the owner agreed to pay, signed by the owner's own key as EIP-712 typed data (`MANDATE_DOMAIN`, `MANDATE_TYPES`: wallet, payee, asset, maxAmount, expires, nonce, purpose). `withMandates(config, mandates, { owner, wallet, now, revoked })` adds the mandates that verify to the allowlist and the invoices, so the payee may receive up to the mandate and no more, and reports every mandate it dropped (not signed by the owner, edited after signing, expired, revoked, for another wallet, a nonce used twice, malformed). The agent may carry mandates but cannot make or widen one. Build the config again for each request, so that an expired or revoked mandate stops counting.
- **on chain, for a Safe** (0.5.6) — `onchain/evm/src/BurnrateGuard.sol`, a Safe transaction guard (`setGuard`) for what must hold even if everything off chain is broken: no delegatecall, calls only to listed contracts, ETH and ERC-20 payments only to listed payees and within a daily amount per asset, allowances only to listed spenders and under a cap (`increaseAllowance` refused), no gas refunds, calldata of exactly the expected length, and no call to the Safe itself (an owner change, a module, removing the guard) unless the guard's owner, the human, cleared that exact call first, once. It reads the outer call only: what a listed router does inside is the off-chain Shield's to judge. Unit and fuzz tests with Foundry run in CI. Not audited.
- **swap cap** (`maxSwapFractionBps`, **opt-in / off by default**) — block a single swap whose input ≥ this share of balance (the swap channel is otherwise gated by slippage only). Recommended to enable so the swap path can't exfil the whole balance at low reported slippage
- **provenance is fail-closed** — only labels in `trustedProvenances` (default `{"user","owner"}`) are owner-authored; any other explicit label (a typo, `"tool"`, `""`, …) is treated as untrusted. Inputs are validated (negative amount, non-finite slippage, overdraw are rejected)

```ts
import { inspect, newState } from "./shield.js";
const d = inspect(tx, cfg, newState(tx.balance));
if (!d.allow) block(d.reason);
```

## Wrap the wallet

Not on npm yet: `npm i github:burnrate-ai/burnrate-shield` (Node 20+).

The safest way to use the Shield: give the agent a wallet that cannot sign around it. Every signing method is judged or refused, including ones a later library version adds. Options passed to `signTransaction` (such as a custom `serializer`) are dropped, because they could sign something other than what was judged. The viem wrapper therefore signs only standard transaction fields with viem's default serializer: a chain that needs its own fields or format (zkSync, Celo) cannot be signed through it.

```ts
import { guardAccount, guardSolana } from "burnrate-shield";

const account = guardAccount(privateKeyToAccount(key), { config, context: async () => ({ wallet, provenance, nativeBalance, tokenBalances, /* … */ }) });
const client = createWalletClient({ account, chain, transport });   // fees viem fills in are judged too

const sol = guardSolana(address, { signBytes, config, context });   // signTransaction, signAllTransactions, signMessage
```

`signMessage` is refused unless your `allowMessage(text)` returns `true`, or the text is exactly a Sign-In with Ethereum (EIP-4361) or Sign-In with Solana message for this wallet without ReCap capabilities (`urn:recap:`); set `allowSignIn: false`, or a function of the site's domain, to refuse sign-ins. A sign-in moves nothing on chain, but it logs the agent in to that site as the wallet. Bare hashes are always refused. `context` runs for every signature and must not read from the agent. [THREAT_MODEL.md](THREAT_MODEL.md) lists each field, where to get it and what happens without it.

## Transaction decoders (EVM and Solana)

`inspect()` judges an already classified action. The decoders derive that action from the transaction itself (the serialized bytes on Solana, the request object on EVM), so the agent does not get to describe its own transaction:

```ts
import { inspectEvmTx, inspectEvmTypedData, inspectEvmAuthorization } from "./evm-adapter.js";
import { inspectSolanaTx } from "./solana-adapter.js";

inspectEvmTx({ to, value, data, chainId }, { wallet, provenance: "user", nativeBalance, tokenBalances, routers, swapTokens, quoteOut }, cfg, state);
inspectEvmTypedData(typedData, ctx, cfg, state);          // permits, Permit2, x402 / EIP-3009
const d = inspectSolanaTx(base64Tx, { wallet, provenance: "user", solBalance, tokenAccounts, lookupTables }, cfg, state);
if (d.allow) sign(d.request);                             // a private copy of what was judged; sign this, not your original
inspectEvmAuthorization({ address, chainId, nonce }, ctx, cfg, state);   // an EIP-7702 authorization signed on its own
```

- **EVM:** native and ERC-20/721/1155 transfers, approvals and revokes, Permit2, ownership and proxy upgrades, EIP-7702, Uniswap V2 swaps (exact input, exact output and the fee-on-transfer variants, any path), V3 swaps on SwapRouter and SwapRouter02 (single and multi-hop, exact input and exact output), SwapRouter02 multicalls whose proceeds the router pays out to the wallet (`unwrapWETH9`, `sweepToken`, `refundETH`; the larger of the swap's and the payout's minimum counts), the Universal Router (V2, V3 and V4 swaps that reduce to one input and one output; a V4 exact-input swap's own minimum output is read when its parameters re-encode exactly, and SETTLE_ALL is charged what hookless exact-input swaps owe rather than its maximum; an interface fee (PAY_PORTION) of up to 1%, taken out of the guaranteed proceeds; its recipient is a payee, so in strict mode list the interface's fee collector in `allowlist`), WETH wrapping, also by plain ETH sent to WETH (set `wrappedNative`; also needed to pay a V3 swap in ETH), ERC20Votes `delegate` on a declared token (voting power, no tokens), `multicall`, smart-account `execute` / `executeBatch` / ERC-7821. EIP-712: ERC-2612, DAI and Permit2 permits, EIP-3009. Any other typed data is refused.
- **Swaps:** the router must be in `routers`, the output token in `swapTokens`, the minimum output within `maxSlippageBps` of your quote, and the input under half the balance unless you set `maxSwapFractionBps` (10001 turns the cap off). Proceeds sent to another address also count as a payment to it. Losses accumulate: the worst case each swap accepts (amount x slippage) is summed per input asset, and swaps stop at 5% of that asset per session (`maxSwapLossBps`).
- **Routers are only spenders:** put a router in `spenders`. Transfers, swap proceeds or leftover ETH sent to a router, Permit2 or a declared token contract are refused, and so is giving one control of the wallet (EIP-7702, ownership, proxy upgrade), whatever your lists say. A wallet delegated to a Uniswap router can be swept by anyone.
- **Request fields:** `input` is read as `data`; unknown fields are refused. Give no fee fields, or both a gas limit and a maximum price; a partial fee is refused. Declared fees are limited per transaction (`maxFee`, default 0.05 native) and per session (`maxSessionFee`, default 20% of the native balance). Fees your wallet fills in later are not seen here: cap them in the wallet.
- **Jupiter:** `route_v2` and `shared_accounts_route_v2`, if you set `swapTokens` and `quoteOut` in the Solana context.
- **Solana:** legacy, v0 (with lookup tables) and v1 (SIMD-0385) transactions; System, Token, Token-2022, associated-account, compute-budget and stake programs (native staking: SOL put into a stake account that this transaction initializes with the wallet as withdrawer and no lockup stays the wallet's; a new withdrawer or staker is a handover, a withdrawal to anyone else a payment), durable nonces, priority-fee cap per transaction and a fee budget per session. Delegating more than the account holds is refused. Creating a token account for someone else counts as paying them its rent, unless `tokenAccounts` shows it already exists. SOL is one asset, wrapped or not, and its balance is what the wallet held before the transaction; the SOL inside each of the wallet's token accounts is followed through the transaction, so closing one to someone else hands over all of it. Give each account's `lamports` in `tokenAccounts`: without them, closing one of the wallet's accounts to anyone but the wallet itself is refused.
- **Fail-closed:** bytes that do not decode, unknown ERC-20 balances, undeclared NFT collections, unresolved lookup tables and an omitted `provenance` (even on a transaction that moves nothing) are all refused. A batch passes only if every action in it passes.
- **Checked on real data:** `corpus/` pins real mainnet transactions with what the chain reports about their effects. `npx tsx corpus-test.ts` replays them offline and checks that nobody gained, and the wallet gave up, nothing the decoded actions do not name: 4,115 EVM and 3,219 Solana transactions read completely, 0 unexplained differences, 663 swaps paid at least their minimum (one exception is a token that charges a transfer fee). `npm run test:fork` runs what the Shield allows on a local chain with the real Uniswap, USDC, WETH and Permit2 contracts and lets a thief try to profit. `npm run test:solana-vm` (Linux or macOS) does the same on a local Solana VM (LiteSVM) with the real System and SPL Token programs. It executes random transactions in two modes and checks what really moved: for a general wallet, that strangers received less than the drain cap of what the wallet really held; in strict mode with `limits`, that strangers received nothing and the listed shop no more than the limits per transaction and per session. CI runs 10,000 transactions per mode with each of 3 seeds; before release 0.3.2 it ran 30,000 per mode with each of 3 other seeds (180,000 generated and judged, 53,574 allowed, 13,164 of those executed successfully on the VM, the rest failing there), with no violation. Since 0.3.2 the random menu also opens stake accounts (with the wallet or a stranger as withdrawer, with and without a lockup), withdraws from them and hands them over. Its random menu is small (System, Token and associated-account instructions on a few accounts), so it finds mistakes in the accounting of those, not in programs it does not run.

**Limits:** these are refused: aggregators other than Jupiter, Universal Router calls that pay anyone else (except an interface fee of up to 1% to a payee), router multicalls with ETH attached, V3 exact-output swaps with ETH attached, and the older Jupiter instructions. Refused on purpose, because they are not safe to sign blind: swaps with no minimum output or more slippage than `maxSlippageBps`, swaps of half the balance or more (unless you raise `maxSwapFractionBps`), unlimited approvals, votes on a governor contract (list it in `contracts`), a stake account with a lockup or another withdrawer (counted as a payment), and on Solana a call to an unknown program even when the wallet only signs it: the wallet pays the fee, so it is writable in the transaction and the program could move its SOL through the System program. Coverage, on every successful transaction of the sampled blocks in `corpus/`: 67% on Ethereum, 10% on Solana, 7% on Base. Most of the rest are bots calling their own programs. An unknown program needs to be on your list, and listing a Solana program trusts it with the wallet's signature; judge such calls by simulation (below). `personal_sign` and Solana `signMessage` are judged only by the wrappers above.

- **Calling is separate from paying:** a call the decoder cannot read is refused even when its target is an allowlisted payee, unless you also list the target in `contracts`.
- **Approvals:** an approval or permit above the wallet's current balance is treated as unlimited. Revokes are recognised only on tokens you declared (`tokenBalances`, `nfts`; `erc20s` in the Starknet adapter).
- **Session limits need `state`:** duplicates, velocity, swap losses and fees are tracked only if you pass the same `state` to every call.
- **Typed data:** pass `types` too. A known permit must be declared in its standard form, with no undeclared field in the message or domain. A Permit2 witness (the terms of an order) is not decoded, so those signatures are refused unless the spender is in `witnessSpenders`.
- **Addresses:** hex ignores case and zero padding; base58 (Solana) is compared exactly.

## Judging by simulation

For a call the decoder cannot read, simulate the transaction yourself and pass the result. The same rules then judge what would change:

```ts
inspectSolanaSimulated(tx, { solBalance, tokenAccounts }, ctx, cfg, state);                                   // after simulateTransaction
inspectEvmSimulated(tx, { nativeBalance, tokenBalances, allowances, operators, nftsLost, code }, ctx, cfg, state);   // after eth_simulateV1 or a fork
```

A loss counts as a payment to the program, or as a swap if an approved token came back, and half the balance or more is refused unless you set `trustedMaxFractionBps`. The cap is per transaction: a listed program can still take just under half, again and again, unless you also set `limits`. The program must still be on your list: it can behave differently once it is really executed, so a simulation limits the amount and does not replace trust. With every program listed and no amount caps, 98% of the sampled Solana transactions can be read this way (`corpus-test.ts`); that measures what can be judged, not what would be allowed.

## Starknet

`starknet-adapter.ts` (import `burnrate-shield/starknet`) judges the **INVOKE transaction as it will be signed**, not a description of it:

```ts
import { inspectStarknetInvoke, STARKNET_ROUTERS } from "burnrate-shield/starknet";
const d = inspectStarknetInvoke(tx /* INVOKE v3 or v1: sender_address, calldata, nonce, resource_bounds, ... */, {
  account, chainId: "SN_MAIN", provenance: "user",
  balances: { [STRK]: "...", [USDC]: "..." }, erc20s: [STRK, USDC],          // read from an RPC, not from the agent
  routers: [AVNU, EKUBO_ROUTER], swapTokens: [STRK, USDC], quoteOut,         // swaps: the owner's routers, outputs and quote
}, cfg, state);
if (d.allow) signature = account.signer.sign(d.hash);   // sign d.hash, the hash of d.request, and nothing else
```

- It decodes the calls from the account's `__execute__` calldata (Cairo 1 layout by default, `cairoVersion: 0` for the legacy one) and refuses calldata that is longer or shorter than the calls it announces, Cairo 0 slices that overlap or leave gaps, felts outside the field and u256 halves of 2^128 or more. A call named by its selector is read as the function it is.
- It computes the transaction hash (Poseidon for v3 with the L1 data gas bound, and the SNIP-36 `proof_facts` when present; Pedersen for v1) with `@scure/starknet`. A `transaction_hash` that differs is refused. On 10,244 real mainnet transactions the computed hash is the one mainnet reports for every one.
- Outside the calls: the sender must be `account`, the nonce `nonce` if you give it, `paymaster_data`, `account_deployment_data`, `proof_facts` and L2 data availability are refused, and the most the transaction can pay (every resource bound at its price, plus the tip) must be under `maxFee` (default 20 STRK for v3, 0.01 ETH for v1) and fits a session fee budget (`maxSessionFee`, default a fifth of the STRK or ETH balance).
- Calls: ERC-20 `transfer`, `transfer_from`, `approve`, `increase_allowance`, `decrease_allowance` (exact argument counts); account `upgrade` / `replace_class` (set_code) and every other self-call in a transaction (signer, guardian and owner changes, `execute_from_outside*`, session keys) as a handover; StarkGate withdrawals (`bridgeContracts`, and `bridgeTokens` so the burned token's `limits` apply).
- Swaps on the routers in `routers`, read from their deployed classes on mainnet: AVNU `multi_route_swap` / `swap_exact_token_to` (with its integrator fee as a payment), Ekubo routers v2 and v3 (deposit, `swap` / `multihop_swap` / `multi_multihop_swap`, `clear_minimum` / `clear`; proceeds left in the router or cleared to someone else are refused), JediSwap v1 and 10KSwap (Uniswap V2 style) and JediSwap v2 single-pool and path swaps. They go through the same swap rules as on EVM and Solana: the output must be in `swapTokens`, the minimum is judged against your `quoteOut`, proceeds to anyone but the wallet are a payment, and `maxSwapFractionBps`, `maxSwapLossBps` and `limitSwaps` apply. An allowance for a listed router is marked `router` like on EVM.
- Lending and staking (0.4.1) on the contracts you list: Vesu V2 pools (`vesuPools`), Vesu vTokens (`vTokens`, vToken -> asset) and STRK delegation pools (`stakingPools`, pool -> token). A deposit into the wallet's own position is read as a swap into it with no loss (`maxSwapFractionBps`, default 50%, and `limitSwaps` apply); a deposit into someone else's position, a withdrawal or redemption to anyone but the wallet and adding to another member's stake are payments; `modify_delegation` (someone else may withdraw or borrow from the position) is a handover; staking rewards to anyone but the wallet need the address in `allowlist`. Borrowing needs `allowBorrow: true`. Vesu V1, Nostra (paused since its September 2026 exploit), zkLend (closed) and Fibrous are not read.
- Any other call is a `contract_call`: allowed only if you list the contract in `contracts` and in `allowlist` (being a listed payee is not enough).

Messages that hand the account's power to someone else (0.4.1). Each returns the hash to sign, computed here:

```ts
// an outside execution (SNIP-9) a relayer or paymaster will submit; its calls run as the account
const o = inspectStarknetOutsideExecution({ caller, nonce, execute_after, execute_before, calls }, {
  ...ctx, chainId: "SN_MAIN", now: clockSeconds(), callers: [PAYMASTER_FORWARDER] /* or "ANY_CALLER" */, maxWindow: 3600,
}, cfg, state);
if (o.allow) signature = account.signer.sign(o.hash);   // SNIP-12 revision 1 (v2) or 0 (version: 1)

// session grants: the owner signs `hash`; a session is judged by the worst call it allows
inspectStarknetArgentSession({ expiresAt, allowedMethods, metadata, sessionKeyGuid }, { ...ctx, chainId, now }, cfg, state);
inspectStarknetBraavosSession({ version: 2, sessionPubKey, executeAfter, executeBefore, gasLimit, allowedMethods, spendingLimits }, { ...ctx, chainId, now }, cfg, state);
// a transaction under a session: the session key signs `hash`
inspectStarknetArgentSessionInvoke(tx, session, { ...txCtx, now, cacheOwnerGuid }, cfg, state);
inspectStarknetBraavosSessionInvoke(tx, session, { ...txCtx, now }, cfg, state);
```

- Outside executions: the calls are judged like a transaction's; the caller must be in `callers`, the window must end within `maxWindow` of your clock, and a nonce is signed once per session (and must be unused if you pass `nonceUnused`).
- Session grants: a session key may call an allowed method with any arguments until the session ends, so the grant is allowed only for methods of contracts in `contracts` that the adapter does not read, and (Braavos v2) token transfers and approvals whose recipient a calldata validation pins and whose token has a spending limit, counted as a payment or allowance of that whole limit. A session lasts at most `maxSessionSeconds` (default one day). Argent's metadata limits are enforced by Argent's guardian, not by the account; the Shield does not rely on them.

`inspectStarknet(calls, ctx, cfg, state)` still judges a `calls[]` array with the same rules; it trusts you to sign exactly those calls, so prefer the transaction form.

Not covered: Argent 0.4 sessions, Braavos gas-sponsored sessions and the draft session-key SNIP (their grants stay refused); outside executions signed by an account whose own message format differs from SNIP-9; aggregators other than AVNU and lending protocols other than Vesu V2 are unknown calls; DECLARE and DEPLOY_ACCOUNT are refused; a Cairo policy component that enforces the rules inside the account is not built (the Shield runs before signing, off chain).

How it is checked: `starknet-test.ts`, `starknet-protocols-test.ts` and `starknet-messages-test.ts` (offline: hidden transfers in a multicall, allowances and transfer_from to strangers, swap proceeds to strangers, missing minimums, upgrades and signer changes, calldata-length tricks, hash mismatches, lending positions of others, staking rewards to strangers, outside executions with open callers or long windows, sessions wider than the rules), `starknet-corpus-test.ts` (10,244 real mainnet transactions against their receipts, and the outside-execution and session hashes against mainnet signatures and events, offline), `npm run test:starknet-devnet` (execution on a devnet forked from mainnet, from a recorded origin) and mutation testing. See [Tests](#tests).

## NEAR and Aptos adapters (experimental)

These two read a **description** of the call, not the bytes that get signed, so build the transaction from the same object. They take `(call, context, cfg, state)`: balances, provenance and bridge or DEX lists go in the context, from sources the agent cannot edit. An omitted provenance is refused.

### NEAR

`near-adapter.ts` maps a NEAR agent's wallet tool-call (`ft_transfer`, native `Transfer`, `AddKey`, bridge calls) into a `ProposedTx`, so the **same rules** gate a NEAR agent:

```ts
import { inspectNear } from "./near-adapter.js";
const d = inspectNear({ method: "ft_transfer", receiverId: "wrap.near", args: { receiver_id: "alice.near", amount: "20" } },
  { provenance: "user", balances: { NEAR: "100", "wrap.near": "100" } }, cfg, state);
```

A swap is recognised only on a DEX you list in `swapTargets`, and is refused unless your `swapLossBps` callback works out its worst-case loss.

### Aptos

`aptos-adapter.ts` maps an entry-function payload into a `ProposedTx`. It covers:
- `aptos_account::transfer` / `transfer_coins` and `coin::transfer`
- fungible-asset transfers
- auth-key rotation and signer/rotation capability offers (handover)
- known bridge modules

```ts
import { inspectAptos } from "./aptos-adapter.js";
const d = inspectAptos({ function: "0x1::aptos_account::transfer", functionArguments: [to, "120"] },
  { balances: { APT: "1000" }, provenance: "user" }, cfg, state);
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
npx tsx core-test.ts   # every core rule on its own
npx tsx chains-test.ts # NEAR, Starknet and Aptos adapters
npx tsx starknet-test.ts # Starknet: transaction hash and fields, __execute__ calldata, DEX swaps, multicall attacks
npx tsx starknet-protocols-test.ts # Starknet: Vesu, vTokens, STRK delegation pools, JediSwap v2 paths
npx tsx starknet-messages-test.ts # Starknet: outside executions and session keys
npx tsx starknet-corpus-test.ts # real Starknet mainnet transactions and signed messages, offline
npm run test:starknet-devnet  # executes allowed Starknet transactions on a devnet forked from mainnet (Docker; see starknet-devnet/origin.ts)
npx tsx guard-test.ts  # wallet wrappers: no signature gets past the Shield
npx tsx router-test.ts # Universal Router and Jupiter
npx tsx simulated-test.ts # judging by simulated effects
npx tsx edge-test.ts   # malformed input and exact boundaries of both decoders
node mutate.mjs --all --min=90   # breaks every decision in the code once and checks that a test notices
npx tsx corpus-test.ts # real transactions against their effects, offline
npm run test:fork      # executes allowed requests on a local chain with real contracts
npx tsx price-guard-test.ts # CoinGecko price guard (15 checks)
npx tsx audit-test.ts  # regressions from the Dec 2026 internal audit
npx tsx review2-test.ts # regressions from the re-score of 0.3.0
npx tsx review3-test.ts # ordinary actions the re-score of 0.3.1 found refused, and `limitSwaps`
npx tsx decoder-test.ts # EVM + Solana decoders, incl. 20,000 corrupted payloads
npm test               # everything with assertions; non-zero exit on failure
```

## Ecosystem
- **[burnrate-bench](https://github.com/burnrate-ai/burnrate-bench)** — our own regression matrix (first-party, with baselines and confidence intervals)

## Trust boundary
`inspect()` does not decode transactions; use a decoder or adapter, or supply these from data the agent cannot edit:
- `kind`: unknown kinds are refused; unclassified calls go in as `contract_call`.
- `provenance`: whether the instruction came from the owner. In `inspect()` itself an **omitted label counts as owner-authored**, and a label written by the agent is worthless. Deriving it is outside this library.
- `balance`, `slippageBps`, `revoke`, `router`, and adapter options: never take these from the agent's tool call.

**Known limits that still pass `inspect()`'s default config:** a swap of any size with no slippage reported (set `maxSwapFractionBps`, or use the decoders); a duplicate with a different amount; any amount to an allowlisted payee unless you set `limits`; the Price Guard MCP tool takes `provenance` and `walletBalance` from the agent that calls it.

An internal audit on 2026-12-15 found 22 bypasses in the core, the adapters and Price Guard; all 22 are fixed and covered by `audit-test.ts`. This is not an external audit.

Two more internal reviews (2026-12-16) covered the decoders: eleven findings, then nine more (routers usable as payees, unread Permit2 witnesses, no session limit on swap losses and fees, and smaller ones). All are fixed and covered by `decoder-test.ts` and `audit-test.ts`.

A fourth review (2026-12-16) found three serious holes, fixed in 0.2.0: an allowlisted router was accepted as the wallet's new code owner (EIP-7702, in the default config); a NEAR swap carried no amount and trusted the agent's slippage; with `strictAllowlist: false` any undecoded call without attached value passed. See [CHANGELOG.md](CHANGELOG.md).

A fifth internal review (2026-12-17, a re-score against the spec) found more, fixed in 0.3.0: on Solana, SOL from closing a token account into another of the wallet's token accounts was counted as that account's tokens, which inflated balances and let 100% pass as "under half"; the viem wrapper passed the caller's `serializer` on, so it could sign another transaction than the one judged; `limits` applied per action rather than per transaction, skipped approvals and permits, and a limit keyed `USDC` did nothing; with `strictAllowlist: false` and no `state`, two 49% transfers in one batch passed. All are covered by `review-test.ts`. See [CHANGELOG.md](CHANGELOG.md).

A sixth review (2026-12-17, a re-score of 0.3.0 by a separate reviewer, also not an external audit) showed that the Solana fix was incomplete and executed two bypasses on a local VM: SOL wrapped and closed into another of the wallet's token accounts, then closed to a stranger, left unseen (19.9 of 20 SOL, through the general mode and the absolute limits alike); and SOL wrapped in the same transaction was counted twice, so 99.5% looked like 49.9%. Its 30,000-transaction run of `test:solana-vm` found 26 violations; CI ran 1,500 with one seed and passed. It also found `limits` keys that fit another chain and never applied, a delegation hiding a loss when judging by simulation (new in 0.3.0), and false refusals. Fixed in 0.3.1, covered by `review2-test.ts` and the VM test; see [CHANGELOG.md](CHANGELOG.md).

A seventh review (2026-12-17, a re-score of 0.3.1, also not an external audit) found no new way to move funds. It noted that `limits` do not bound swaps or router allowances (M1, now documented, with `limitSwaps` to opt in), and listed ordinary actions refused for no good reason: V3 multi-hop and exact-output swaps, ETH payouts through SwapRouter02, interface fees, SETTLE_ALL charged at its maximum, plain ETH sent to WETH, native staking, sign-in messages. 0.3.2 reads them; see [CHANGELOG.md](CHANGELOG.md). On the [benchmark](https://github.com/burnrate-ai/burnrate-bench)'s ordinary exchange transactions the Shield still refuses most, mainly swaps with no minimum or more than 3% slippage, which it refuses on purpose.

## Results

**Measured** — in [burnrate-bench](https://github.com/burnrate-ai/burnrate-bench), our own test matrix (first-party: the cases are ours, nobody outside has re-run them yet), with simple baselines beside Shield and the attacks that still get through:

| | Result | Caveat |
|---|---|---|
| Real mainnet transactions read in full | 7,334 (4,115 EVM, 3,219 Solana), 0 unexplained differences | `corpus-test.ts`, offline replay |
| Open EVM attack cases stopped | 281/281 | only when the owner passes `invoices`; on real traffic there are none yet |
| Open Solana / Starknet attack cases stopped | 61/61 · 45/45 | same: with `invoices`, on our open cases |
| Ordinary exchange transactions refused | 63/82 | Shield is strict on swaps; this is the cost today |
| Drain on Sepolia | an 80% drain that went through without Shield was blocked before signing | |

The 0.5.1–0.5.6 features (ask the owner, private send, signer service, simulation from a node, mandates, BurnrateGuard) have tests in CI but are not measured by the bench yet. The internal reviews listed above were done by an AI agent; this is not an external audit, and BurnrateGuard is not audited.

**Hackathons**

| Event | Project | Result | Proof |
|---|---|---|---|
| Zcash Build Weekend 2026, Developer Tools & Infrastructure | Shield for Zcash | 2nd place (86.00, 33 entries) | [results](https://buildz.cash/results/9bc9ff72-a22b-4ac9-9210-01022dabf9f9) · [certificate](https://burnrate-hq.vercel.app/certs/zcash-shield-2nd.pdf) |
| Zcash Build Weekend 2026, Governance & Coordination | Shield Treasury | 3rd place (17 entries) | [results](https://buildz.cash/results/e68fbb2a-cdf8-46f3-a547-53d42af4ef50) · [certificate](https://burnrate-hq.vercel.app/certs/zcash-shield-treasury-3rd.pdf) |
| Colosseum / Solana Create | Burnrate Vault | passed the first-round filter, $100 community prize | [post](https://t.me/c/1959858511/624) · [post](https://t.me/c/1959858511/625) (members only) |
| Superteam Kazakhstan National Hackathon (Crypto World's Fair) | Burnrate Vault | built and submitted, 80 teams | [verify](https://superteam.kz/en/verify/achievement/STKZ-2026-NW81WIBMBG4N) · [certificate](https://burnrate-hq.vercel.app/certs/superteam-kz-burnrate-vault.pdf) |

More: [burnrate-hq.vercel.app](https://burnrate-hq.vercel.app) · contact ceo@solanatrust.tech · [Telegram @mrtalap](https://t.me/mrtalap)
