// Shared by the offline test files: every check asserts, and a failed one makes the process exit with code 1.
export interface Verdict { allow: boolean; reason: string }
let pass = 0, fail = 0;
process.exitCode = 1;                           // until finish() is reached: a test that stops half-way must not look like a success
// `why`: the refusal must come from the rule under test, not from another one that happens to cover it
export function check(name: string, d: Verdict, want: boolean, why?: RegExp): void {
  if (d.allow === want && (!why || why.test(d.reason))) { pass++; return; }
  fail++;
  console.log(`FAIL ${name}: wanted ${want ? "ALLOW" : "BLOCK"}${why ? ` with ${why}` : ""}, got ${d.allow ? "ALLOW" : "BLOCK"} (${d.reason})`);
}
export function equal(name: string, got: unknown, want: unknown): void {
  const s = (v: unknown) => JSON.stringify(v, (_, x) => typeof x === "bigint" ? `${x}n` : x);
  check(name, { allow: s(got) === s(want), reason: `got ${s(got)}, wanted ${s(want)}` }, true);
}
export function finish(): void {
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
