# Changelog

## Unreleased

- Fixed: session counters lost while the owner was being asked (`escalate`, since 0.5.1). `approve()` recorded a copy of the session taken before the question, so everything signed while the owner was deciding dropped out of the session limits, invoices, fee budget and duplicate check. Measured: 5.5 ETH signed, 3 counted. It now judges again on the current session and throws `ShieldRefusal`, recording nothing, if the result is a refusal or a question the owner was not asked. Call `approve()` before signing and do not sign if it throws. On Starknet it also refuses an outside execution whose nonce was signed meanwhile.
- Fixed: the same in `guardSolana`, which also signs the bytes it first judged even if the caller changes them during the question. If the session changed the question, the owner is asked again. `createSignerService` was not affected: it takes one request at a time.
- Changed: a transaction over several limits gives all of them as the reason, not only the first. An owner asked about a payment over `perTx` now also sees that it exceeds `perSession`.

## 0.5.6 (2026-12-28)

- New: `onchain/evm/src/BurnrateGuard.sol`, a Safe transaction guard that enforces on chain the limits that must survive a compromise of everything off chain: Call only (no delegatecall), listed targets, ETH and ERC-20 `transfer` / `transferFrom` from the Safe only to listed payees and within a daily limit per asset (an asset without a limit cannot be paid out), `approve` only to listed spenders and up to a cap per token (revoking is always allowed, `increaseAllowance` is refused because repeated it passes any cap), `gasPrice` 0 (no refund to a relayer), calldata of exactly the expected length (no hidden second meaning, dirty addresses revert), and calls to the Safe itself only when the guard's owner cleared that exact calldata, once. 28 Foundry tests including a fuzz test of the daily limit, in a new CI job. Not audited; the npm package is unchanged.

## 0.5.5 (2026-12-28)

- New: mandates (`mandates.ts`). The owner signs, with their own key, an EIP-712 message per mandate: the wallet, one payee, one asset, the most it may receive, an expiry, a nonce and a purpose. `withMandates` turns those that verify into allowlist entries and invoices (0.5.0) and lists the ones it dropped with the reason. The agent cannot create or widen one: editing any field after signing breaks the signature. Payees and assets are named as the decoders name them, so one format serves every chain. Tests in `review8-test.ts`.

## 0.5.4 (2026-12-28)

- New: `evmAfter` and `solanaAfter` (`simulate-rpc.ts`), the simulation the integrator used to build by hand for `inspectEvmSimulated` / `inspectSolanaSimulated`, from one RPC call. EVM: `eth_simulateV1` with the transaction and, in the same block, `balanceOf` of every token in the context and the wallet's ETH balance read by a two-instruction helper set by a state override; allowances, operators and outgoing NFTs from the transaction's logs. Solana: `simulateTransaction` with the wallet, the known token accounts and any others the caller names, read from their data (SPL Token and Token-2022). A revert or failure is an error, so is a missing answer. With them every transaction can be checked against the decoder: a change the decoded actions do not explain is refused (tested with a token that takes more than its transfer says, a hidden allowance, a token account that changes hands). Tests in `review7-test.ts`, against a mocked node.

## 0.5.3 (2026-12-28)

- New: `createSignerService` (`signer-service.ts`), the wrappers as a service the agent talks to instead of holding a key. EVM `signTransaction`, `signTypedData` and, with a relay, `sendTransaction`; Solana `signTransaction` and, with a relay, `sendTransaction`. The context comes from the owner's `context` function; anything else in the request is ignored. One request at a time. Every decision writes a receipt: a JSON line signed with Ed25519, chained to the previous one by its SHA-256, recording the request by its hash and the decision with its reason. `verifyReceipts` reports the first edited, removed or reordered line. Over HTTP: `POST /sign`, 200 when signed, 403 when refused, 400 for a body that is not JSON, 413 above `maxBody`; it listens on 127.0.0.1 by default and has no authentication of its own. Tests in `review6-test.ts`.

## 0.5.2 (2026-12-28)

