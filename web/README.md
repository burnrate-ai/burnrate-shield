# Burnrate Price Guard: web Swap Inspector

Next.js (App Router) front-end for Price Guard. The page shows each check of the decision live: Jupiter quote → CoinGecko market check → token safety → Shield wallet policy → ALLOW / BLOCK. Nothing is ever signed.

**The logic is not copied.** `lib/server/pipeline.ts` imports `../price-guard.ts`, `../jupiter.ts` and `../shield.ts` from the repo root, so the site runs the same code as the tests, the CLI demo and the MCP tool. Those files use tsx-style `.js` specifiers, so the app builds with webpack (`--webpack`) plus `resolve.extensionAlias`.

## Run locally
```bash
cd web
npm install
npm run dev      # http://localhost:3217
```
The CoinGecko key is read on the server only: from `COINGECKO_API_KEY` in the environment, or, as a fallback for local dev, from the repo-root `../.env`. See `.env.example`.

## API
- `POST /api/check` with `{ inputMint, outputMint, amount, balance, provenance: "owner" | "untrusted_data", tamperPct? }`. `inputMint`/`outputMint` accept `SOL`, `USDC`, `USDT`, `JUP`, `BONK`, `NEWEST` (newest CoinGecko pool) or a mint. It returns one JSON object, or NDJSON step events with `Accept: application/x-ndjson`. Failures come back as BLOCK (fail-closed).
- `GET /api/balance?address=<pubkey>` reads the SOL balance via JSON-RPC `getBalance` (used by the read-only Phantom button).

CoinGecko responses are cached for 30 s on the server. The API is limited to 20 checks per minute per IP.

## Deploy to Vercel
- Root Directory: `web`. Keep "Include files outside the root directory" on (the default), because the API imports from `..`.
- Framework: Next.js. Build command `npm run build` (runs `next build --webpack`). Install command: `npm install`.
- Env vars (server-only, never `NEXT_PUBLIC_`): `COINGECKO_API_KEY`, `COINGECKO_PLAN=pro`; optional `MAX_DEVIATION_BPS` (300), `MAX_SWAP_FRACTION_BPS` (2500), `SOLANA_RPC_URL`.

## Screenshots
Run `npm run shots` with the server running. Headless Chrome writes the files to `screenshots/`.
