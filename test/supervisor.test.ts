import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";

import { buildCodexCommand } from "../src/adapters/codex.js";
import { buildXaiCommand } from "../src/adapters/xai.js";
import { AgentSupervisor, isPathInside } from "../src/supervisor.js";
import type { AgentFamily, ProcessExecFn, ProcessKillFn, SpawnFn, TerminateFn, WorktreePrepareRequest, WorktreePreparer } from "../src/types.js";

const FAMILIES = ["codex", "grok", "composer"] as const;
const execFileAsync = promisify(execFile);

function providerText(family: AgentFamily, text: string, trailingNewline = true): string {
  if (family !== "codex") return `${text}${trailingNewline ? "\n" : ""}`;
  const event = JSON.stringify({
    type: "item.completed",
    item: { id: "item_1", type: "agent_message", text },
  });
  return `${event}${trailingNewline ? "\n" : ""}`;
}

function transcriptPayload(prompt: string): string {
  return prompt.split("Conversation transcript:\n", 2)[1] ?? "";
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

class FakeChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly writes: string[] = [];
  readonly stdin = new Writable({
    write: (chunk, _encoding, callback) => {
      this.writes.push(String(chunk));
      callback();
    },
  });
  readonly pid: number;
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  ignoreTerm = false;

  constructor(pid: number) {
    super();
    this.pid = pid;
  }

  kill(signal: NodeJS.Signals = "SIGTERM") {
    this.killed = true;
    this.signalCode = signal;
    if (!(this.ignoreTerm && signal === "SIGTERM")) queueMicrotask(() => this.finish(null, signal));
    return true;
  }

  output(text: string) {
    this.stdout.write(text);
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emitExit(code, signal);
    this.emitClose(code, signal);
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null) {
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

function makeHarness(options: { failPreparation?: boolean } = {}) {
  const children: FakeChild[] = [];
  const calls: Array<{ command: string; args: readonly string[]; cwd: string; stdin: string | undefined }> = [];
  const preparations: WorktreePrepareRequest[] = [];
  const finalizers = new Map<string, ReturnType<typeof vi.fn<[], Promise<undefined>>>>();
  const spawnFn: SpawnFn = (command, args, spawnOptions) => {
    const child = new FakeChild(4100 + children.length);
    children.push(child);
    calls.push({ command, args: [...args], cwd: spawnOptions.cwd, stdin: spawnOptions.stdio?.[0] });
    return child as unknown as ChildProcess;
  };
  const prepareWorktree: WorktreePreparer = async (request) => {
    preparations.push(request);
    if (options.failPreparation) throw new Error("worktree unavailable");
    const finalize = vi.fn(async () => undefined);
    finalizers.set(request.id, finalize);
    return { cwd: `/tmp/prepared/${request.id}`, finalize };
  };
  return { children, calls, preparations, finalizers, spawnFn, prepareWorktree };
}

function createSupervisor(harness: ReturnType<typeof makeHarness>, auditFn?: (record: unknown) => Promise<{ passed: boolean; summary: string }>) {
  return new AgentSupervisor({
    spawnFn: harness.spawnFn,
    prepareWorktree: harness.prepareWorktree,
    cwd: "/tmp/session",
    auditFn,
    terminateFn: ({ child }) => { child.kill("SIGTERM"); },
  });
}

async function spawnOne(family: AgentFamily, harness = makeHarness()) {
  const supervisor = createSupervisor(harness);
  const child = await supervisor.spawn({ family, task: "inspect" });
  return { child, harness, supervisor };
}

describe("adapter commands", () => {
  it.each(["help", "review", "-dangerous-looking-task"])('keeps Codex task %j after the end-of-options delimiter', (task) => {
    expect(buildCodexCommand(task, "/tmp/job")).toEqual({
      command: "codex",
      args: ["exec", "--json", "--", task],
      stdin: "ignore",
    });
  });

  it.each(["grok", "composer"] as const)("maps %s to the shared xAI command", (family) => {
    expect(buildXaiCommand(family, "review this", "/tmp/job")).toEqual({
      command: "grok",
      args: ["--cwd", "/tmp/job", "--single", "review this"],
      stdin: "ignore",
    });
  });
});

describe("AgentSupervisor isolation", () => {
  it("applies Windows-aware containment without accepting cross-drive paths", () => {
    expect(isPathInside("C:\\repo", "C:\\repo\\child", win32)).toBe(true);
    expect(isPathInside("C:\\repo", "C:\\repo\\..\\outside", win32)).toBe(false);
    expect(isPathInside("C:\\repo", "D:\\outside", win32)).toBe(false);
    expect(isPathInside("C:\\repo", "D:\\junction-target", win32)).toBe(false);
  });

  it.each(FAMILIES)("launches %s only in its prepared worktree", async (family) => {
    const { child, harness } = await spawnOne(family);
    const preparedCwd = `/tmp/prepared/${child.id}`;

    expect(child).toMatchObject({ cwd: "/tmp/session", worktree: preparedCwd });
    expect(harness.preparations).toEqual([expect.objectContaining({
      id: child.id,
      baseCwd: "/tmp/session",
      signal: expect.any(AbortSignal),
      timeoutMs: 10_000,
    })]);
    expect(harness.calls[0].cwd).toBe(preparedCwd);
    if (family === "codex") {
      expect(harness.calls[0]).toMatchObject({ command: "codex", args: ["exec", "--json", "--", "inspect"], stdin: "ignore" });
    } else {
      expect(harness.calls[0]).toMatchObject({ command: "grok", args: ["--cwd", preparedCwd, "--single", "inspect"], stdin: "ignore" });
    }
  });

  it.each(FAMILIES)("fails closed when %s worktree preparation fails", async (family) => {
    const harness = makeHarness({ failPreparation: true });
    const supervisor = createSupervisor(harness);

    const child = await supervisor.spawn({ family, task: "inspect" });
    const result = await supervisor.wait(child.id);

    expect(harness.calls).toEqual([]);
    expect(result).toMatchObject({ status: "failed", error: "worktree unavailable", pid: null });
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("prepares distinct worktrees for parallel %s children", async (family) => {
    const harness = makeHarness();
    const supervisor = createSupervisor(harness);
    const [first, second] = await Promise.all([
      supervisor.spawn({ family, task: "one" }),
      supervisor.spawn({ family, task: "two" }),
    ]);

    expect(first.worktree).not.toBe(second.worktree);
    expect(harness.calls.map((call) => call.cwd)).toEqual([first.worktree, second.worktree]);
    expect(supervisor.livePids()).toEqual([4100, 4101]);

    harness.children[1].finish(0);
    harness.children[0].finish(0);
    await Promise.all([supervisor.wait(first.id), supervisor.wait(second.id)]);
    expect(supervisor.livePids()).toEqual([]);
    expect(harness.finalizers.get(first.id)).toHaveBeenCalledTimes(1);
    expect(harness.finalizers.get(second.id)).toHaveBeenCalledTimes(1);
  });
});

describe("AgentSupervisor lifecycle by label", () => {
  it.each(FAMILIES)("completes and cleans a %s child", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output("finished\n");
    harness.children[0].finish(0);

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({
      family,
      status: "completed",
      result: "finished",
      pid: null,
    });
    expect(harness.finalizers.get(child.id)).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("queues an answer until %s closes and launches exactly one continuation", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "NEEDS_YOU: Which branch?"));
    expect(supervisor.get(child.id)).toMatchObject({ status: "paused", question: "Which branch?" });
    harness.children[0].emitExit(0);
    const answered = supervisor.answer(child.id, "main exactly");
    expect(harness.children[0].writes).toEqual([]);
    expect(harness.calls).toHaveLength(1);
    harness.children[0].emitClose(0);
    await answered;

    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1]).toMatchObject({ cwd: child.worktree, stdin: "ignore" });
    const prompt = harness.calls[1].args.at(-1)!;
    expect(prompt).toContain("Original task:\ninspect");
    expect(prompt).toContain("Assistant:\nNEEDS_YOU: Which branch?");
    expect(prompt).toContain("User:\nmain exactly");
    expect(prompt).not.toContain('"type":"item.completed"');
    expect(supervisor.get(child.id)).toMatchObject({ status: "running", question: undefined, answerTurns: 1, processRuns: 2 });
    harness.children[1].finish(0);
    await supervisor.wait(child.id);
    expect(harness.finalizers.get(child.id)).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("launches one %s continuation when answer follows close", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "NEEDS_YOU: Which branch?"));
    harness.children[0].finish(0);

    await supervisor.answer(child.id, "main");

    expect(harness.calls).toHaveLength(2);
    expect(harness.children[0].writes).toEqual([]);
    harness.children[1].output(providerText(family, "NEEDS_YOU: Which file?"));
    harness.children[1].finish(0);
    await supervisor.answer(child.id, "README.md");
    expect(harness.calls).toHaveLength(3);
    expect(supervisor.get(child.id)).toMatchObject({ status: "running", answerTurns: 2, processRuns: 3 });
    harness.children[2].finish(0);
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "completed" });
  });

  it.each(FAMILIES)("preserves both prior clarification rounds in the third %s process", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "NEEDS_YOU: First question?"));
    harness.children[0].finish(0);
    await supervisor.answer(child.id, "first exact answer");
    harness.children[1].output(providerText(family, "NEEDS_YOU: Second question?"));
    harness.children[1].finish(0);
    await supervisor.answer(child.id, "second exact answer");

    const prompt = harness.calls[2].args.at(-1)!;
    const ordered = ["First question?", "first exact answer", "Second question?", "second exact answer"];
    let cursor = -1;
    for (const value of ordered) {
      const next = prompt.indexOf(value);
      expect(next).toBeGreaterThan(cursor);
      expect(prompt.match(new RegExp(value.replace(/[?]/g, "\\?"), "g"))).toHaveLength(1);
      cursor = next;
    }
    expect(prompt).not.toContain('"type":"item.completed"');
    expect(supervisor.get(child.id)).toMatchObject({ answerTurns: 2, processRuns: 3 });
    harness.children[2].finish(0);
    await supervisor.wait(child.id);
  });

  it("decodes only completed Codex agent-message JSONL for clarification", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    harness.children[0].output('{malformed json}\n');
    harness.children[0].output(`${JSON.stringify({ type: "item.completed", item: { type: "tool_call", text: "NEEDS_YOU: ignored" } })}\n`);
    harness.children[0].output(providerText("codex", "Normal decoded output."));
    harness.children[0].output(providerText("codex", "NEEDS_YOU: Real JSON question?"));

    expect(supervisor.get(child.id)).toMatchObject({ status: "paused", question: "Real JSON question?" });
    expect(supervisor.get(child.id).output).toContain("{malformed json}");
    harness.children[0].finish(0);
    await supervisor.answer(child.id, "real answer");
    const prompt = harness.calls[1].args.at(-1)!;
    expect(prompt).toContain("Normal decoded output.");
    expect(prompt).toContain("Real JSON question?");
    expect(prompt).not.toContain("ignored");
    expect(prompt).not.toContain("malformed json");
    harness.children[1].finish(0);
    await supervisor.wait(child.id);
  });

  it("returns decoded Codex assistant text instead of the JSONL envelope", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    harness.children[0].output(`${JSON.stringify({ type: "thread.started", thread_id: "thread-1" })}\n`);
    harness.children[0].output(providerText("codex", "First assistant sentence."));
    harness.children[0].output(providerText("codex", "Second assistant sentence."));
    harness.children[0].finish(0);

    const result = await supervisor.wait(child.id);
    expect(result.result).toBe("First assistant sentence.\nSecond assistant sentence.");
    expect(result.result).not.toContain("item.completed");
    expect(result.output).toContain('"type":"item.completed"');
  });

  it("bounds a single oversized decoded assistant turn in the continuation prompt", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    const oversized = `${"a".repeat(12_000)}ASSISTANT_TAIL\nNEEDS_YOU: Bound this assistant?`;
    harness.children[0].output(providerText("codex", oversized));
    harness.children[0].finish(0);

    await supervisor.answer(child.id, "small exact answer");

    const payload = transcriptPayload(harness.calls[1].args.at(-1)!);
    expect(payload).toHaveLength(8192);
    expect(payload).toContain("[Earlier content truncated]");
    expect(payload).toContain("ASSISTANT_TAIL");
    expect(payload).toContain("NEEDS_YOU: Bound this assistant?");
    expect(payload).toContain("User:\nsmall exact answer");
    harness.children[1].finish(0);
    await supervisor.wait(child.id);
  });

  it("bounds a single oversized user answer in the continuation prompt", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    harness.children[0].output(providerText("codex", "NEEDS_YOU: Bound this answer?"));
    harness.children[0].finish(0);
    const oversizedAnswer = `${"u".repeat(12_000)}USER_ANSWER_TAIL`;

    await supervisor.answer(child.id, oversizedAnswer);

    const payload = transcriptPayload(harness.calls[1].args.at(-1)!);
    expect(payload).toHaveLength(8192);
    expect(payload).toContain("Assistant:\nNEEDS_YOU: Bound this answer?");
    expect(payload).toContain("User:\n[Earlier content truncated]");
    expect(payload).toContain("USER_ANSWER_TAIL");
    expect(payload).not.toContain(oversizedAnswer);
    harness.children[1].finish(0);
    await supervisor.wait(child.id);
  });

  it.each(FAMILIES)("cancels and cleans %s from an AbortSignal", async (family) => {
    const harness = makeHarness();
    const supervisor = createSupervisor(harness);
    const controller = new AbortController();
    const child = await supervisor.spawn({ family, task: "wait", signal: controller.signal });

    controller.abort();

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
    expect(harness.finalizers.get(child.id)).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("explicitly kills and cleans %s", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);

    expect(supervisor.kill(child.id)).toBe(true);

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
    expect(harness.finalizers.get(child.id)).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("resolves and cleans nonzero %s exits", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].stderr.write("provider failed\n");
    harness.children[0].finish(7);

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({
      status: "failed",
      exitCode: 7,
      error: "provider failed",
      pid: null,
    });
    expect(harness.finalizers.get(child.id)).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("audits %s only after explicit request", async (family) => {
    const harness = makeHarness();
    const auditFn = vi.fn(async () => ({ passed: true, summary: "checked" }));
    const supervisor = createSupervisor(harness, auditFn);
    const child = await supervisor.spawn({ family, task: "finish" });
    harness.children[0].finish(0);
    await supervisor.wait(child.id);

    expect(auditFn).not.toHaveBeenCalled();
    await expect(supervisor.audit(child.id)).resolves.toEqual({ passed: true, summary: "checked" });
    expect(auditFn).toHaveBeenCalledTimes(1);
    expect(supervisor.get(child.id).audit).toMatchObject({ status: "passed", summary: "checked" });
  });

  it.each(FAMILIES)("cleans a live %s child during shutdown", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);

    await supervisor.killAll();

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
    expect(harness.finalizers.get(child.id)).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });
});

