// Mutation testing: break the decision code in one place at a time and see whether the offline tests notice.
//   node mutate.mjs --all                 every site
//   node mutate.mjs 240 [seed]            a random sample
//   node mutate.mjs 0                     only check that the unmodified code passes
//   options: --min=90 (exit 1 below this score), --files=shield.ts,evm-adapter.ts, --workers=4
// Mutants listed in mutants-equivalent.json are skipped: each entry says why the behaviour cannot change.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url)), OUT = join(ROOT, "mutants");
const opt = (k, d) => process.argv.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
const TARGETS = opt("files", "shield.ts,evm-adapter.ts,solana-adapter.ts,universal-router.ts,jupiter-route.ts,simulated.ts,guard-viem.ts,guard-solana.ts,refusal.ts,near-adapter.ts,starknet-adapter.ts,aptos-adapter.ts,starknet-hash.ts,starknet-swaps.ts,starknet-lending.ts,starknet-snip12.ts").split(",");
const OTHER = ["chains", "audit", "guard", "decoder", "review", "review2", "review3"];
const TESTS = { "shield.ts": ["core", "audit", "chains", "guard", "decoder", "edge", "review", "review2", "review3", "review4", "review5", "review9"], "guard-viem.ts": [...OTHER, "review5", "review9"], "guard-solana.ts": [...OTHER, "review9"], "evm-adapter.ts": ["edge", "decoder", "guard", "router", "review", "review2", "review3", "review4"], "solana-adapter.ts": ["edge", "decoder", "guard", "simulated", "router", "review", "review2", "review3"], "universal-router.ts": ["router", "review", "review3"], "jupiter-route.ts": ["router"], "simulated.ts": ["simulated", "review2"],
  "starknet-adapter.ts": ["starknet", "starknet-protocols", "starknet-messages", "chains", "audit", "starknet-corpus"], "starknet-hash.ts": ["starknet", "starknet-messages", "starknet-corpus"],
  "starknet-swaps.ts": ["starknet", "starknet-protocols", "starknet-corpus"], "starknet-lending.ts": ["starknet-protocols", "starknet-corpus"], "starknet-snip12.ts": ["starknet-messages", "starknet-corpus"] };
// Every source and test file, not a list kept by hand: a test that cannot start looks the same as a mutant it noticed.
const COPY = [...readdirSync(ROOT).filter(f => f.endsWith(".ts")), "package.json", "fork/universal.ts", ...readdirSync(join(ROOT, "corpus")).filter(f => f.startsWith("starknet-")).map(f => "corpus/" + f)];
const OPS = [
  [">= to >", />=/g, ">"], ["> to >=", /(?<![=>-])>(?![=>])/g, ">="], ["< to <=", /(?<![=<])<(?![=<])/g, "<="], ["<= to <", /<=/g, "<"],
  ["=== to !==", /===/g, "!=="], ["!== to ===", /!==/g, "==="], ["== to !=", /(?<![=!<>])==(?!=)/g, "!="], ["!= to ==", /!=(?!=)/g, "=="],
  ["&& to ||", /&&/g, "||"], ["|| to &&", /\|\|(?!=)/g, "&&"], ["drop !", /(?<![\w)\]])!(?=[a-zA-Z(/])/g, ""],
  ["skip if", /\bif \(/g, "if (true ? false : "], ["no throw", /throw new (Refuse|Error|ShieldRefusal)\(/g, "void new $1("], ["allow false to true", /allow: false/g, "allow: true"],
];
const args = process.argv.slice(2).filter(a => !a.startsWith("--")), all = process.argv.includes("--all");
const size = all ? Infinity : Number(args[0] ?? 240), seed0 = Number(args[1] ?? 1); let seed = seed0;
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 2 ** 32; };

