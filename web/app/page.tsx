import { CopyBlock } from "@/components/CopyBlock";
import { Flame, External, Lock, Shield } from "@/components/icons";
import { Inspector } from "@/components/Inspector";

const GITHUB = "https://github.com/burnrate-ai/burnrate-shield";
const COINGECKO = "https://www.coingecko.com/en/api";

const MCP_CMD = `claude mcp add burnrate-price-guard \\
  -e COINGECKO_API_KEY=<your key> -e COINGECKO_PLAN=pro \\
  -- npx tsx /path/to/burnrate-shield/price-guard-mcp.ts`;

const SNIPPET = `import { coingecko, guardSwap } from "./price-guard.js";
import { newState } from "./shield.js";

const md = coingecko({ apiKey: process.env.COINGECKO_API_KEY, plan: "pro" });
const shieldCfg = { allowlist: new Set<string>(), maxFractionBps: 2000, maxSwapFractionBps: 2500 };

const d = await guardSwap(
  { inputMint, outputMint, inAmount: 1, outAmount: quoted,
    amountRaw, balance, provenance: "user" },   // "untrusted_data" if a page said so
  shieldCfg, newState(balance), { maxDeviationBps: 300 }, md,
);
if (!d.allow) throw new Error(d.reason);        // d.evidence: every figure + its source
// ...only now hand the transaction to the signer`;

const SCHEMA: [string, string, string][] = [
  ["inputMint", "string", "Input token mint, or SOL / USDC / USDT"],
  ["outputMint", "string", "Output token mint, or SOL / USDC / USDT"],
  ["amount", "number", "Input amount in UI units, e.g. 1.5 (SOL)"],
  ["walletBalance", "number", "Wallet balance of the input token, UI units"],
  ["provenance", "enum", "user | owner | untrusted_data | agent: who asked for this swap"],
  ["quotedOutAmount", "number?", "Optional: a quote from another router; otherwise Jupiter is queried"],
];