describe("AgentSupervisor race safety", () => {
  const pendingCases = FAMILIES.flatMap((family) =>
    (["kill", "abort", "killAll"] as const).map((action) => [family, action] as const),
  );

  it.each(pendingCases)("cancels %s during preparation via %s", async (family, action) => {
    const harness = makeHarness();
    const preparation = deferred<{ cwd: string; finalize: () => Promise<void> }>();
    const finalization = deferred<void>();
    const finalize = vi.fn(() => finalization.promise);
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: () => preparation.promise,
    });
    const controller = new AbortController();
    const spawnPromise = supervisor.spawn({ family, task: "wait", signal: controller.signal });
    await Promise.resolve();
    const id = supervisor.list()[0].id;

    const actionPromise = action === "killAll" ? supervisor.killAll() : Promise.resolve();
    if (action === "kill") supervisor.kill(id);
    if (action === "abort") controller.abort();
    preparation.resolve({ cwd: `/tmp/prepared/${id}`, finalize });
    await Promise.resolve();

    expect(harness.calls).toEqual([]);
    expect(supervisor.get(id).phase).toBe("finalizing");
    let completed = false;
    void supervisor.wait(id).then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);

    finalization.resolve();
    const child = await spawnPromise;
    await actionPromise;
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(supervisor.livePids()).toEqual([]);
  });

  it.each(FAMILIES)("settles cancelled when %s preparation rejects after abort", async (family) => {
    const preparation = deferred<{ cwd: string; finalize: () => Promise<void> }>();
    const harness = makeHarness();
    const supervisor = new AgentSupervisor({ cwd: "/tmp/session", spawnFn: harness.spawnFn, prepareWorktree: () => preparation.promise });
    const controller = new AbortController();
    const spawnPromise = supervisor.spawn({ family, task: "wait", signal: controller.signal });
    await Promise.resolve();
    controller.abort();
    preparation.reject(new Error("late preparation failure"));

    const child = await spawnPromise;
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
    expect(harness.calls).toEqual([]);
  });

  it.each(FAMILIES)("retains %s outcome when finalization rejects", async (family) => {
    const harness = makeHarness();
    const supervisor = createSupervisor(harness);
    const child = await supervisor.spawn({ family, task: "finish" });
    harness.finalizers.get(child.id)?.mockRejectedValue(new Error("finalizer failed"));
    harness.children[0].finish(0);

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({
      status: "completed",
      finalization: { status: "failed", error: "finalizer failed" },
    });
  });

  it.each(FAMILIES)("cancels a queued %s continuation without launching it", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "NEEDS_YOU: Continue?"));
    const answer = supervisor.answer(child.id, "yes");

    supervisor.kill(child.id);
    harness.children[0].emitClose(null, "SIGTERM");

    await expect(answer).rejects.toThrow("cancelled");
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled" });
    expect(harness.calls).toHaveLength(1);
    expect(harness.children[0].writes).toEqual([]);
  });

  it.each(FAMILIES)("killAll cancels a queued %s continuation without launching it", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "NEEDS_YOU: Continue?"));
    const answer = supervisor.answer(child.id, "yes");
    const killed = supervisor.killAll();

    harness.children[0].emitClose(null, "SIGTERM");

    await expect(answer).rejects.toThrow("cancelled");
    await killed;
    expect(harness.calls).toHaveLength(1);
  });

  it("settles killAll after the preparation deadline when a preparer ignores abort", async () => {
    const harness = makeHarness();
    const preparation = deferred<{ cwd: string; finalize: () => Promise<void> }>();
    const deadline = deferred<void>();
    let preparationSignal: AbortSignal | undefined;
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: ({ signal }) => {
        preparationSignal = signal;
        return preparation.promise;
      },
      preparationTimeoutMs: 250,
      deadlineFn: async <T>(operation: Promise<T>, _timeoutMs: number, error: Error): Promise<T> =>
        Promise.race([operation, deadline.promise.then(() => { throw error; })]),
    });
    const spawned = supervisor.spawn({ family: "codex", task: "wait" });
    await Promise.resolve();
    const shutdown = supervisor.killAll();

    expect(preparationSignal?.aborted).toBe(true);
    expect(harness.calls).toEqual([]);
    deadline.resolve();
    await shutdown;
    const result = await spawned;

    expect(result).toMatchObject({ status: "cancelled", pid: null });
    expect(result.error).toContain("Preparation timed out after 250ms");
    expect(result.finalization).toMatchObject({ status: "failed", error: expect.stringContaining("Preparation timed out") });
    preparation.reject(new Error("late ignored rejection"));
    await Promise.resolve();
    expect(harness.calls).toEqual([]);
  }, 1000);

  it("rejects new spawns after shutdown starts without preparing or launching", async () => {
    const harness = makeHarness();
    const supervisor = createSupervisor(harness);

    await supervisor.killAll();

    await expect(supervisor.spawn({ family: "codex", task: "too late" })).rejects.toThrow("shutting down");
    expect(harness.preparations).toEqual([]);
    expect(harness.calls).toEqual([]);
  });
});

