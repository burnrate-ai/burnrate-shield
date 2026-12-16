# Changelog

## 0.2.0 (2026-12-16)

Security fixes. **If you use 0.1.0 with a router on the `allowlist`, upgrade:** an EIP-7702 delegation of the wallet to that router was allowed, and Uniswap routers let anyone sweep what "they" hold.

Breaking changes:

- New lists `authorities` and `spenders`. Control of the wallet (ownership, proxy upgrade, EIP-7702, `setAuthority`, access keys) goes only to `authorities`, which is empty by default. Approvals, permits and delegates check `spenders`, or `allowlist` when `spenders` is not set.
- Routers, Permit2 and token contracts are refused as new authorities even if listed.
- A call nobody could decode needs an allowlisted target also with `strictAllowlist: false`. `allowUndecodedCalls: true` restores the old behaviour.
- NEAR, Starknet and Aptos adapters take `(call, context, cfg, state)`. Balances and provenance moved out of the call object; an omitted provenance is refused; NEAR has no built-in DEX list, and a swap needs the owner's `swapLossBps`.
- A gas limit of zero with a price is refused. Lists in the config that are not a `Set` are refused instead of throwing.
- A payment or bridge of half the balance or more is refused even for a listed payee, and so is more than the whole balance of an asset in one session. `trustedMaxFractionBps: 10001` turns this off; `limits` sets absolute amounts.

Added:

- `guardAccount` (viem) and `guardSolana`: wallet wrappers through which no signature passes unjudged.
- Uniswap Universal Router (V2, V3, V4) and Jupiter v6 (`route_v2`, `shared_accounts_route_v2`).
- `inspectEvmSimulated` and `inspectSolanaSimulated`: judge a call the decoder cannot read by its simulated effects.
- The package can be built and installed (`npm pack`); Node 20 or later.
- `corpus-test.ts` and `fork/`: decoded actions checked against real effects. They found that rent of Token-2022 accounts was understated; it is now an upper bound.
- Decisions carry `request`, a private copy of what was judged. Sign it instead of the original object.
- `inspectEvmAuthorization` for EIP-7702 authorizations signed on their own.

## 0.1.0

First version.
