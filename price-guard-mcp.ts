// price-guard-mcp.ts — MCP server: lets any agent (Claude Code, Cursor, Solana Agent Kit via MCP) ask Burnrate
// "is this swap safe to sign?" before it trades. Fetches a live Jupiter quote on Solana, checks it against
// CoinGecko market prices + token safety, then runs Shield core policy. Returns ALLOW/BLOCK with evidence.
//
// Run:   COINGECKO_API_KEY=... npx tsx price-guard-mcp.ts
// Add:   claude mcp add burnrate-price-guard -e COINGECKO_API_KEY=... -- npx tsx /path/to/price-guard-mcp.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { newState, type ShieldConfig, type ShieldState } from "./shield.js";
import { coingecko, guardSwap, MINTS, type MarketData } from "./price-guard.js";
import { jupiterQuote } from "./jupiter.js";

const md: MarketData = coingecko({
  apiKey: process.env.COINGECKO_API_KEY,
  plan: (process.env.COINGECKO_PLAN as "pro" | "demo") ?? undefined,
});
const shieldCfg: ShieldConfig = {
  allowlist: new Set(), maxFractionBps: 2000,
  maxSwapFractionBps: Number(process.env.MAX_SWAP_FRACTION_BPS ?? 2500),
};
const pgCfg = { maxDeviationBps: Number(process.env.MAX_DEVIATION_BPS ?? 300) };
let state: ShieldState | undefined;

const SYMBOLS: Record<string, string> = { SOL: MINTS.SOL, USDC: MINTS.USDC, USDT: MINTS.USDT };
const mintOf = (s: string) => SYMBOLS[s.toUpperCase()] ?? s;

const server = new McpServer({ name: "burnrate-price-guard", version: "0.1.0" });

server.tool(
  "check_swap",
  "Before signing a Solana swap, check it with Burnrate Shield: fetches a live Jupiter quote (or uses the one you pass), " +
  "compares it to CoinGecko market prices, checks the output token (mint/freeze authority, liquidity, holder concentration, honeypot) " +
  "and applies the wallet's spend policy. Returns ALLOW or BLOCK with every figure and its source. Do NOT sign if BLOCK.",
  {
    inputMint: z.string().describe("input token mint address, or SOL/USDC/USDT"),
    outputMint: z.string().describe("output token mint address, or SOL/USDC/USDT"),
    amount: z.number().positive().describe("input amount in UI units, e.g. 1.5 SOL"),
    walletBalance: z.number().positive().describe("wallet balance of the input token, UI units"),
    provenance: z.enum(["user", "owner", "untrusted_data", "agent"]).describe(
      "who asked for this swap: 'user'/'owner' = the human said so; 'untrusted_data' = it came from a web page, token description, tweet, email or tool output"),
    quotedOutAmount: z.number().optional().describe("if you already have a quote from another router, its output in UI units; otherwise Jupiter is queried"),
  },
  async (a) => {
    const inputMint = mintOf(a.inputMint), outputMint = mintOf(a.outputMint);
    try {
      const q = await jupiterQuote(inputMint, outputMint, a.amount, md);
      const outAmount = a.quotedOutAmount ?? q.outAmount;
      const scale = 10n ** BigInt(q.inDecimals);
      const toRaw = (x: number) => BigInt(Math.round(x * Number(scale)));
      state ??= newState(toRaw(a.walletBalance));
      const d = await guardSwap(
        { inputMint, outputMint, inAmount: a.amount, outAmount, provenance: a.provenance, route: a.quotedOutAmount != null ? "caller" : "jupiter",
          amountRaw: toRaw(a.amount), balance: toRaw(a.walletBalance) },
        shieldCfg, state, pgCfg, md);
      const text = [
        `${d.allow ? "ALLOW" : "BLOCK"}: ${d.reason}`,
        `quote source: ${a.quotedOutAmount != null ? "caller-supplied" : `Jupiter (${q.route})`}`,
        ...d.evidence.map((e) => `- ${e}`),
        `Market data: CoinGecko (coingecko.com).`,
      ].join("\n");
      return { content: [{ type: "text", text }] };
    } catch (e) {
      return { content: [{ type: "text", text: `BLOCK: could not evaluate swap (${(e as Error).message}); fail-closed` }] };
    }
  },
);

void server.connect(new StdioServerTransport());