describe("AgentSupervisor termination and streams", () => {
  it("bounds hung Windows taskkill calls so shutdown completes after close and grace", async () => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    const deadlineRejectors: Array<(error: Error) => void> = [];
    const processExecFn: ProcessExecFn = async () => new Promise<void>(() => undefined);
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: harness.prepareWorktree,
      platform: "win32",
      processExecFn,
      terminationOperationTimeoutMs: 75,
      deadlineFn: async <T>(_operation: Promise<T>, _timeoutMs: number, _error: Error): Promise<T> =>
        new Promise<T>((_resolve, reject) => { deadlineRejectors.push(reject); }),
      scheduleFn: (callback) => { scheduled.push(callback); return 1; },
      graceMs: 25,
    });
    const child = await supervisor.spawn({ family: "codex", task: "wait", isolation: "none" });
    const shutdown = supervisor.killAll();
    harness.children[0].emitClose(null, "SIGTERM");
    let resolved = false;
    void shutdown.then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(deadlineRejectors).toHaveLength(1);

    scheduled[0]();
    await Promise.resolve();
    expect(deadlineRejectors).toHaveLength(2);
    deadlineRejectors[0](new Error("taskkill graceful timed out"));
    deadlineRejectors[1](new Error("taskkill forced timed out"));
    await shutdown;

    const result = await supervisor.wait(child.id);
    expect(result).toMatchObject({ status: "cancelled", pid: null });
    expect(result.error).toContain("timed out after 75ms");
  }, 1000);

  it("bounds an oversized no-newline xAI residual and decoded result", async () => {
    const { child, harness, supervisor } = await spawnOne("grok");
    harness.children[0].output("x".repeat(80_000));
    harness.children[0].finish(0);

    const result = await supervisor.wait(child.id);
    expect(result.output).toHaveLength(8192);
    expect(result.result).toHaveLength(8192);
  });

  it("fails and terminates on an oversized Codex JSONL event", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    harness.children[0].output(`{"type":"item.completed","item":{"type":"agent_message","text":"${"x".repeat(70_000)}`);
    if (!harness.children[0].killed) harness.children[0].finish(0);

    const result = await supervisor.wait(child.id);
    expect(result).toMatchObject({ status: "failed", pid: null });
    expect(result.error).toContain("Codex provider event exceeded 65536 bytes");
    expect(result.output.length).toBeLessThanOrEqual(8192);
    expect(harness.children[0].killed).toBe(true);
  });

  it("measures the Codex event cap in UTF-8 bytes", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    const multibyteEvent = providerText("codex", "é".repeat(40_000));

    expect(multibyteEvent.length).toBeLessThan(65_536);
    expect(Buffer.byteLength(multibyteEvent, "utf8")).toBeGreaterThan(65_536);
    harness.children[0].output(multibyteEvent);
    if (!harness.children[0].killed) harness.children[0].finish(0);

    const result = await supervisor.wait(child.id);
    expect(result).toMatchObject({ status: "failed", pid: null });
    expect(result.error).toContain("Codex provider event exceeded 65536 bytes");
    expect(harness.children[0].killed).toBe(true);
  });

  it("decodes an ordinary large Codex event split across chunks", async () => {
    const { child, harness, supervisor } = await spawnOne("codex");
    const text = `${"z".repeat(40_000)}TAIL`;
    const event = providerText("codex", text);
    harness.children[0].output(event.slice(0, 20_000));
    harness.children[0].output(event.slice(20_000));
    harness.children[0].finish(0);

    const result = await supervisor.wait(child.id);
    expect(result.status).toBe("completed");
    expect(result.result).toHaveLength(8192);
    expect(result.result).toContain("TAIL");
  });

  it("awaits forced POSIX group cleanup after the direct child closes", async () => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    const signals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const processKillFn: ProcessKillFn = (target, signal) => {
      signals.push({ target, signal });
      if (signal === "SIGKILL") throw Object.assign(new Error("missing group"), { code: "ESRCH" });
    };
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: harness.prepareWorktree,
      platform: "darwin",
      processKillFn,
      scheduleFn: (callback) => { scheduled.push(callback); return 1; },
      graceMs: 25,
    });
    const child = await supervisor.spawn({ family: "codex", task: "wait" });

    const killed = supervisor.killAll();
    harness.children[0].emitClose(null, "SIGTERM");
    let resolved = false;
    void killed.then(() => { resolved = true; });
    await Promise.resolve();

    expect(resolved).toBe(false);
    expect(signals).toEqual([{ target: -4100, signal: "SIGTERM" }]);
    expect(harness.children[0].killed).toBe(false);
    scheduled[0]();
    await killed;

    expect(signals).toEqual([
      { target: -4100, signal: "SIGTERM" },
      { target: -4100, signal: "SIGKILL" },
    ]);
    expect(harness.children[0].killed).toBe(false);
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
  });

  it("awaits forced Windows tree cleanup after the direct child closes", async () => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    const force = deferred<void>();
    const executions: Array<{ command: string; args: readonly string[] }> = [];
    const processExecFn: ProcessExecFn = async (command, args) => {
      executions.push({ command, args: [...args] });
      if (args.includes("/F")) await force.promise;
    };
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: harness.prepareWorktree,
      platform: "win32",
      processExecFn,
      scheduleFn: (callback) => { scheduled.push(callback); return 1; },
      graceMs: 25,
    });
    const child = await supervisor.spawn({ family: "codex", task: "wait" });

    const killed = supervisor.killAll();
    harness.children[0].emitClose(null, "SIGTERM");
    let resolved = false;
    void killed.then(() => { resolved = true; });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(executions).toEqual([{ command: "taskkill", args: ["/PID", "4100", "/T"] }]);

    scheduled[0]();
    await Promise.resolve();
    expect(executions.at(-1)).toEqual({ command: "taskkill", args: ["/PID", "4100", "/T", "/F"] });
    expect(resolved).toBe(false);
    force.resolve();
    await killed;

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
  });

  it("uses graceful then forced Windows process-tree termination and still waits for close", async () => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    const executions: Array<{ command: string; args: readonly string[] }> = [];
    const processExecFn: ProcessExecFn = async (command, args) => { executions.push({ command, args: [...args] }); };
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: harness.prepareWorktree,
      platform: "win32",
      processExecFn,
      scheduleFn: (callback) => { scheduled.push(callback); return 1; },
      graceMs: 25,
    });
    const child = await supervisor.spawn({ family: "codex", task: "wait" });

    supervisor.kill(child.id);
    await Promise.resolve();
    expect(executions).toEqual([{ command: "taskkill", args: ["/PID", "4100", "/T"] }]);
    expect(supervisor.get(child.id)).toMatchObject({ status: "running", phase: "terminating", pid: 4100 });
    scheduled[0]();
    await Promise.resolve();
    expect(executions).toEqual([
      { command: "taskkill", args: ["/PID", "4100", "/T"] },
      { command: "taskkill", args: ["/PID", "4100", "/T", "/F"] },
    ]);
    expect(supervisor.get(child.id).pid).toBe(4100);

    harness.children[0].emitClose(null, "SIGTERM");
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
  });

  it("fails shutdown after an absolute close-confirmation deadline and retains the live PID", async () => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    let rejectCloseDeadline: (() => void) | undefined;
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: harness.prepareWorktree,
      platform: "darwin",
      processKillFn: () => undefined,
      scheduleFn: (callback) => { scheduled.push(callback); return 1; },
      graceMs: 25,
      closeConfirmationMs: 40,
      deadlineFn: <T>(operation: Promise<T>, timeoutMs: number, error: Error): Promise<T> => {
        if (timeoutMs !== 40) return operation;
        return new Promise<T>((resolve, reject) => {
          rejectCloseDeadline = () => reject(error);
          operation.then(resolve, reject);
        });
      },
    });
    const child = await supervisor.spawn({ family: "codex", task: "wait", isolation: "none" });

    const shutdown = supervisor.killAll();
    scheduled[0]();
    await Promise.resolve();
    await Promise.resolve();
    expect(rejectCloseDeadline).toBeTypeOf("function");
    rejectCloseDeadline?.();
    await shutdown;

    const terminal = supervisor.get(child.id);
    expect(terminal).toMatchObject({
      status: "failed",
      phase: "terminal",
      pid: 4100,
      error: expect.stringContaining("Process tree termination could not be confirmed before timeout."),
    });
    expect(supervisor.livePids()).toEqual([4100]);

    harness.children[0].emitClose(null, "SIGTERM");
    expect(supervisor.get(child.id)).toEqual(terminal);
  });

  it.each(FAMILIES)("escalates %s process-group termination after grace", async (family) => {
    const harness = makeHarness();
    const scheduled: Array<() => void> = [];
    const targets: number[] = [];
    const terminateFn: TerminateFn = ({ child, target, schedule, isClosed }) => {
      targets.push(target);
      child.kill("SIGTERM");
      schedule(() => {
        if (!isClosed()) child.kill("SIGKILL");
      }, 25);
    };
    const supervisor = new AgentSupervisor({
      cwd: "/tmp/session",
      spawnFn: harness.spawnFn,
      prepareWorktree: harness.prepareWorktree,
      terminateFn,
      scheduleFn: (callback) => { scheduled.push(callback); return 1; },
      graceMs: 25,
    });
    const child = await supervisor.spawn({ family, task: "wait" });
    harness.children[0].ignoreTerm = true;

    supervisor.kill(child.id);
    await Promise.resolve();
    expect(targets).toEqual([process.platform === "win32" ? 4100 : -4100]);
    expect(supervisor.get(child.id)).toMatchObject({ phase: "terminating", pid: 4100 });
    scheduled[0]();

    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "cancelled", pid: null });
    expect(harness.children[0].signalCode).toBe("SIGKILL");
  });

  it.each(FAMILIES)("pauses %s for a question arriving after exit but before close", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "before"));
    harness.children[0].emitExit(0);
    harness.children[0].output(providerText(family, "NEEDS_YOU: still answerable?"));
    harness.children[0].stderr.write("late error\n");
    expect(supervisor.get(child.id)).toMatchObject({ status: "paused", phase: "paused", question: "still answerable?", pid: 4100 });
    const answered = supervisor.answer(child.id, "yes after exit");
    harness.children[0].emitClose(0);
    await answered;

    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1].args.at(-1)).toContain("yes after exit");
    harness.children[1].finish(0);
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ status: "completed", error: "late error", pid: null });
  });

  it.each(FAMILIES)("flushes a final no-newline %s question at close", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(providerText(family, "NEEDS_YOU: residual question?", false));
    expect(supervisor.get(child.id).status).toBe("running");
    harness.children[0].emitExit(0);
    harness.children[0].emitClose(0);

    expect(supervisor.get(child.id)).toMatchObject({ status: "paused", phase: "paused", question: "residual question?", pid: null });
    await supervisor.answer(child.id, "residual answer");
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1].args.at(-1)).toContain("residual answer");
    harness.children[1].finish(0);
    await supervisor.wait(child.id);
  });

  it.each(FAMILIES)("caps %s output and error tails", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output(`old${"x".repeat(20_000)}tail`);
    harness.children[0].stderr.write(`old${"y".repeat(20_000)}tail`);
    harness.children[0].finish(7);
    const result = await supervisor.wait(child.id);

    expect(result.output.length).toBeLessThanOrEqual(8192);
    expect(result.error?.length).toBeLessThanOrEqual(8192);
    expect(result.output.endsWith("tail")).toBe(true);
    expect(result.error?.endsWith("tail")).toBe(true);
  });

  it.each(FAMILIES)("ignores late %s error and exit events after settlement", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].output("stable\n");
    harness.children[0].emitClose(0);
    await supervisor.wait(child.id);
    const terminal = supervisor.get(child.id);

    harness.children[0].emit("error", new Error("late mutation"));
    harness.children[0].emit("exit", 9, "SIGKILL");

    expect(supervisor.get(child.id)).toEqual(terminal);
    expect(terminal).toMatchObject({
      status: "completed",
      phase: "terminal",
      result: "stable",
      exitCode: 0,
      signal: null,
    });
    expect(terminal.error).toBeUndefined();
  });
});

