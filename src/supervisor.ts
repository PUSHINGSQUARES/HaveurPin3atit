import { execFile, spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

import { adapterForFamily, buildAgentCommand } from "./adapters/types.js";
import type {
  AgentRecord,
  AuditFn,
  AuditResult,
  DeadlineFn,
  Isolation,
  ProcessExecFn,
  ProcessKillFn,
  ScheduleFn,
  SpawnFn,
  SpawnRequest,
  TerminateFn,
  WorktreePreparer,
} from "./types.js";

const execFileAsync = promisify(execFile);
const TAIL_LIMIT = 8192;
const TRANSCRIPT_LIMIT = 8192;
// Provider framing is finite: complete JSONL events may be at most 64 KiB,
// while xAI's unframed residual is retained only as the public tail.
const PROVIDER_EVENT_LIMIT = 65_536;
const PREPARATION_TIMEOUT_MS = 10_000;
const TERMINATION_OPERATION_TIMEOUT_MS = 5_000;
const CLOSE_CONFIRMATION_TIMEOUT_MS = 5_000;
const TRUNCATION_MARKER = "[Earlier content truncated]\n";

type TranscriptTurn = {
  assistant: string;
  answer?: string;
};

type Entry = {
  record: AgentRecord;
  process: ChildProcess | null;
  resolve: (record: AgentRecord) => void;
  completion: Promise<AgentRecord>;
  settled: boolean;
  cancelRequested: boolean;
  terminationRequested: boolean;
  terminationPromise?: Promise<void>;
  closePromise?: Promise<void>;
  resolveClose?: () => void;
  closeConfirmationPromise?: Promise<void>;
  processPid?: number;
  exitSeen: boolean;
  closed: boolean;
  providerLineBuffer: string;
  decodedOutput: string;
  protocolError?: string;
  protocolLineBuffer: string;
  transcript: TranscriptTurn[];
  executionCwd?: string;
  pendingAnswer?: {
    question: string;
    answer: string;
    resolve: () => void;
    reject: (error: Error) => void;
  };
  stdinMode?: "ignore" | "pipe";
  finalize?: () => Promise<void>;
  finalizationPromise?: Promise<void>;
  abortSignal?: AbortSignal;
  abortListener?: () => void;
  preparationController?: AbortController;
};

function tail(value: string): string {
  return value.length <= TAIL_LIMIT ? value : value.slice(-TAIL_LIMIT);
}

function cloneRecord(record: AgentRecord): AgentRecord {
  return {
    ...record,
    audit: { ...record.audit },
    finalization: { ...record.finalization },
  };
}

function defaultSpawnFn(command: string, args: readonly string[], options: Parameters<SpawnFn>[2]) {
  return nodeSpawn(command, [...args], {
    ...options,
    detached: process.platform !== "win32",
  });
}

type PathContainment = Pick<typeof import("node:path"), "isAbsolute" | "relative" | "sep">;

export function isPathInside(
  parent: string,
  child: string,
  pathApi: PathContainment = { isAbsolute, relative, sep },
): boolean {
  const value = pathApi.relative(parent, child);
  if (value === "") return true;
  if (pathApi.isAbsolute(value)) return false;
  if (value === ".." || value.startsWith(`..${pathApi.sep}`)) return false;
  return true;
}

const defaultPrepareWorktree: WorktreePreparer = async ({ id, baseCwd, signal, timeoutMs }) => {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(id) || id.startsWith("-")) throw new Error("Unsafe child identity.");
  signal.throwIfAborted();
  const trustedCwd = await realpath(baseCwd);
  signal.throwIfAborted();
  const { stdout } = await execFileAsync("git", ["-C", trustedCwd, "rev-parse", "--show-toplevel"], { signal, timeout: timeoutMs });
  const repository = await realpath(stdout.trim());
  signal.throwIfAborted();
  if (!isPathInside(repository, trustedCwd)) throw new Error("Session cwd is outside its Git repository.");
  const root = join(repository, ".pi-agent-worktrees");
  await mkdir(root, { recursive: true });
  signal.throwIfAborted();
  const canonicalRoot = await realpath(root);
  if (!isPathInside(repository, canonicalRoot)) throw new Error("Worktree root escaped its Git repository.");
  const cwd = join(canonicalRoot, id);
  if (!isPathInside(canonicalRoot, cwd) || cwd.startsWith("-")) throw new Error("Unsafe worktree path.");
  const branch = `subagent-${id}`;
  await execFileAsync("git", ["-C", repository, "worktree", "add", "-b", branch, "--", cwd], { cwd: repository, signal, timeout: timeoutMs });
  signal.throwIfAborted();
  return { cwd, finalize: async () => undefined };
};