- New: `privateEvmSender` and `privateSolanaSender` (`private-send.ts`). They judge a transaction like the wrappers, sign it and post it to a private relay (`eth_sendRawTransaction`, or Solana `sendTransaction` in base64), returning only the hash: the caller never gets the signed bytes. On this path swaps may accept the relay's `maxSlippageBps`, because a sandwich bot does not see a transaction before it lands. Everything else is judged as before; the relay must be https; an error from the relay is an error. It addresses the ordinary trades refused for a slippage between 3% and the relay's limit (in burnrate-bench 18 of the 63 refused trades accept 3–100% less than the quote); swaps with no minimum at all (29) stay refused. Tests in `review5-test.ts` and `guard-test.ts`.

## 0.5.1 (2026-12-28)

- New, opt-in: `escalate`, a set of rules the owner would rather be asked about than have refuse: `slippage`, `swap_size`, `swap_loss`, `unlimited_approval` (for a listed spender), `limit` and `invoice`. A transaction refused only by those rules comes back with `escalate: true`, the request (and on Starknet the hash) and `approve()`; nothing is recorded in the session until `approve()` is called, once. A stranger, a handover, an undecoded call, an untrusted instruction or a failed decode are never escalated, and a transaction that has one of them next to an escalated action is refused as a whole. Any other rule name is a config error. `guardAccount` and `guardSolana` take `onEscalate(reason, method)`: only `true` signs. Decisions also name the escalatable `rule` that refused them. Without `escalate` nothing changes. Tests in `review5-test.ts`.
- Approvals, permits and SPL delegates for a listed spender that are refused for being unlimited are now a separate rule (`unlimited_approval`) from those for a stranger; the reason given is unchanged.

## 0.5.0 (2026-12-28)

- New, opt-in: `invoices: [{ payee, asset, amount }]`, what the owner agreed to pay. A payee with at least one invoice may receive, per asset, at most the sum of its invoices for that asset in the session (payments in one transaction add up, a refused transaction pays nothing off, `rollbackPay` gives the amount back). An inflated invoice, a second payment "for the remainder" and a payment in an asset nobody invoiced are refused, even within `limits`. Payees without an invoice are judged as before, so nothing changes for a config without `invoices`. An invoice of 0 or without a payee or asset is a config error. In burnrate-bench every attack the Shield missed (6 of 281 on EVM, and the invoice cases of the Solana and Starknet tracks) paid the right payee within the limit but more than was owed; no rule can tell that without the invoice. Tests in `review4-test.ts`.

## 0.4.3 (2026-12-28)

- Solana: SPL Token `InitializeAccount`, `InitializeAccount2` and `InitializeAccount3` were read as moving nothing, and the decoder kept the owner the context gave for the account. A transaction could close a token account the wallet knew, initialize it again for someone else, and then "move tokens between the wallet's own accounts" into it: the tokens went to the new owner and the Shield saw an internal move. The owner an initialize instruction sets is now followed, so what is sent into the account afterwards is a payment to that owner. Whether the token program lets a closed account be initialized again in the same transaction was not checked on a VM; the Shield no longer depends on it. A truncated initialize instruction is refused (it would fail on chain). Covered in `review4-test.ts` and `edge-test.ts`.

## 0.4.2 (2026-12-27)

Fixes from an audit of the EVM and Solana adapters (each reproduced first, then covered in `review4-test.ts`). Anything allowed before is still allowed except what is listed here.

- EVM, HIGH: inside a SwapRouter02 (or SwapRouter) `multicall`, `refundETH()` was read as paying the swap proceeds parked in the router as WETH to the wallet. On chain it sends only the router's ETH; the WETH stays in the router, where anyone can take it with `sweepToken`. A swap to `ADDRESS_THIS` followed by `refundETH()` was allowed at 0% slippage, so one session could empty a token balance in steps of the per-swap cap. `refundETH()` now settles nothing: proceeds left in the router are refused as before.
- EVM: in an `execute(bytes32,bytes)` batch, a call to `address(0)` was read as a call to the account itself (ERC-7821). ERC-7579 accounts use the same selector and call `address(0)`, which burns any value sent, outside every limit. Value sent to `address(0)` in such a batch is now refused.
- EVM: an ERC-20 `transfer` (or `transferFrom`) to the wallet itself is no longer refused as a payment to an unlisted payee; nothing leaves the wallet.
- Solana: a Jupiter platform fee was counted only as slippage. It goes to an integrator's account, so it is now also a payment of its share of the input to `jupiter-platform-fee`, which no allowlist matches: refused in strict mode, counted against the caps otherwise.