describe("AgentSupervisor retention and isolation modes", () => {
  it.each(FAMILIES)("retains the successful %s artifact worktree", async (family) => {
    const { child, harness, supervisor } = await spawnOne(family);
    harness.children[0].finish(0);
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({
      worktree: `/tmp/prepared/${child.id}`,
      isolation: "worktree",
      finalization: { status: "retained" },
    });
  });

  it.each(FAMILIES)("runs non-isolated %s in the trusted session cwd", async (family) => {
    const harness = makeHarness();
    const supervisor = createSupervisor(harness);
    const child = await supervisor.spawn({ family, task: "inspect", isolation: "none" });

    expect(harness.preparations).toEqual([]);
    expect(harness.calls[0].cwd).toBe("/tmp/session");
    expect(child).toMatchObject({ cwd: "/tmp/session", worktree: "/tmp/session", isolation: "none" });
    harness.children[0].finish(0);
    await expect(supervisor.wait(child.id)).resolves.toMatchObject({ finalization: { status: "not_required" } });
  });

  it("gives concurrent supervisors noncolliding identities", async () => {
    const firstHarness = makeHarness();
    const secondHarness = makeHarness();
    const firstSupervisor = createSupervisor(firstHarness);
    const secondSupervisor = createSupervisor(secondHarness);
    const [first, second] = await Promise.all([
      firstSupervisor.spawn({ family: "grok", task: "one" }),
      secondSupervisor.spawn({ family: "grok", task: "two" }),
    ]);

    expect(first.id).not.toBe(second.id);
    expect(first.worktree).not.toBe(second.worktree);
    firstHarness.children[0].finish(0);
    secondHarness.children[0].finish(0);
    await Promise.all([firstSupervisor.wait(first.id), secondSupervisor.wait(second.id)]);
  });
});