const defaultSchedule: ScheduleFn = (callback, delayMs) => setTimeout(callback, delayMs);

const defaultDeadline: DeadlineFn = <T>(operation: Promise<T>, timeoutMs: number, error: Error): Promise<T> =>
  new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(error), timeoutMs);
    operation.then(
      (value) => { clearTimeout(timer); resolvePromise(value); },
      (failure) => { clearTimeout(timer); rejectPromise(failure); },
    );
  });

const defaultProcessExec: ProcessExecFn = async (command, args) => {
  await execFileAsync(command, [...args]);
};

const defaultProcessKill: ProcessKillFn = (target, signal) => {
  process.kill(target, signal);
};

const defaultTerminate: TerminateFn = ({ child, target, graceMs, schedule, isClosed, platform, processExec, processKill }) => {
  if (platform === "win32") {
    void processExec("taskkill", ["/PID", String(target), "/T"]).catch(() => undefined);
    return new Promise((resolvePromise) => {
      schedule(() => {
        void processExec("taskkill", ["/PID", String(target), "/T", "/F"])
          .catch(() => undefined)
          .then(resolvePromise);
      }, graceMs);
    });
  }
  try {
    processKill(target, "SIGTERM");
  } catch {
    if (!isClosed()) child.kill("SIGTERM");
  }
  return new Promise((resolvePromise) => {
    schedule(() => {
      try {
        processKill(target, "SIGKILL");
      } catch {
        // The original process group may already be gone.
      }
      resolvePromise();
    }, graceMs);
  });
};

export class AgentSupervisor {
  private readonly entries = new Map<string, Entry>();
  private readonly spawnFn: SpawnFn;
  private readonly auditFn?: AuditFn;
  private readonly prepareWorktree: WorktreePreparer;
  private readonly terminateFn: TerminateFn;
  private readonly scheduleFn: ScheduleFn;
  private readonly graceMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly processExecFn: ProcessExecFn;
  private readonly processKillFn: ProcessKillFn;
  private readonly deadlineFn: DeadlineFn;
  private readonly preparationTimeoutMs: number;
  private readonly terminationOperationTimeoutMs: number;
  private readonly closeConfirmationMs: number;
  private readonly cwd: string;
  private readonly sessionNonce = randomBytes(8).toString("hex");
  private sequence = 0;
  private shuttingDown = false;

  constructor(options: {
    spawnFn?: SpawnFn;
    auditFn?: AuditFn;
    prepareWorktree?: WorktreePreparer;
    terminateFn?: TerminateFn;
    scheduleFn?: ScheduleFn;
    graceMs?: number;
    platform?: NodeJS.Platform;
    processExecFn?: ProcessExecFn;
    processKillFn?: ProcessKillFn;
    deadlineFn?: DeadlineFn;
    preparationTimeoutMs?: number;
    terminationOperationTimeoutMs?: number;
    closeConfirmationMs?: number;
    cwd: string;
  }) {
    this.spawnFn = options.spawnFn ?? defaultSpawnFn;
    this.auditFn = options.auditFn;
    this.prepareWorktree = options.prepareWorktree ?? defaultPrepareWorktree;
    this.terminateFn = options.terminateFn ?? defaultTerminate;
    this.scheduleFn = options.scheduleFn ?? defaultSchedule;
    this.graceMs = options.graceMs ?? 1500;
    this.platform = options.platform ?? process.platform;
    this.processExecFn = options.processExecFn ?? defaultProcessExec;
    this.processKillFn = options.processKillFn ?? defaultProcessKill;
    this.deadlineFn = options.deadlineFn ?? defaultDeadline;
    this.preparationTimeoutMs = options.preparationTimeoutMs ?? PREPARATION_TIMEOUT_MS;
    this.terminationOperationTimeoutMs = options.terminationOperationTimeoutMs ?? TERMINATION_OPERATION_TIMEOUT_MS;
    this.closeConfirmationMs = options.closeConfirmationMs ?? CLOSE_CONFIRMATION_TIMEOUT_MS;
    this.cwd = options.cwd;
  }

