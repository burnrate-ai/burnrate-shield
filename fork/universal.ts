// Builders for Universal Router calls, used by the capture script and the tests.
import { concatHex, encodeAbiParameters, encodeFunctionData, encodePacked, parseAbi, parseAbiParameters, type Hex } from "viem";
export const UNIVERSAL = "0x66a9893cc07d91d95644aedd05d03f95e1dba8af", ME = "0x0000000000000000000000000000000000000001", HERE = "0x0000000000000000000000000000000000000002", ALL = 1n << 255n, ETH = "0x0000000000000000000000000000000000000000";
type Part = [command: string, input: Hex];
const enc = (types: string, values: any[]) => encodeAbiParameters(parseAbiParameters(types) as any, values as any) as Hex;
export const execute = (parts: Part[], value = 0n) => ({ to: UNIVERSAL, value, data: encodeFunctionData({ abi: parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline)"]), args: [concatHex(parts.map(p => ("0x" + p[0]) as Hex)), parts.map(p => p[1]), 10n ** 10n] }) });
export const v2 = (to: string, n: bigint, min: bigint, path: string[], user = true): Part => ["08", enc("address, uint256, uint256, address[], bool", [to, n, min, path, user])];
export const v3 = (to: string, n: bigint, min: bigint, a: string, fee: number, b: string, user = true): Part => ["00", enc("address, uint256, uint256, bytes, bool", [to, n, min, encodePacked(["address", "uint24", "address"], [a as Hex, fee, b as Hex]), user])];
export const wrap = (to: string, n: bigint): Part => ["0b", enc("address, uint256", [to, n])], unwrap = (to: string, min: bigint): Part => ["0c", enc("address, uint256", [to, min])];
export const sweep = (t: string, to: string, min: bigint): Part => ["04", enc("address, address, uint256", [t, to, min])];
export const portion = (t: string, to: string, bips: bigint): Part => ["06", enc("address, address, uint256", [t, to, bips])];
// the hookless ETH/USDC pool at 0.05%
export const single = (usdc: string, buyUsdc: boolean, n: bigint, min: bigint) => ["06", enc("((address, address, uint24, int24, address) k, bool z, uint128 n, uint128 m, bytes h)", [{ k: [ETH, usdc, 500, 10, ETH], z: buyUsdc, n, m: min, h: "0x" }])] as Part;
export const settleAll = (t: string, max: bigint): Part => ["0c", enc("address, uint256", [t, max])], takeAll = (t: string, min: bigint): Part => ["0f", enc("address, uint256", [t, min])], take = (t: string, to: string, n: bigint): Part => ["0e", enc("address, address, uint256", [t, to, n])], settle = (t: string, n: bigint, user: boolean): Part => ["0b", enc("address, uint256, bool", [t, n, user])];
export const v4 = (actions: Part[]): Part => ["10", enc("bytes, bytes[]", [concatHex(actions.map(a => ("0x" + a[0]) as Hex)), actions.map(a => a[1])])];
export const commands = (data: string) => { const at = 10 + 2 * Number("0x" + data.slice(10, 74)); return data.slice(at + 64, at + 64 + 2 * Number("0x" + data.slice(at, at + 64))); };