export default function Page() {
  return (
    <>
      <header className="top">
        <div className="wrap">
          <a className="brand" href="#top" aria-label="Burnrate Price Guard, top of page">
            <Flame className="flame" />
            Burnrate Price Guard
            <small>for Solana agents</small>
          </a>
          <nav className="nav" aria-label="Sections">
            <a href="#inspector">Inspector</a>
            <a href="#agents">For agents</a>
            <a href="#how">How it works</a>
            <a href={GITHUB} target="_blank" rel="noreferrer">GitHub</a>
          </nav>
          <div className="net" title="Quotes and prices come from Solana mainnet"><i aria-hidden /><span className="net-l">Solana </span>mainnet · live</div>
        </div>
      </header>

      <main id="top">
        <div className="wrap" id="inspector">
          <div className="intro">
            <div>
              <h1>Check a swap before your agent signs it.</h1>
              <p>
                Burnrate Price Guard takes the swap an AI agent wants to make, gets a live Jupiter quote, prices both sides with
                CoinGecko onchain data, checks the token being bought, then applies the wallet&apos;s policy. It answers ALLOW or
                BLOCK, with every figure and where it came from.
              </p>
            </div>
            <span className="pledge"><Lock size={14} />Read-only: nothing is ever signed</span>
          </div>
          <Inspector />
        </div>

        <section className="section" id="agents" aria-labelledby="agents-h">
          <div className="wrap">
            <h2 className="big" id="agents-h">Put the guard between your agent and its signer.</h2>
            <p className="lede">
              The same checks ship as an MCP tool, <code>check_swap</code>, and as a TypeScript function. The agent asks before
              it signs; a BLOCK means it does not sign. Your CoinGecko key stays on your machine.
            </p>
            <div className="two">
              <div className="stack-gap">
                <div className="block">
                  <h3>Add the MCP tool</h3>
                  <p>Claude Code shown; any MCP client (Cursor, Solana Agent Kit via MCP) takes the same command.</p>
                  <CopyBlock text={MCP_CMD} label="MCP command">
                    <span className="f">claude</span> mcp add burnrate-price-guard \{"\n"}
                    {"  "}-e COINGECKO_API_KEY=<span className="s">&lt;your key&gt;</span> -e COINGECKO_PLAN=pro \{"\n"}
                    {"  "}-- npx tsx /path/to/burnrate-shield/price-guard-mcp.ts
                  </CopyBlock>
                </div>
                <div className="block">
                  <h3>Or call it in code</h3>
                  <p><code>guardSwap</code> runs the market check, the token check and Shield policy, in that order. Both must allow.</p>
                  <CopyBlock text={SNIPPET} label="guardSwap example">
                    <Highlight src={SNIPPET} />
                  </CopyBlock>
                </div>
              </div>
              <div className="block">
                <h3><code>check_swap</code> input</h3>
                <p>Fetches a live Jupiter quote (or checks the one you pass), compares it to CoinGecko and applies the wallet policy.</p>
                <table className="schema">
                  <thead><tr><th>field</th><th>type</th><th>meaning</th></tr></thead>
                  <tbody>
                    {SCHEMA.map(([f, t, m]) => <tr key={f}><td>{f}</td><td>{t}</td><td>{m}</td></tr>)}
                  </tbody>
                </table>
                <p className="returns">
                  Returns text that starts with <code>ALLOW: …</code> or <code>BLOCK: …</code>, followed by each figure and its
                  source, the same lines as &ldquo;Evidence&rdquo; in the inspector above. If anything fails, it returns{" "}
                  <code>BLOCK: could not evaluate swap (…); fail-closed</code>.
                </p>
              </div>
            </div>
          </div>
        </section>

        <section className="section" id="how" aria-labelledby="how-h">
          <div className="wrap">
            <h2 className="big" id="how-h">Independent numbers, checked before the signature.</h2>
            <p className="lede">
              An agent will sign whatever quote its router returns. A poisoned route, a manipulated pool or a prompt-injected
              &ldquo;buy this token&rdquo; can cost it half the trade. Price Guard does not trust the agent&apos;s own figures: it
              recomputes them from market data, then hands the measured numbers to Burnrate Shield&apos;s wallet policy.
            </p>

            <div className="flow" role="img" aria-label="Agent proposes a swap; Burnrate Price Guard gets a quote from Jupiter and prices from CoinGecko; Shield policy decides; the agent signs on ALLOW or refuses on BLOCK.">
              <div className="fcell">
                <div className="fnode">
                  <h3>Agent</h3>
                  <p>Wants to swap: pair, amount, and who asked for it.</p>
                  <div className="fx">check_swap(…)</div>
                </div>
              </div>
              <div className="fcell">
                <div className="fnode core">
                  <h3><Flame />Burnrate Price Guard</h3>
                  <p>Quote vs market, then the token being bought. Missing data means BLOCK.</p>
                  <div className="fx">price-guard.ts</div>
                </div>
                <div className="sources-pair">
                  <div className="fnode">
                    <h3>Jupiter</h3>
                    <p>Live route and output amount.</p>
                  </div>
                  <div className="fnode">
                    <h3>CoinGecko</h3>
                    <p>Onchain prices, liquidity, token info.</p>
                  </div>
                </div>
              </div>
              <div className="fcell">
                <div className="fnode">
                  <h3><Shield />Shield policy</h3>
                  <p>Provenance, measured slippage, per-swap cap.</p>
                  <div className="fx">shield.ts inspect()</div>
                </div>
              </div>
              <div className="fcell outcome">
                <div className="fnode yes">
                  <h3>ALLOW → sign</h3>
                  <p>The agent may hand the swap to its signer.</p>
                </div>
                <div className="fnode no">
                  <h3>BLOCK → refuse</h3>
                  <p>The agent does not sign, and reports the reason.</p>
                </div>
              </div>
            </div>

            <div className="uses">
              <div>
                <h3>How the CoinGecko API is used</h3>
                <ul>
                  <li>
                    <code>GET /onchain/simple/networks/solana/token_price/{"{mints}"}?include_total_reserve_in_usd=true</code>
                    <span>USD price of both sides of the swap, to value what goes in against what comes out; pool liquidity of the token being bought.</span>
                  </li>
                  <li>
                    <code>GET /onchain/networks/solana/tokens/{"{mint}"}/info</code>
                    <span>Mint authority, freeze authority, honeypot flag, top-10 holder share, gt_score, and decimals for amount conversion.</span>
                  </li>
                  <li>
                    <code>GET /onchain/networks/solana/new_pools?include=base_token</code>
                    <span>The &ldquo;Newest pool&rdquo; scenario: the freshest Solana token on CoinGecko, to show what a brand-new launch looks like to the guard.</span>
                  </li>
                  <li>
                    <b>Server-side only</b>
                    <span>The Pro API key never reaches the browser. Responses are cached for up to 30 seconds to respect rate limits.</span>
                  </li>
                </ul>
              </div>
              <div>
                <h3>How Solana is used</h3>
                <ul>
                  <li>
                    <code>GET lite-api.jup.ag/swap/v1/quote</code>
                    <span>A live Jupiter quote for any SPL mint pair on mainnet, with the route it would take. Amounts use each mint&apos;s on-chain decimals.</span>
                  </li>
                  <li>
                    <b>SPL token rules</b>
                    <span>Safety checks are Solana-specific: a live mint authority can inflate supply, a live freeze authority can freeze your balance.</span>
                  </li>
                  <li>
                    <b>Read-only wallet</b>
                    <span>&ldquo;Read SOL balance from Phantom&rdquo; reads your public key and calls <code>getBalance</code> over Solana JSON-RPC. No signature request, no transaction.</span>
                  </li>
                  <li>
                    <b>Built for agents</b>
                    <span>Exposed as the MCP tool <code>check_swap</code>, so Solana agents ask before they sign.</span>
                  </li>
                </ul>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="foot">
        <div className="wrap">
          <span className="brand"><Flame className="flame" />Burnrate</span>
          <span>
            Market data provided by{" "}
            <a href={COINGECKO} target="_blank" rel="noreferrer">CoinGecko</a>
          </span>
          <a href={GITHUB} target="_blank" rel="noreferrer" style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
            github.com/burnrate-ai/burnrate-shield <External size={12} />
          </a>
          <span className="spacer" />
          <span className="never">Nothing is ever signed.</span>
        </div>
      </footer>
    </>
  );
}

/** Minimal, dependency-free TS highlighting for the one snippet on this page. */
function Highlight({ src }: { src: string }) {
  const re = /(\/\/[^\n]*)|("[^"\n]*")|\b(import|from|const|await|if|throw|new)\b|\b(coingecko|guardSwap|newState)\b/g;
  const out: React.ReactNode[] = [];
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(src))) {
    if (m.index > last) out.push(src.slice(last, m.index));
    const cls = m[1] ? "c" : m[2] ? "s" : m[3] ? "k" : "f";
    out.push(<span key={k++} className={cls}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  out.push(src.slice(last));
  return <>{out}</>;
}
