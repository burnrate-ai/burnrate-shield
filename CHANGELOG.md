# Changelog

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
