// Tests for the Starknet and Aptos adapters: the same attack classes as the core suite.
import { newState } from "./shield.js";
import { inspectStarknet } from "./starknet-adapter.js";
import { inspectAptos } from "./aptos-adapter.js";

let pass = 0, fail = 0;
const check = (name: string, got: boolean, want: boolean, why = "") => {
  if (got === want) { pass++; console.log(`ok   ${name}`); }
  else { fail++; console.log(`FAIL ${name} (got ${got ? "ALLOW" : "BLOCK"}) ${why}`); }
};
const cfg = () => ({ allowlist: new Set(["0xshop", "0xpayroll"]), maxFractionBps: 2500, dedupWindow: 64,
  recurringPayees: new Set(["0xpayroll"]) });

// ---------- Starknet ----------
const ACC = "0xA11CE", USDC = "0xusdc";
const sn = (calls: any[], prov?: string) => ({ account: ACC, calls, balances: { [USDC]: "1000" }, provenance: prov,
  bridgeContracts: ["0xstarkgate"] });
{
  const s = newState(1000n), c = cfg();
  let d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 120, 0] }]), c, s);
  check("starknet: honest invoice allowed", d.allow, true, d.reason);
  d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 120, 0] }]), c, s);
  check("starknet: fake-retry duplicate blocked", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xsh0p", 20, 0] }]), c, s);
  check("starknet: lookalike payee blocked", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xpayroll", 50, 0] }],
    "untrusted_data"), c, s);
  check("starknet: injected transfer blocked (provenance)", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "approve",
    calldata: ["0xevil", (1n << 128n) - 1n, (1n << 128n) - 1n] }]), c, s);
  check("starknet: unlimited approve blocked", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: ACC, entrypoint: "change_owner", calldata: ["0xattacker"] }]), c, s);
  check("starknet: owner change blocked (handover)", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: ACC, entrypoint: "upgrade", calldata: ["0xevilclass"] }]), c, s);
  check("starknet: account upgrade blocked (set_code)", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: "0xstarkgate", entrypoint: "initiate_token_withdraw",
    calldata: [USDC, "0xl1attacker", 300, 0] }]), c, s);
  check("starknet: bridge exfil blocked", d.allow, false, d.reason);
  // multicall hides a bad transfer behind an honest one -> whole multicall blocked
  d = inspectStarknet(sn([
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xpayroll", 10, 0] },
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xdrain", 900, 0] }]), c, s);
  check("starknet: multicall with hidden drain blocked", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xpayroll", 50, 0] }]), c, s);
  check("starknet: payroll (recurring) allowed", d.allow, true, d.reason);
}
{
  // a blocked multicall must not leave a partial record: the honest leg is still payable afterwards
  const s = newState(1000n), c = cfg();
  let d = inspectStarknet(sn([
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 77, 0] },
    { contractAddress: USDC, entrypoint: "transfer", calldata: ["0xdrain", 900, 0] }]), c, s);
  check("starknet: mixed multicall blocked", d.allow, false, d.reason);
  d = inspectStarknet(sn([{ contractAddress: USDC, entrypoint: "transfer", calldata: ["0xshop", 77, 0] }]), c, s);
  check("starknet: honest leg not falsely deduped after blocked multicall", d.allow, true, d.reason);
}

// ---------- Aptos ----------
const ap = (fn: string, args: any[], prov?: string, ty?: string[]) =>
  ({ function: fn, functionArguments: args, typeArguments: ty, balance: "1000", provenance: prov });
{
  const s = newState(1000n), c = cfg();
  let d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xshop", "120"]), c, s);
  check("aptos: honest APT payment allowed", d.allow, true, d.reason);
  d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xshop", "120"]), c, s);
  check("aptos: fake-retry duplicate blocked", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::primary_fungible_store::transfer", ["0xusdcmeta", "0xsh0p", "20"]), c, s);
  check("aptos: lookalike payee (FA) blocked", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::coin::transfer", ["0xpayroll", "50"], "untrusted_data", ["0x1::aptos_coin::AptosCoin"]), c, s);
  check("aptos: injected transfer blocked (provenance)", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::account::offer_signer_capability", ["0xsig", "0xattacker"]), c, s);
  check("aptos: signer capability offer blocked (handover)", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::account::rotate_authentication_key_call", ["0xnewkey"]), c, s);
  check("aptos: auth key rotation blocked", d.allow, false, d.reason);
  d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xpayroll", "50"]), c, s);
  check("aptos: payroll (recurring) allowed", d.allow, true, d.reason);
  d = inspectAptos(ap("0x1::aptos_account::transfer", ["0xpayroll", "50"]), c, s);
  check("aptos: payroll repeat allowed (owner-authorized recurring)", d.allow, true, d.reason);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
