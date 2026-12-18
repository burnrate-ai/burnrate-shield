# Changelog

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