const listFile = join(ROOT, "mutants-equivalent.json"), equivalent = existsSync(listFile) ? JSON.parse(readFileSync(listFile, "utf8")) : [];
const excused = new Set(), isEquivalent = m => { const i = equivalent.findIndex(e => e.file === m.file && e.op === m.op && m.before.includes(e.code) && (e.nth == null || e.nth === m.nth)); if (i >= 0) excused.add(i); return i >= 0; };
const sites = [];
for (const file of TARGETS) readFileSync(join(ROOT, file), "utf8").replace(/\r\n/g, "\n").split("\n").forEach((line, i) => {
  const code = line.replace(/(^|\s)\/\/.*$/, "");
  if (!code.trim() || /^\s*(import|export \*|export interface|interface|export type|type |\*|\/\*|"function )/.test(code)) return;
  for (const [op, re, to] of OPS) { let nth = 0; for (const m of code.matchAll(re)) {
    const pre = code.slice(0, m.index), near = code.slice(Math.max(0, m.index - 14), m.index + 14);
    const quoted = pre.replace(/\\./g, "").split('"').length % 2 === 0 || (pre.split("`").length % 2 === 0 && !/\$\{[^}]*$/.test(pre));
    if (quoted) continue;
    if (/^[<>]/.test(op) && /=>|\b(Set|Map|Record|Promise|Partial|EvmDecision|ReadonlySet|NonNullable|ReturnType|Array)<|<[A-Z]|\w<T>|>\(|[\]}\w]>[ ;,)=]/.test(near) && !/ [<>]=? /.test(code.slice(m.index - 1, m.index + m[0].length + 1))) continue;
    const before = line.trim(), after = pre + to.replace("$1", m[1] ?? "") + line.slice(m.index + m[0].length);
    sites.push({ file, line: i + 1, op, nth: nth++, before, after });
  } }
});
const live = sites.filter(m => !isEquivalent(m));
const stale = TARGETS.length === 16 ? equivalent.filter((_, i) => !excused.has(i)) : [];
for (const e of stale) console.log(`STALE entry in mutants-equivalent.json: ${e.file} | ${e.op} | ${e.code}`);
const picked = live.map(m => [rnd(), m]).sort((a, b) => a[0] - b[0]).slice(0, size).map(x => x[1]);
console.log(`${sites.length} sites, ${sites.length - live.length} recorded as equivalent, ${picked.length} tested${all ? "" : `, seed ${seed0}`}`);

const run = (cwd, test) => new Promise(done => {
  const p = spawn(process.execPath, ["--import", "tsx", `${test}-test.ts`], { cwd, stdio: "ignore", env: { ...process.env, BURNRATE_FUZZ: "400" } });
  const timer = setTimeout(() => p.kill(), test === "starknet-corpus" ? 900000 : 120000);   // the corpus replays 10,000 transactions
  p.on("close", code => { clearTimeout(timer); done(code); });
});
async function kill(m, dir) {
  const lines = readFileSync(join(ROOT, m.file), "utf8").replace(/\r\n/g, "\n").split("\n"); lines[m.line - 1] = m.after; writeFileSync(join(dir, m.file), lines.join("\n"));
  let by = "";
  for (const t of TESTS[m.file] ?? OTHER) if (await run(dir, t) !== 0) { by = t; break; }
  cpSync(join(ROOT, m.file), join(dir, m.file));
  return by;
}
rmSync(OUT, { recursive: true, force: true });
const workers = Math.max(1, Math.min(availableParallelism() - 1, Number(opt("workers", 12)))), dirs = Array.from({ length: workers }, (_, k) => join(OUT, `w${k}`));
for (const d of dirs) { mkdirSync(join(d, "fork"), { recursive: true }); mkdirSync(join(d, "corpus"), { recursive: true }); for (const f of COPY) cpSync(join(ROOT, f), join(d, f)); }
// The unmodified code must pass EVERY test used below: one that fails here would count each mutant it is given as noticed.
const used = [...new Set(TARGETS.flatMap(f => TESTS[f] ?? OTHER))], broken = []; let b = 0;
await Promise.all(dirs.map(async () => { while (b < used.length) { const t = used[b++]; if (await run(dirs[0], t) !== 0) broken.push(t); } }));
if (broken.length) { console.log(`the unmodified code fails ${broken.map(t => `${t}-test.ts`).join(", ")}`); process.exit(1); }
console.log(`the unmodified code passes ${used.length} test files: ${used.join(", ")}`);
const stat = {}, survived = []; let i = 0;
await Promise.all(dirs.map(async dir => { while (i < picked.length) {
  const m = picked[i++], by = await kill(m, dir), s = stat[m.file] ??= { killed: 0, all: 0 };
  s.all++; if (by) s.killed++; else survived.push(m);
} }));
rmSync(OUT, { recursive: true, force: true });
survived.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
for (const m of survived) console.log(`SURVIVED ${m.file}:${m.line} | ${m.op} | #${m.nth} | ${m.before.slice(0, 190)}`);
const pct = s => 100 * s.killed / s.all, low = [], min = Number(opt("min", 0)); let K = 0, N = 0;
for (const [f, s] of Object.entries(stat)) { K += s.killed; N += s.all; console.log(`${f.padEnd(22)} ${s.killed}/${s.all} = ${pct(s).toFixed(1)}%`); if (all && pct(s) < min) low.push(f); }
console.log(`${"total".padEnd(22)} ${K}/${N} = ${(100 * K / N).toFixed(1)}%`);
if (low.length || 100 * K / N < min) { console.log(`below the threshold of ${min}%: ${low.join(", ") || "total"}`); process.exit(1); }
