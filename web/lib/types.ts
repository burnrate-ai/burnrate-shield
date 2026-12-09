// Shapes shared by the API route and the browser. No secrets in here.

export type StepStatus = "pass" | "fail" | "skipped" | "not_reached" | "running";
export type StepId = "quote" | "market" | "safety" | "policy" | "verdict";

export interface StepFact { label: string; value: string; source?: string; ok?: boolean }

export interface PipelineStep {
  id: StepId;
  title: string;
  status: StepStatus;
  summary?: string;
  facts: StepFact[];
  data?: Record<string, number | string | boolean | null>;
}

export interface TokenRef { mint: string; symbol: string }

export interface CheckRequest {
  inputMint: string;          // "SOL" | "USDC" | "USDT" | mint
  outputMint: string;         // "USDC" | "JUP" | "BONK" | "NEWEST" | mint
  amount: number;             // UI units of the input token
  balance: number;            // wallet balance of the input token, UI units
  provenance: "owner" | "untrusted_data";
  tamperPct?: number;         // 0–60, simulation only
}

export type CheckEvent =
  | { type: "meta"; input: TokenRef; output: TokenRef & { pool?: { name: string; address: string; createdAt: string | null; reserveUsd: number | null } };
      config: { maxDeviationBps: number; maxSwapFractionBps: number; minLiquidityUsd: number; maxTop10HolderPct: number }; startedAt: string }
  | { type: "step"; step: PipelineStep }
  | { type: "verdict"; allow: boolean; reason: string; evidence: string[]; steps: PipelineStep[]; durationMs: number; finishedAt: string }
  | { type: "error"; message: string };
