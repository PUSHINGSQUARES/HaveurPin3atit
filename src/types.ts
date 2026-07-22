import type { ChildProcess, SpawnOptions } from "node:child_process";

export type AgentFamily = "codex" | "grok" | "composer";
export type AgentAdapter = "codex" | "xai";
export type AgentStatus = "starting" | "running" | "paused" | "completed" | "failed" | "cancelled";
export type AgentPhase = "preparing" | "running" | "paused" | "terminating" | "finalizing" | "terminal";
export type Isolation = "none" | "worktree";
export type AuditStatus = "not_requested" | "running" | "passed" | "failed";
export type FinalizationStatus = "pending" | "not_required" | "retained" | "failed";

export type AuditResult = {
  passed: boolean;
  summary: string;
};

export type AgentAudit = {
  status: AuditStatus;
  summary?: string;
  requestedAt?: number;
  finishedAt?: number;
};

export type AgentRecord = {
  id: string;
  family: AgentFamily;
  adapter: AgentAdapter;
  task: string;
  cwd: string;
  worktree: string;
  isolation: Isolation;
  pid: number | null;
  status: AgentStatus;
  phase: AgentPhase;
  startedAt: number;
  finishedAt?: number;
  output: string;
  result?: string;
  error?: string;
  question?: string;
  answerTurns: number;
  processRuns: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  audit: AgentAudit;
  finalization: {
    status: FinalizationStatus;
    error?: string;
  };
};

export type SpawnRequest = {
  family: AgentFamily;
  task: string;
  isolation?: Isolation;
  signal?: AbortSignal;
};

export type AgentSpawnOptions = Omit<SpawnOptions, "stdio"> & {
  cwd: string;
  stdio: ["ignore" | "pipe", "pipe", "pipe"];
};

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: AgentSpawnOptions,
) => ChildProcess;

export type AuditFn = (record: Readonly<AgentRecord>) => Promise<AuditResult>;

export type WorktreePrepareRequest = {
  id: string;
  baseCwd: string;
  signal: AbortSignal;
  timeoutMs: number;
};

export type PreparedWorktree = {
  cwd: string;
  finalize: () => Promise<void>;
};

export type WorktreePreparer = (
  request: WorktreePrepareRequest,
) => Promise<PreparedWorktree>;

export type ScheduleFn = (callback: () => void, delayMs: number) => unknown;

export type DeadlineFn = <T>(
  operation: Promise<T>,
  timeoutMs: number,
  error: Error,
) => Promise<T>;

export type ProcessExecFn = (
  command: string,
  args: readonly string[],
) => Promise<void>;

export type ProcessKillFn = (
  target: number,
  signal: NodeJS.Signals,
) => void;

export type TerminationRequest = {
  child: ChildProcess;
  target: number;
  graceMs: number;
  schedule: ScheduleFn;
  isClosed: () => boolean;
  platform: NodeJS.Platform;
  processExec: ProcessExecFn;
  processKill: ProcessKillFn;
};

export type TerminateFn = (request: TerminationRequest) => void | Promise<void>;
