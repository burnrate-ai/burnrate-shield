# Changelog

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