The audit found nothing else it could reproduce in the EVM adapter (ABI edge cases, Universal Router commands and V4 actions, permits, EIP-7702) and nothing in a code read of the Solana adapter. The mutation run for these files was left to CI. The corpus figures are unchanged.

- burnrate-bench has a Starknet track (2026-12-27, bench commit 6ca2b2d): 45 attacks and 22 ordinary sessions, written by us, executed on a devnet forked from mainnet at block 19,700,000 and judged by the wallet's loss. This build (2dc4a2a, unchanged) stops 43 of the 45 and refuses none of the 22; the two it misses are invoices inflated within the owner's limit, which no defence there can tell. The ordinary sessions use only calls the Shield reads, so the 0 does not carry to real Starknet traffic. No code changed.

## 0.4.1 (2026-12-19)

Starknet: the messages that hand an account's power to someone else (outside executions, session keys), lending and staking calls, and JediSwap v2 path swaps are now read and judged; the devnet test no longer needs a public RPC. Nothing that was allowed before is refused now. Not in this release (planned with the Starknet Foundation grant): a Cairo policy component inside the account and a Sepolia demo.

Added:

- `inspectStarknetOutsideExecution(request, ctx, cfg, state)`: judges an outside execution (SNIP-9 v2 `execute_from_outside_v2`, or v1 with `version: 1`) before the account signs it, and returns `hash`, the SNIP-12 message hash the account checks (revision 1 Poseidon for v2, revision 0 Pedersen for v1), and `request`, the frozen copy judged. Its calls are judged like a transaction's (a fee the calls pay the relayer is a payment to it). The caller must be in `callers` (`"ANY_CALLER"` only if listed there), the window must be open, non-empty and end within `maxWindow` (default 1 hour) of the integrator's `now`, the nonce must not be 0, unused by `nonceUnused` if given, and not already signed in this session. Checked on mainnet: the type hashes are the ones SNIP-9 prints, the v2 domain matches Argent's precomputed constant, and the hashes of 651 real outside executions (649 v2, 2 v1, from 6 Argent accounts) verify against their owners' signatures (`starknet-corpus-test.ts` re-checks the 650 that are a transaction's only call); on the devnet an OpenZeppelin account accepted the signatures over these hashes.
- Session keys. `inspectStarknetArgentSession(session, ctx, ...)` and `inspectStarknetBraavosSession(session, ctx, ...)` judge a session grant before the owner signs it and return the hash to sign. A session key can call an allowed method with any arguments until the session ends, so a grant is judged by the worst call it allows: a method of a contract in `contracts` that the adapter does not read (an undecoded call, allowlist required), or (Braavos v2 only) a token `transfer` / `approve` / `increase_allowance` whose recipient a calldata validation pins and whose token has an on-chain spending limit, judged as a payment or allowance of the whole limit to that address. Everything else is refused: the account itself, tokens without a pinned recipient and a limit, routers, bridges, lending and staking contracts, any function the adapter reads. The session must end within `maxSessionSeconds` (default one day); a Braavos gas limit must be under `maxSessionGas` (default 20 STRK) and counts against the fee budget. Argent's metadata (token limits, max fee) is enforced by Argent's guardian off chain, not by the account, so the Shield ignores it. `inspectStarknetArgentSessionInvoke` and `inspectStarknetBraavosSessionInvoke` judge a transaction sent under a session: the session must be the one given and still within the rules, every call a method it allows (Braavos: matched by its hint, with its calldata validations), and the calls are judged like any transaction; they return the hash the session key signs (Argent: poseidon(transaction hash, session hash, cache owner guid); Braavos: the transaction hash). Checked on mainnet: 6 Braavos `session_execute_v2` transactions give the session hash their `SessionStarted` event reports, with every allowed-method hash; for 8 Argent session transactions the session hash is what the owner and the guardian signed, poseidon(tx, session, cache) what the session key and the guardian signed, and each call's merkle proof leads to the session's root. Not covered: Argent 0.4 sessions (`cache_authorization` instead of the owner guid), Braavos gas-sponsored sessions (`execute_gas_sponsored_session_tx`, no use found on mainnet in 2.75 million blocks), and the draft session-key SNIP (Chipi Pay), whose deployed class could not be verified; their grants stay refused as account self-calls.
- Lending and staking, read from the deployed classes: Vesu V2 pools (`vesuPools`: `modify_position`, `modify_delegation`, `donate_to_reserve`), Vesu vTokens (`vTokens`: ERC-4626 `deposit`, `withdraw`, `redeem`), STRK delegation pools (`stakingPools`: enter, add, exit intent and action, claim, switch, change reward address). A deposit into the wallet's own position is read as a swap into it with no loss (so `maxSwapFractionBps`, default 50%, and `limitSwaps` apply); paying into someone else's position, withdrawing or redeeming to anyone but the wallet, and adding to another member's stake are payments; letting someone else withdraw or borrow from the position (`modify_delegation`) is a handover; staking rewards to anyone but the wallet need the address in `allowlist`. Borrowing is refused unless `allowBorrow` (a loan can get the collateral liquidated); deposits and repayments given in shares, positions of other users, mint by shares and switching to an unlisted pool are refused. Allowances for these contracts are marked `router` (spent only by the wallet's own calls). Not read: Vesu V1 (7 transactions in 400,000 blocks), Nostra (paused since its September 2026 exploit), zkLend (wound down in 2025), Fibrous (4 swaps in 50,000 blocks against 2,067 on AVNU).
- JediSwap v2 `exact_input` and `exact_output` with a multi-pool path (3 felts per pool; each pool must start with the token the previous one ended on). The `exact_output` path order is from the router's source; no mainnet example was found.
- `npm run test:starknet-devnet` no longer depends on a public RPC: `starknet-devnet/origin.ts` stands in for the forking origin and answers from `starknet-devnet/origin-19700000.json.gz`, recorded once (`origin.ts record <rpc>`); in CI a request that was not recorded fails the job. The same test against a public RPC runs weekly (`starknet-live.yml`). The hostile menu now also proposes Vesu deposits into the wallet's or the thief's position, borrowing, delegating the position, staking with the stake or the rewards going to the thief, and a fifth of the proposals as outside executions that the thief submits as the relayer; after each one the thief also tries to withdraw the wallet's Vesu collateral and to submit the last outside execution again. Block timestamps now come from a counter (`devnet_setTime`), so interest, staking rewards and oracle checks are the same in every run and so is the state read from the origin. Locally, 3 seeds x 100 proposals x 3 modes (as CI now runs it): 900 proposed, 275 allowed and executed (40 of them outside executions the thief submitted as relayer; an OpenZeppelin account accepted the agent's signatures over the hashes the Shield returned, and a second submission never ran), 65 reverted on chain (mostly Vesu withdrawals from an empty position, staking exits without an intent and swap minimums the pool could not meet), 111 swap payouts checked, 0 violations; the run against the live RPC while recording and the run from the recording gave the same numbers, with 0 requests missing from the recording (1,264 answers, 2.6 MB).
- Corpus: `corpus/starknet-wide.json.gz`, every successful INVOKE of 1,800 blocks in six ranges from block 19,000,000 to 19,740,299 (8,442 transactions), and `corpus/starknet-messages.json.gz` (the signers' keys, the session transactions and the lending and staking contracts above). 10,244 transactions in all; the computed hash equals the mainnet hash for every one and 0 differences are unexplained. An outside execution submitted by a relayer is replayed with the account it runs as as the wallet (680 of them). Read completely, before and after this release: the new wide sample 14.8% -> 22.4% (accounts with fewer than 20 transactions in it: 14.5% -> 15.8%; the 55 accounts with 20 or more, mostly bots and relayed executions: 14.9% -> 23.9%), the 0.4.0 sample 11.9% -> 13.8%, the selected set 64.3% -> 65.4%. What stays unread is dominated by oracles and keepers (`transmit`, `publish_data_entries`, `update_price`, `attest`), games (`run_system`, `commit_actions`, `execute_sponsored`) and private trading contracts, not by wallet DeFi calls; outside executions signed by other schemes (secp256r1 / WebAuthn, other session formats) are replayed but their signatures are not checked.
- Tests: `starknet-protocols-test.ts` (85 checks) and `starknet-messages-test.ts` (220 checks), offline.

Also: `corpus-test.ts` (EVM and Solana) no longer reads the Starknet files, which it used to count as refused EVM transactions.

Mutation testing of the Starknet files with `--all`: 514 of 514 non-equivalent mutants killed (starknet-adapter.ts 326, starknet-snip12.ts, starknet-lending.ts, starknet-swaps.ts, starknet-hash.ts); one new equivalent mutant is listed (a merkle pair of two equal leaves). The other files are unchanged since 0.4.0. Survivors of the first run led to 25 more checks and to removing three checks that other code already made.

## 0.4.0 (2026-12-18)

Starknet: the adapter now judges the transaction that is signed, reads the common DEX swaps, and is checked against real mainnet transactions and by execution on a devnet forked from mainnet.

Added:

- `inspectStarknetInvoke(tx, ctx, cfg, state)`: takes an INVOKE v3 (or v1) transaction as it will be signed, decodes the calls from the account's `__execute__` calldata (Cairo 1 layout, or the legacy Cairo 0 layout with `cairoVersion: 0`), and returns `hash`, the transaction hash to sign, and `request`, the frozen copy that was judged. The hash is computed here (Poseidon for v3 including the L1 data gas bound and SNIP-36 `proof_facts` when present, Pedersen for v1) with `@scure/starknet` 2.4.0 (MIT, pinned). A given `transaction_hash` that differs is refused. The sender must be the account; `paymaster_data`, `account_deployment_data`, `proof_facts`, L2 data availability, query versions and DECLARE / DEPLOY_ACCOUNT are refused. The most the transaction can pay (every resource bound at its price plus the tip) must be under `maxFee` (default 20 STRK; 0.01 ETH for v1) and fits a session fee budget.
- Swaps on the routers in `routers` (`STARKNET_ROUTERS`, read from the deployed classes on mainnet): AVNU `multi_route_swap` and `swap_exact_token_to` (an integrator fee is a payment to its recipient), Ekubo routers v2 and v3 (input transferred to the router, `swap` / `multihop_swap` / `multi_multihop_swap`, `clear_minimum` / `clear` / `clear_minimum_to_recipient`, `expires`), JediSwap v1 and 10KSwap, and JediSwap v2 single-pool swaps. They follow the swap rules of the other chains: output in `swapTokens`, minimum judged against `quoteOut`, proceeds to anyone but the wallet are a payment, `maxSwapFractionBps`, `maxSwapLossBps`, `limitSwaps`. Proceeds left in an Ekubo router, a clear before its swap, a deposit no swap spends, and two clears of one output not both to the wallet are refused.
- `bridgeTokens`: the L2 token a StarkGate bridge burns, so its balance and `limits` apply to the withdrawal.
- `starknet-corpus-test.ts`: 1,802 real Starknet mainnet transactions (827 = every successful INVOKE of 400 recent blocks, 788 selected AVNU and Ekubo swaps, StarkGate withdrawals, approvals, USDC/USDT/ETH transfers and account upgrades, 187 v1 transactions from block 1,400,000) replayed offline against their receipts. The computed hash equals the mainnet hash for all 1,802. 609 are read completely (no undecoded call or account self-call): 11.9% of the unselected sample (most of it is bots, oracles, games and outside executions), 64.3% of the selected set, 2.1% of the v1 set. For those 609, 0 differences the decoded actions do not explain (wallet losses, payments, allowances, and 469 swap payouts checked against their minimum; 37 of those swaps name no minimum and are refused by the swap rules). `starknet-corpus-fetch.ts` rebuilds the files from a public RPC.
- `npm run test:starknet-devnet` (new CI job): starknet-devnet 0.12.0 in Docker, forked from mainnet at block 19,700,000, with the real STRK, ETH and USDC contracts, Ekubo routers and pools and the AVNU exchange. Random multicalls from a hostile menu are judged; allowed ones are signed by their `hash` and executed; a thief then takes every allowance it holds and everything left in the Ekubo routers. Properties: in strict mode, with or without `limits`, the thief gains nothing and the shop no more than its limits; in the general mode the thief gains less than half of a token's session-start balance; the wallet never loses more than the decoded actions name, and every swap pays at least the minimum read. First CI run (one seed, 100 proposals per mode): 300 proposed, 110 allowed and executed (19 reverted on chain, mostly minimums the pool could not meet), 99 swap payouts checked, 0 violations. The fork reads state from a public RPC, so the job depends on it being up.
- `starknet-test.ts` (offline, 261 checks): hash and fee fields, calldata layouts and length tricks, selectors, hidden transfers, allowances and transfer_from to strangers, swaps with wrong recipients or minimums, upgrades and signer changes.

Changed (breaking for the Starknet adapter):

- An undecoded call is allowed only if its contract is in the new `contracts` list (and in `allowlist`); being an allowlisted payee is no longer enough, as on EVM.
- Calls the adapter reads must have exactly their arguments (`transfer` 3 felts, `transfer_from` 4, ...), u256 halves must be below 2^128, and a call given by its selector is read as the function it names.
- "experimental" is dropped for Starknet only; NEAR and Aptos still read a description of the call.

Not covered: outside executions (SNIP-9, used by paymasters and gasless relayers) are refused, not decoded; JediSwap v2 path swaps, other aggregators and lending or staking calls are unknown calls; a Cairo policy component that enforces the rules inside the account is not built.

Mutation testing with `--all` (now including the three Starknet files): 1,518 of 1,518 non-equivalent mutants killed; 264 of them in the Starknet files, whose 3 equivalent mutants are listed with reasons.

## 0.3.2 (2026-12-17)

Fewer refusals of ordinary actions, from a re-score of 0.3.1 that found no way to move funds. Nothing that was refused for a reason is allowed now; each new reading refuses what it cannot prove harmless.

Added:

- `limitSwaps` (opt-in): `limits` also bound router allowances, router permits and the input of every swap, per transaction and per session, together with payments. Without it, an allowance for a router in `routers` is not held to `limits`, and only `maxSwapFractionBps` bounds a swap (finding M1, now stated in the README and the threat model).
- EVM: V3 multi-hop (`exactInput`) and exact-output (`exactOutputSingle`, `exactOutput`) swaps on SwapRouter and SwapRouter02; V2 exact-output (`swapTokensForExactTokens`, `swapTokensForExactETH`, `swapETHForExactTokens`) and fee-on-transfer swaps. An exact-output swap counts its maximum input against its exact output; with ETH attached on V3 it is refused, since the unused ETH would stay in the router.
- EVM: SwapRouter02 and SwapRouter multicalls that leave a swap's proceeds in the router and pay them out to the wallet in the same multicall (`unwrapWETH9`, `sweepToken`, `refundETH`). The larger of the swap's and the payout's minimum is the guarantee. Proceeds left in the router, a payout to anyone else, and two swaps leaving the same token are refused.
- EVM: plain ETH sent to the WETH contract named in `wrappedNative` is a wrap. ERC20Votes `delegate(address)` on a declared token moves nothing.
- Universal Router: an interface fee (PAY_PORTION) of up to 1%. It comes out of what the router is sure to hold, so the wallet's guaranteed minimum is lowered by it, and the recipient is reported as a payee of that share: in strict mode list the interface's fee collector in `allowlist` (the Uniswap app's is `0x000000fee13a103a10d593b9ae06b3e05f2e7e1c`). More than 1% stays refused. A V4 SETTLE_ALL is charged what the hookless exact-input swaps before it owe, not its maximum (a hook can charge more, so any hooked, exact-output or unread swap keeps the maximum).
- Solana: the stake program. SOL put into a stake account that the same transaction initializes with the wallet as withdrawer and no lockup is not a payment. Authorize and AuthorizeChecked to anyone but the wallet are a handover (refused unless in `authorities`), Withdraw to anyone else is a payment; delegate, split, merge and deactivate move nothing. Other stake instructions are refused.
- Wallet wrappers: a Sign-In with Ethereum (EIP-4361) or Sign-In with Solana message for this wallet is signed unless `allowSignIn` is `false` or refuses its domain. Only the lines the standard defines are accepted; ReCap capabilities (`urn:recap:`) are refused.

Not changed, and why: swaps with no minimum output or above `maxSlippageBps`, swaps of half the balance or more, unlimited approvals, governor votes, calls to unknown Solana programs that the wallet only signs (as fee payer it is writable, so the program could move its SOL), and stake accounts with a lockup or another withdrawer stay refused.

Tests: `review3-test.ts` (189 checks); mutation testing with `--all`: every non-equivalent mutant of the decision code is killed (1,288 of 1,288; the equivalent ones are listed in `mutants-equivalent.json`, each with its reason). `test:solana-vm` now also opens, withdraws from and hands over stake accounts at random and executes the stake cases; the stake program on the VM keeps the SOL for the withdrawer the Shield trusted. Before release: 30,000 random transactions per mode with each of 3 seeds, 13,164 executed on the VM, no violation. `test:fork` on the real Uniswap contracts: no violation (it first found that an interface fee paid to the shop was not named; the fee is now a payment).

## 0.3.1 (2026-12-17)

Security fixes from a re-score of 0.3.0. **Upgrade if you use Solana with `strictAllowlist: false` or with SOL limits, or judge by simulation.**

Fixed:

- Solana: SOL could leave unseen through the wallet's own token accounts. Wrapped into the wSOL account, closed into another empty token account of the wallet and that one closed to a stranger, 19.9 of 20 SOL left while the Shield saw 0.002 SOL; this passed the general mode and the absolute `limits` in strict mode alike (N1). The decoder now follows the lamports of every token account of the wallet through the transaction, and closing one to anyone but the wallet itself hands over all of them, as read from `tokenAccounts[...].lamports` (new field) plus what the transaction put there. **Closing one of the wallet's token accounts to someone else is refused unless its `lamports` are given.**
- Solana: SOL wrapped in the same transaction was counted in the balance twice, so wrapping 19.9 SOL and closing the wSOL account to a stranger looked like 49.9% (N2). A balance is now what the wallet held before the transaction (SOL plus the wSOL in its listed accounts) plus what it surely gains in it (a swap's minimum output); moves between its own accounts change nothing. Tokens moved back and forth between two own accounts no longer grow either, and an account cannot send more than it holds.
- Solana: wrapped SOL is SOL. wSOL transfers, delegations and closes are named `"SOL"`, so the `"SOL"` limit and the share of balance cover them; a limit keyed by the wSOL mint is refused.
- A `limits` key of the right shape for another chain (`native` on Solana, `SOL` or the `0xEeee…` placeholder on EVM, `usdc.e`) is refused per decoder instead of never applying (N4). On EVM the chain's WETH (`wrappedNative`) counts against the `"native"` limit.
- Judging by simulation: a delegation or approval named in the transaction was subtracted from the loss the unread program caused, so a listed program could take 100% instead of 50% (N5, new in 0.3.0). Only actions that move money explain a loss now. A delegation that appears in the simulated state counts against `limits` with its amount, unless the context shows it existed before (N8).
- `requireAmountChoice` (the wallet wrappers) no longer accepts `limits: {}` or `trustedMaxFractionBps: 10000`, which limit nothing (N6).

Changed:

- Two identical payments in one transaction are no longer refused as a duplicate of each other; a later transaction repeating one still is (N7).
- An approval or Permit2 signature for a router in `EvmContext.routers` does not count against `limits`: the router spends it only in swaps the Shield judges. Before, the payment limit capped the size of a swap, and renewed allowances used up the session limit (N7). Allowances for any other spender still count.
- `npm run test:solana-vm` runs two modes (a general wallet, and strict with `limits`, where strangers must get nothing and the listed shop no more than the limits per transaction and per session), several seeds (`BURNRATE_SEEDS`), and the re-score's attack cases executed on the VM. CI runs 10,000 random transactions per seed and mode with 3 seeds. Against 0.3.0 (10,000 per mode, one seed) it finds 26 violations of six kinds: the two closes above; an own account closed with SOL parked in it by an earlier transaction; a wSOL account closed with SOL wrapped earlier but not synced; wrapping and closing in one transaction; wSOL paid as tokens outside the SOL limit; and SOL and wSOL charged to separate session limits. Against 0.3.1, 30,000 per mode with each of 3 seeds: none.

Not changed, documented: the viem wrapper signs standard transaction fields with viem's default serializer, so a chain that needs its own fields or format (zkSync, Celo) cannot be signed through it (N9).

## 0.3.0 (2026-12-17)

Security fixes from a second internal review. **Upgrade if you use Solana, the viem wrapper or `limits`.**

Fixed:

- Solana: closing a token account into another of the wallet's token accounts credited the SOL as that account's tokens. A wallet could look richer than it was, so a transfer of 100% passed as "under half" in the general mode, a Jupiter swap of 100% passed the per-swap cap, and a delegate above the real balance passed. Nothing is credited now.
- `guardAccount.signTransaction` passed the caller's options to the real account; a custom `serializer` could sign another transaction than the one judged. The options are dropped.
- `limits.perTx` is now the sum over one transaction, not per action.
- Approvals, permits and Solana delegates count against `limits` (per transaction and per session). They are not held to `trustedMaxFractionBps`.
- A `limits` key that is not how the decoders name an asset (`USDC`, `ETH`) is refused instead of silently doing nothing. Use the token address, the mint, `"native"` or `"SOL"`.
- Without a `state`, a transaction is still judged as a whole: velocity and duplicates apply across its actions.
- An EIP-7702 entry whose `address` and `contractAddress` differ is refused.

Changed:

- Breaking: `guardAccount` and `guardSolana` throw unless the config sets `limits`, `trustedMaxFractionBps` or `noAmountLimits: true`.
- `npm run test:solana-vm`: what the Shield allows is executed on a local Solana VM (LiteSVM) and checked against what really moved. Run against 0.2.0 it finds the token-account bug above.
- Uniswap V4: an exact-input swap's own `amountOutMinimum` is read (only from parameters that re-encode exactly) and counts as the guaranteed output when no later swap spends it. Ordinary swaps whose minimum sits only in the swap action are no longer refused as having none.

## 0.2.0 (2026-12-16)

Security fixes. **If you use 0.1.0 with a router on the `allowlist`, upgrade:** an EIP-7702 delegation of the wallet to that router was allowed, and Uniswap routers let anyone sweep what "they" hold.

Breaking changes:

- New lists `authorities` and `spenders`. Control of the wallet (ownership, proxy upgrade, EIP-7702, `setAuthority`, access keys) goes only to `authorities`, which is empty by default. Approvals, permits and delegates check `spenders`, or `allowlist` when `spenders` is not set.
- Routers, Permit2 and token contracts are refused as new authorities even if listed.
- A call nobody could decode needs an allowlisted target also with `strictAllowlist: false`. `allowUndecodedCalls: true` restores the old behaviour.
- NEAR, Starknet and Aptos adapters take `(call, context, cfg, state)`. Balances and provenance moved out of the call object; an omitted provenance is refused; NEAR has no built-in DEX list, and a swap needs the owner's `swapLossBps`.
- A gas limit of zero with a price is refused. Lists in the config that are not a `Set` are refused instead of throwing.

Added:

- `limits`: absolute caps per asset, per payment and per session, for listed payees too. `trustedMaxFractionBps` now also caps the session total.
- `guardAccount` (viem) and `guardSolana`: wallet wrappers through which no signature passes unjudged.
- Uniswap Universal Router (V2, V3, V4) and Jupiter v6 (`route_v2`, `shared_accounts_route_v2`).
- `inspectEvmSimulated` and `inspectSolanaSimulated`: judge a call the decoder cannot read by its simulated effects.
- The package can be built and installed (`npm pack`); Node 20 or later.
- `corpus-test.ts` and `fork/`: decoded actions checked against real effects. They found that rent of Token-2022 accounts was understated; it is now an upper bound.
- Decisions carry `request`, a private copy of what was judged. Sign it instead of the original object.
- `inspectEvmAuthorization` for EIP-7702 authorizations signed on their own.

## 0.1.0

First version.