  async spawn(request: SpawnRequest, trustedCwd = this.cwd): Promise<AgentRecord> {
    if (this.shuttingDown) throw new Error("Agent supervisor is shutting down.");
    const id = `agent-${this.sessionNonce}-${++this.sequence}`;
    const isolation: Isolation = request.isolation ?? "worktree";
    const record: AgentRecord = {
      id,
      family: request.family,
      adapter: adapterForFamily(request.family),
      task: request.task,
      cwd: trustedCwd,
      worktree: trustedCwd,
      isolation,
      pid: null,
      status: "starting",
      phase: "preparing",
      startedAt: Date.now(),
      output: "",
      answerTurns: 0,
      processRuns: 0,
      audit: { status: "not_requested" },
      finalization: { status: isolation === "worktree" ? "pending" : "not_required" },
    };
    let resolveCompletion!: (record: AgentRecord) => void;
    const completion = new Promise<AgentRecord>((resolvePromise) => { resolveCompletion = resolvePromise; });
    const entry: Entry = {
      record,
      process: null,
      resolve: resolveCompletion,
      completion,
      settled: false,
      cancelRequested: false,
      terminationRequested: false,
      exitSeen: false,
      closed: false,
      providerLineBuffer: "",
      decodedOutput: "",
      protocolLineBuffer: "",
      transcript: [],
      abortSignal: request.signal,
    };
    this.entries.set(id, entry);
    if (request.signal) {
      entry.abortListener = () => { this.kill(id); };
      if (request.signal.aborted) entry.cancelRequested = true;
      else request.signal.addEventListener("abort", entry.abortListener, { once: true });
    }

    try {
      if (isolation === "worktree") {
        const preparationController = new AbortController();
        entry.preparationController = preparationController;
        const preparation = Promise.resolve(this.prepareWorktree({
          id,
          baseCwd: trustedCwd,
          signal: preparationController.signal,
          timeoutMs: this.preparationTimeoutMs,
        }));
        const prepared = await this.deadlineFn(
          preparation,
          this.preparationTimeoutMs,
          new Error(`Preparation timed out after ${this.preparationTimeoutMs}ms.`),
        );
        entry.preparationController = undefined;
        record.worktree = prepared.cwd;
        entry.finalize = prepared.finalize;
      }
      if (entry.cancelRequested) {
        await this.finalize(entry, "cancelled", null, null);
        return cloneRecord(record);
      }
      const executionCwd = isolation === "worktree" ? record.worktree : trustedCwd;
      entry.executionCwd = executionCwd;
      this.launchProcess(entry, request.task);
      if (entry.cancelRequested) this.requestTermination(entry);
    } catch (error) {
      entry.preparationController?.abort();
      entry.preparationController = undefined;
      const message = error instanceof Error ? error.message : String(error);
      record.error = tail(message);
      if (message.startsWith("Preparation timed out")) {
        record.finalization = { status: "failed", error: message };
      }
      await this.finalize(entry, entry.cancelRequested ? "cancelled" : "failed", null, null);
    }
    return cloneRecord(record);
  }

  list(): AgentRecord[] {
    return [...this.entries.values()].map(({ record }) => cloneRecord(record));
  }

  get(id: string): AgentRecord {
    return cloneRecord(this.requireEntry(id).record);
  }

  wait(id: string): Promise<AgentRecord> {
    return this.requireEntry(id).completion.then(cloneRecord);
  }

