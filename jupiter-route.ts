// Jupiter v6 exact-input swaps, `route_v2` and `shared_accounts_route_v2`. Both start with fixed-size fields: the amount
// in, the quoted amount out, the slippage and the platform fee. The program reverts when the wallet would receive less,
// whatever pools the rest of the data names, so the route itself is not read.
// The older instructions put those fields AFTER a list of variable length. The program ignores extra bytes at the end, so
// reading them from the back could be fooled; they are left unread.
export const JUPITER = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
export interface JupiterSwap { authority: string; source: string; destination: string; mintIn: string; mintOut: string; amountIn: bigint; minOut: bigint; feeBps: number }

export function readJupiter(accounts: string[], data: Uint8Array): JupiterSwap | null {
  const kind = Buffer.from(data.subarray(0, 8)).toString("hex"), shared = kind === "d19853937cfed8e9";
  if (!shared && kind !== "bb64facc31c4af14") return null;
  const at = shared ? 9 : 8, view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < at + 22 || accounts.length < (shared ? 12 : 10)) throw new Error("truncated Jupiter instruction");
  const amountIn = view.getBigUint64(at, true), quoted = view.getBigUint64(at + 8, true), slippage = view.getUint16(at + 16, true), fee = view.getUint16(at + 18, true);
  if (slippage > 10000 || fee > 10000) throw new Error("malformed Jupiter instruction");
  const minOut = quoted * BigInt(10000 - slippage) / 10000n * BigInt(10000 - fee) / 10000n;
  if (shared) return { authority: accounts[1], source: accounts[2], destination: accounts[5], mintIn: accounts[6], mintOut: accounts[7], amountIn, minOut, feeBps: fee };
  // the optional destination account is given as the program's own id when it is not used
  return { authority: accounts[0], source: accounts[1], destination: accounts[7] === JUPITER ? accounts[2] : accounts[7], mintIn: accounts[3], mintOut: accounts[4], amountIn, minOut, feeBps: fee };
}
