# Threat model

## Who attacks

Someone who controls what the agent **reads** (a web page, an email, a token name, a tool result) and through it what the agent **asks the wallet to sign**. We assume the agent can be fully talked over: it will propose any transaction, describe it falsely, and repeat it as often as asked.

The attacker does not control the process that runs the Shield, its config, or the data the integrator feeds it. If they do, the Shield is worth nothing.

## What the Shield promises

With the default config, an allowed request does not

- pay anyone outside `allowlist` (or `recurringPayees`),
- give an allowance, permit or delegate to anyone outside `spenders` (or `allowlist` if you do not set it),
- give control of the wallet to anyone outside `authorities`,
- swap into a token outside `swapTokens`, or accept more loss than the limits,
- send more than `limits` or `trustedMaxFractionBps` allow, if you set them (`limits` also cover approvals, permits and delegates, summed over the transaction, except allowances for your own `routers`, which only swaps the Shield judges can spend; swaps and those allowances count too if you set `limitSwaps: true`). Wrapped SOL counts as SOL, and WETH as `"native"` when you name it in `wrappedNative`.

What cannot be decoded with certainty is refused.

## What the integrator must supply

Every field must come from a source the agent cannot write to. Leaving one out refuses the action; the last column names the test that shows it.

| Field | Where to get it | If it is missing | If it is wrong | Test |
|---|---|---|---|---|
| `wallet` | your key store | refused | checks run for the wrong account | `evm wallet that is not an address`, `sol wallet does not sign` |
| `provenance` | your own code: did the owner type this? | refused by decoders and adapters (**not** by `inspect()`, which takes an omitted label as the owner's) | an injected instruction passes as the owner's; the other rules still apply | `evm omitted provenance is untrusted`, `sol omitted provenance` |
| `nativeBalance`, `solBalance` | your RPC node | refused | share limits use the wrong base | `more than the balance` |
| `tokenBalances` | your RPC node | token refused | share limits use the wrong base | `evm token of unknown balance` |
| `tokenAccounts` (Solana) | your RPC node | source account refused; creating the payee's account counts as a payment | a payee is misread | `sol token from an unknown account` |
| `tokenAccounts[...].lamports` (Solana) | your RPC node (`getAccountInfo`) | closing that account of the wallet to anyone but the wallet is refused | SOL hidden in the account leaves unseen | `N1 the account's lamports unknown`, `N1 SOL parked by an EARLIER transaction` |
| `lookupTables` (Solana) | your RPC node | refused | a payee is misread | `sol table not resolved` |
| `nfts` | your own list | collection refused | an approval of token 0 can look like a revoke | `evm approve(attacker, 0) on an NFT grants token 0` |
| `routers`, `swapTokens` | the owner | swap refused | swaps go through an unknown contract; an allowance for a listed "router" is not held to `limits` | `evm swap on an unlisted router`, `evm swap with no swapTokens configured`, `N7 an allowance for a router` |
| simulation result | your RPC node, for the exact same bytes | refused if a balance is missing | losses look smaller than they are | `evm simulation leaves a token out`, `sol balance before unknown` |
| `quoteOut` | a price source other than the router | swap refused | losses look smaller than they are | `evm no usable quote` |
| `chainId` | your config | request of any chain accepted | refused | `evm wrong chain` |
| `state` | keep one per session | **no refusal:** duplicates, velocity, session totals, swap losses and fees are tracked only within one transaction | limits reset | `first payment` / `same payment again` |

Sign `decision.request`, not the object you passed in. `guardAccount` (viem) and `guardSolana` do this for you and refuse every signing method they do not know.

## What the Shield does not protect from

- A stolen key, or a signer the agent can reach without the Shield.
- A listed payee, router or contract that is itself malicious or gets compromised. On Solana an allowlisted program may move every token of the wallet. A router in `routers` that lets others spend its users' allowances could spend an allowance beyond `limits`, unless you set `limitSwaps: true`.
- Swaps beyond `limits`: without `limitSwaps`, a swap through a listed router is bounded only by `maxSwapFractionBps` (half the balance by default in the decoders), the slippage limits and `swapTokens`, whatever `limits` say.
- Slow loss within the limits over many sessions. Nothing is remembered once you drop `state`.
- A wrong amount to the right payee, unless it breaks a limit you set. **There is no amount limit for listed payees by default.**
- Tokens that charge a fee on transfer. A router checks the minimum output before the token takes its fee, so you receive less than the limit suggests. Keep such tokens out of `swapTokens`.
- Solana rent is counted as an upper bound, so a small payment that opens an account may look larger than it is.
- What a listed program does after the check, even if you passed a simulation of it.
- Small charges inside a Jupiter route: pools may open accounts at the wallet's expense. Each swap is charged 0.002 SOL to the session fee budget for this.
- A bad deal at a fair price: the Shield compares a swap with your quote, not with your interests.
- Fees your wallet fills in after the check (the viem wrapper sees them; a bare `inspectEvmTx` does not).
- Chains whose transactions need their own fields or format (zkSync, Celo): the viem wrapper signs standard fields with the default serializer, and other fields are refused.
- An asset without a `limits` key: a limit on one asset leaves the others unlimited.
- What a Permit2 witness (an order's terms) says, if you list its spender in `witnessSpenders`.
- Readable messages you approve in `allowMessage`, and sign-in messages (Sign-In with Ethereum or Solana) for the wallet, which are signed unless `allowSignIn` is `false` or refuses the site. A sign-in moves nothing on chain; what the site then lets the logged-in agent do is outside the Shield's view. One carrying ReCap capabilities is refused.
- An interface fee of up to 1% of a Universal Router swap is a payment to its recipient (a payee, held to the payee rules), counted at the share of the proceeds the router is sure to hold; the actual fee can be a little more if the swap pays out more than its minimum.
- A stake account opened with the wallet as withdrawer and no lockup counts as the wallet's own SOL; the staker it names can choose the validator, split and merge, but not withdraw.
- The NEAR and Aptos adapters read a description of the call, not the bytes. They are experimental.
- Starknet (0.4.0): `inspectStarknetInvoke` reads the INVOKE transaction and returns the hash to sign; the integrator must sign that hash and nothing else, and send `request` unchanged. Not covered: what the account contract itself does with `__execute__` (the Cairo 1 / Cairo 0 layouts of standard accounts are assumed; an account with its own calldata format is misread, so give `cairoVersion` honestly and do not use the Shield with custom accounts), the SNIP-36 `proof_facts` (refused), what a pool extension or an AVNU route does inside the swap (judged only by the minimum the wallet must receive), tokens that are not plain ERC-20s, and a policy enforced inside the account (no Cairo component exists). `inspectStarknet(calls)` trusts the caller to sign exactly those calls.
- Starknet (0.4.1): outside executions and session grants are judged before they are signed and the hash is computed by the Shield; the integrator must sign that hash. The Shield cannot see what happens to a signature afterwards: an outside execution can be submitted by any caller it names until its window closes (so `callers` and `maxWindow` matter), and a session key can call its allowed methods with any arguments until the session ends, which is why a grant is judged by the worst call it allows. Argent sessions rely on Argent's guardian for the metadata limits; the Shield does not. The time checks use the integrator's `now`; a wrong clock moves every window. A deposit into a lending or staking position is treated as the wallet's own value: the Shield does not price protocol risk, liquidation of a position after borrowing (`allowBorrow`), staking exit delays, or a pool that is later removed.

## Not supported, therefore refused

Aggregators other than Jupiter, the older Jupiter instructions, Universal Router calls that pay other recipients (except an interface fee of up to 1%, which is a payment), router multicalls with ETH attached, V3 exact-output swaps with ETH attached, proceeds left in a router, governor votes and other calls to contracts the decoder does not know, Solana calls to unknown programs (also when the wallet only signs: as fee payer it is writable), stake instructions other than initialize, delegate, split, merge, deactivate, withdraw and authorize, smart-contract creation, opaque hashes, durable nonces, any typed data other than ERC-2612, DAI and Permit2 permits and EIP-3009. On Starknet: DECLARE and DEPLOY_ACCOUNT, `paymaster_data`, `account_deployment_data`, `proof_facts`, L2 data availability, Ekubo swaps whose input was not transferred to the router in the same transaction, routers not in `STARKNET_ROUTERS`, outside executions whose caller is not listed or whose window is longer than `maxWindow`, session grants other than for owner-trusted contracts and pinned, limited Braavos token payments, Argent 0.4 and Braavos gas-sponsored sessions, Vesu borrowing without `allowBorrow`, Vesu deposits and repayments given in shares, vToken mint by shares, and lending protocols other than Vesu V2.

## How it is checked

Offline tests, mutation testing over every decision in the code, real mainnet transactions compared with their effects, and random requests executed on a local chain. All of it is written by the authors of the Shield. There has been no external audit.