  livePids(): number[] {
    return [...this.entries.values()].flatMap(({ record }) => record.pid === null ? [] : [record.pid]);
  }

  async answer(id: string, answer: string): Promise<void> {
    const entry = this.requireEntry(id);
    if (entry.record.status !== "paused") throw new Error(`Agent ${id} is not waiting for an answer.`);
    if (!entry.record.question) throw new Error(`Agent ${id} has no pending question.`);
    if (entry.pendingAnswer) throw new Error(`Agent ${id} already has an answer queued.`);
    const queued = new Promise<void>((resolvePromise, rejectPromise) => {
      entry.pendingAnswer = {
        question: entry.record.question!,
        answer,
        resolve: resolvePromise,
        reject: rejectPromise,
      };
    });
    if (entry.closed) void this.launchContinuation(entry);
    await queued;
  }

  kill(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.settled) return false;
    if (entry.cancelRequested) return true;
    entry.cancelRequested = true;
    entry.preparationController?.abort();
    if (!entry.process) entry.record.phase = "finalizing";
    if (entry.process) this.requestTermination(entry);
    if (entry.closed) {
      void this.finishCancellation(entry);
    }
    return true;
  }

  async killAll(): Promise<void> {
    this.shuttingDown = true;
    const pending = [...this.entries.entries()].filter(([, entry]) => !entry.settled);
    for (const [id] of pending) this.kill(id);
    await Promise.all(pending.map(([, entry]) => entry.completion));
  }

  async audit(id: string): Promise<AuditResult> {
    const entry = this.requireEntry(id);
    if (!entry.settled) throw new Error(`Agent ${id} is still running.`);
    entry.record.audit = { status: "running", requestedAt: Date.now() };
    try {
      const result = this.auditFn
        ? await this.auditFn(cloneRecord(entry.record))
        : { passed: entry.record.status === "completed", summary: entry.record.status === "completed" ? "Completed without a process error." : "The child did not complete successfully." };
      entry.record.audit = { status: result.passed ? "passed" : "failed", summary: result.summary, requestedAt: entry.record.audit.requestedAt, finishedAt: Date.now() };
      return result;
    } catch (error) {
      const summary = error instanceof Error ? error.message : String(error);
      entry.record.audit = { status: "failed", summary, requestedAt: entry.record.audit.requestedAt, finishedAt: Date.now() };
      return { passed: false, summary };
    }
  }

  private requestTermination(entry: Entry): void {
    if (entry.terminationRequested || !entry.process) return;
    entry.terminationRequested = true;
    entry.record.phase = "terminating";
    const pid = entry.processPid;
    if (pid == null) return;
    try {
      entry.terminationPromise = Promise.resolve(this.terminateFn({
        child: entry.process,
        target: this.platform === "win32" ? pid : -pid,
        graceMs: this.graceMs,
        schedule: this.scheduleFn,
        isClosed: () => entry.closed,
        platform: this.platform,
        processExec: async (command, args) => {
          const message = `${command} timed out after ${this.terminationOperationTimeoutMs}ms.`;
          try {
            await this.deadlineFn(
              this.processExecFn(command, args),
              this.terminationOperationTimeoutMs,
              new Error(message),
            );
          } catch (error) {
            const failure = error instanceof Error ? error.message : String(error);
            const detail = failure === message ? message : `${message} ${failure}`;
            entry.record.error = tail(`${entry.record.error ?? ""}\n${detail}`);
            throw error;
          }
        },
        processKill: this.processKillFn,
      })).catch(() => undefined);
    } catch {
      entry.terminationPromise = Promise.resolve();
    }
    entry.closeConfirmationPromise = entry.terminationPromise.then(() => this.confirmProcessClose(entry));
  }

  private launchProcess(entry: Entry, task: string): void {
    if (!entry.executionCwd) throw new Error("Agent execution cwd is unavailable.");
    const built = buildAgentCommand(entry.record.family, task, entry.executionCwd);
    entry.stdinMode = built.stdin;
    entry.closed = false;
    entry.exitSeen = false;
    entry.terminationRequested = false;
    entry.terminationPromise = undefined;
    entry.closeConfirmationPromise = undefined;
    entry.closePromise = new Promise<void>((resolvePromise) => {
      entry.resolveClose = resolvePromise;
    });
    entry.providerLineBuffer = "";
    entry.protocolLineBuffer = "";
    const child = this.spawnFn(built.command, built.args, {
      cwd: entry.executionCwd,
      env: process.env,
      stdio: [built.stdin, "pipe", "pipe"],
    });
    entry.process = child;
    entry.processPid = child.pid;
    entry.record.pid = child.pid ?? null;
    entry.record.status = "running";
    entry.record.phase = "running";
    entry.record.exitCode = undefined;
    entry.record.signal = undefined;
    entry.record.processRuns += 1;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string | Buffer) => {
      if (entry.process === child) this.consumeOutput(entry, String(chunk));
    });
    child.stderr?.on("data", (chunk: string | Buffer) => {
      if (entry.settled || entry.process !== child) return;
      entry.record.error = tail(`${entry.record.error ?? ""}${String(chunk)}`);
    });
    child.once("error", (error) => {
      if (entry.settled || entry.process !== child) return;
      entry.record.error = tail(error.message);
    });
    child.once("exit", (code, signal) => {
      if (entry.settled || entry.process !== child) return;
      entry.exitSeen = true;
      entry.record.exitCode = code;
      entry.record.signal = signal;
      if (entry.record.status !== "paused") entry.record.phase = "finalizing";
    });
    child.once("close", (code, signal) => {
      if (entry.process !== child) return;
      entry.resolveClose?.();
      if (entry.settled) return;
      void this.handleClose(entry, code, signal);
    });
  }

  private async confirmProcessClose(entry: Entry): Promise<void> {
    if (entry.closed || entry.settled || !entry.closePromise) return;
    const message = "Process tree termination could not be confirmed before timeout.";
    try {
      await this.deadlineFn(entry.closePromise, this.closeConfirmationMs, new Error(message));
    } catch {
      if (entry.closed || entry.settled) return;
      entry.record.error = tail(`${entry.record.error ?? ""}\n${message}`);
      await this.finalize(
        entry,
        "failed",
        entry.record.exitCode ?? null,
        entry.record.signal ?? null,
        true,
      );
    }
  }

  private async handleClose(entry: Entry, code: number | null, signal: NodeJS.Signals | null): Promise<void> {
    if (!entry.cancelRequested && !entry.terminationRequested) this.flushProviderOutput(entry);
    entry.closed = true;
    entry.record.pid = null;
    entry.record.exitCode ??= code;
    entry.record.signal ??= signal;
    if (entry.cancelRequested) {
      await this.finishCancellation(entry);
      return;
    }
    if (entry.protocolError) {
      await entry.terminationPromise;
      await this.finalize(entry, "failed", entry.record.exitCode ?? null, entry.record.signal ?? null);
      return;
    }
    if (entry.pendingAnswer) {
      await this.launchContinuation(entry);
      return;
    }
    if (entry.record.status === "paused" && entry.record.question) {
      entry.record.phase = "paused";
      return;
    }
    const outcome = entry.record.exitCode === 0 ? "completed" : "failed";
    await this.finalize(entry, outcome, entry.record.exitCode ?? null, entry.record.signal ?? null);
  }

  private async launchContinuation(entry: Entry): Promise<void> {
    const pending = entry.pendingAnswer;
    if (!pending || !entry.closed) return;
    entry.pendingAnswer = undefined;
    if (entry.cancelRequested) {
      pending.reject(new Error(`Agent ${entry.record.id} was cancelled before continuation launch.`));
      await this.finalize(entry, "cancelled", entry.record.exitCode ?? null, entry.record.signal ?? null);
      return;
    }
    this.recordAnswer(entry, pending.question, pending.answer);
    const transcript = this.renderTranscript(entry.transcript);
    const prompt = [
      "Continue the original task after a user answer.",
      "",
      "Original task:",
      entry.record.task,
      "",
      "Conversation transcript:",
      transcript,
    ].join("\n");
    try {
      this.launchProcess(entry, prompt);
      entry.record.answerTurns += 1;
      entry.record.question = undefined;
      pending.resolve();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      entry.record.error = tail(failure.message);
      pending.reject(failure);
      await this.finalize(entry, "failed", null, null);
    }
  }

  private rejectPendingAnswer(entry: Entry, error: Error): void {
    const pending = entry.pendingAnswer;
    if (!pending) return;
    entry.pendingAnswer = undefined;
    pending.reject(error);
  }

  private async finishCancellation(entry: Entry): Promise<void> {
    this.rejectPendingAnswer(entry, new Error(`Agent ${entry.record.id} was cancelled before continuation launch.`));
    await entry.terminationPromise;
    await this.finalize(entry, "cancelled", entry.record.exitCode ?? null, entry.record.signal ?? null);
  }

  private consumeOutput(entry: Entry, chunk: string): void {
    if (entry.settled) return;
    entry.record.output = tail(`${entry.record.output}${chunk}`);
    if (entry.cancelRequested || entry.terminationRequested) return;
    const combined = `${entry.providerLineBuffer}${chunk}`;
    const lines = combined.split(/\r?\n/);
    const residual = lines.pop() ?? "";
    for (const line of lines) {
      if (entry.record.family === "codex" && Buffer.byteLength(line, "utf8") > PROVIDER_EVENT_LIMIT) {
        this.failProviderProtocol(entry, `Codex provider event exceeded ${PROVIDER_EVENT_LIMIT} bytes.`);
        return;
      }
      this.decodeProviderLine(entry, line);
    }
    if (entry.record.family === "codex" && Buffer.byteLength(residual, "utf8") > PROVIDER_EVENT_LIMIT) {
      this.failProviderProtocol(entry, `Codex provider event exceeded ${PROVIDER_EVENT_LIMIT} bytes.`);
      return;
    }
    entry.providerLineBuffer = entry.record.family === "codex" ? residual : tail(residual);
  }

  private flushProviderOutput(entry: Entry): void {
    if (entry.providerLineBuffer) this.decodeProviderLine(entry, entry.providerLineBuffer);
    entry.providerLineBuffer = "";
    if (entry.protocolLineBuffer) this.scanProtocolLine(entry, entry.protocolLineBuffer);
    entry.protocolLineBuffer = "";
  }

  private decodeProviderLine(entry: Entry, line: string): void {
    if (entry.record.family === "codex") {
      try {
        const event = JSON.parse(line) as { type?: unknown; item?: { type?: unknown; text?: unknown } };
        if (event.type !== "item.completed" || event.item?.type !== "agent_message" || typeof event.item.text !== "string") return;
        this.consumeDecodedText(entry, event.item.text);
      } catch {
        const trimmed = line.trimStart();
        if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) this.consumeDecodedText(entry, line);
        return;
      }
      return;
    }
    this.consumeDecodedText(entry, line);
  }

  private consumeDecodedText(entry: Entry, text: string): void {
    if (!text) return;
    entry.decodedOutput = tail(`${entry.decodedOutput}${entry.decodedOutput ? "\n" : ""}${text}`);
    entry.transcript.push({ assistant: text });
    this.trimTranscript(entry);
    const decoded = `${entry.protocolLineBuffer}${text}\n`;
    const lines = decoded.split(/\r?\n/);
    entry.protocolLineBuffer = lines.pop() ?? "";
    for (const line of lines) this.scanProtocolLine(entry, line);
  }

  private failProviderProtocol(entry: Entry, message: string): void {
    entry.protocolError = message;
    entry.providerLineBuffer = "";
    entry.record.error = tail(`${entry.record.error ?? ""}\n${message}`);
    this.requestTermination(entry);
  }

  private scanProtocolLine(entry: Entry, line: string): void {
    const match = /^NEEDS_YOU:\s*(.+)$/.exec(line.trim());
    if (!match || entry.pendingAnswer || entry.cancelRequested || entry.settled) return;
    entry.record.status = "paused";
    entry.record.phase = "paused";
    entry.record.question = match[1];
  }

  private recordAnswer(entry: Entry, question: string, answer: string): void {
    for (let index = entry.transcript.length - 1; index >= 0; index -= 1) {
      const turn = entry.transcript[index];
      if (turn.answer === undefined && turn.assistant.includes(`NEEDS_YOU: ${question}`)) {
        turn.answer = answer;
        this.trimTranscript(entry);
        return;
      }
    }
    entry.transcript.push({ assistant: `NEEDS_YOU: ${question}`, answer });
    this.trimTranscript(entry);
  }

  private trimTranscript(entry: Entry): void {
    while (entry.transcript.length > 1 && this.renderTranscript(entry.transcript).length > TRANSCRIPT_LIMIT) {
      entry.transcript.shift();
    }
    if (this.renderTranscript(entry.transcript).length <= TRANSCRIPT_LIMIT) return;
    const turn = entry.transcript[0];
    const roleOverhead = "Assistant:\n".length + (turn.answer === undefined ? 0 : "\n\nUser:\n".length);
    const available = Math.max(0, TRANSCRIPT_LIMIT - roleOverhead);
    if (turn.answer === undefined) {
      turn.assistant = this.truncateTail(turn.assistant, available);
      return;
    }
    let assistantBudget: number;
    let answerBudget: number;
    const smallShare = Math.floor(available / 3);
    if (turn.answer.length <= smallShare) {
      answerBudget = turn.answer.length;
      assistantBudget = available - answerBudget;
    } else if (turn.assistant.length <= smallShare) {
      assistantBudget = turn.assistant.length;
      answerBudget = available - assistantBudget;
    } else {
      assistantBudget = Math.floor(available * 0.4);
      answerBudget = available - assistantBudget;
    }
    turn.assistant = this.truncateTail(turn.assistant, assistantBudget);
    turn.answer = this.truncateTail(turn.answer, answerBudget);
  }

  private renderTranscript(transcript: TranscriptTurn[]): string {
    return transcript.map((turn) => [
      `Assistant:\n${turn.assistant}`,
      ...(turn.answer === undefined ? [] : [`User:\n${turn.answer}`]),
    ].join("\n\n")).join("\n\n");
  }

  private truncateTail(value: string, limit: number): string {
    if (value.length <= limit) return value;
    if (limit <= TRUNCATION_MARKER.length) return TRUNCATION_MARKER.slice(0, limit);
    return `${TRUNCATION_MARKER}${value.slice(-(limit - TRUNCATION_MARKER.length))}`;
  }

  private async finalize(
    entry: Entry,
    outcome: "completed" | "failed" | "cancelled",
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    preservePid = false,
  ): Promise<void> {
    if (entry.finalizationPromise) return entry.finalizationPromise;
    entry.finalizationPromise = (async () => {
      entry.record.phase = "finalizing";
      entry.record.status = outcome;
      entry.record.exitCode = exitCode;
      entry.record.signal = signal;
      entry.record.result = entry.decodedOutput.trim();
      if (entry.record.error !== undefined) entry.record.error = entry.record.error.trim();
      entry.record.finishedAt = Date.now();
      if (!preservePid) entry.record.pid = null;
      if (entry.record.isolation === "worktree" && entry.finalize) {
        try {
          await entry.finalize();
          entry.record.finalization = { status: "retained" };
        } catch (error) {
          entry.record.finalization = { status: "failed", error: error instanceof Error ? error.message : String(error) };
        }
      } else if (entry.record.isolation === "none") {
        entry.record.finalization = { status: "not_required" };
      }
      if (entry.abortSignal && entry.abortListener) entry.abortSignal.removeEventListener("abort", entry.abortListener);
      entry.record.phase = "terminal";
      entry.settled = true;
      entry.resolve(cloneRecord(entry.record));
    })();
    return entry.finalizationPromise;
  }

  private requireEntry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown agent: ${id}`);
    return entry;
  }
}
