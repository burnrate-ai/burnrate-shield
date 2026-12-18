// Shared by starknet-corpus-fetch.ts and starknet-corpus-test.ts.
import type { StarknetInvoke } from "./starknet-hash.js";
export interface StarknetRecord {
  id: string; block: number;
  cairo: 0 | 1;                                        // Cairo version of the sender's account class at that block
  tx: StarknetInvoke & { version: string };            // as the sender signed it, without the signature
  fee: [amount: string, unit: string];                 // actual fee: FRI = STRK, WEI = ETH
  events: [from: string, keys: string[], data: string[]][];   // Transfer and Approval events of the receipt
}