describe("local retained-worktree integration", () => {
  it("keeps a deterministic child artifact readable after close", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "haveurpin3atit-integration-"));
    let retained = "";
    try {
      await execFileAsync("git", ["init", fixture]);
      await execFileAsync("git", ["-C", fixture, "config", "user.email", "test@example.invalid"]);
      await execFileAsync("git", ["-C", fixture, "config", "user.name", "Lifecycle Test"]);
      await writeFile(join(fixture, "seed.txt"), "seed\n");
      await execFileAsync("git", ["-C", fixture, "add", "seed.txt"]);
      await execFileAsync("git", ["-C", fixture, "commit", "-m", "seed"]);
      const spawnFn: SpawnFn = (_command, _args, options) => nodeSpawn(
        process.execPath,
        ["-e", "require('fs').writeFileSync('artifact.txt','artifact-v1\\n'); console.log('child-complete')"],
        options,
      );
      const supervisor = new AgentSupervisor({ cwd: fixture, spawnFn });
      const child = await supervisor.spawn({ family: "codex", task: "local" });
      retained = child.worktree;
      const result = await supervisor.wait(child.id);

      expect(result).toMatchObject({ status: "completed", finalization: { status: "retained" } });
      expect(result.result).toContain("child-complete");
      await expect(readFile(join(retained, "artifact.txt"), "utf8")).resolves.toBe("artifact-v1\n");
    } finally {
      if (retained) await execFileAsync("git", ["-C", fixture, "worktree", "remove", "--force", retained]).catch(() => undefined);
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
