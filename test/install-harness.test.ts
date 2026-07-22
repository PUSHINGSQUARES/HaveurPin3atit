import { describe, expect, it } from "vitest";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  isProcessIdentityAlive,
  runIsolatedCommand,
  smokeInstall,
  startRpc,
  waitForListNotification,
} = await import(new URL("../scripts/smoke-install.mjs", import.meta.url).href);

describe("disposable Pi installation", () => {
  it("loads exactly four extension tools and leaves no child processes", async () => {
    const result = await smokeInstall({
      packageRoot: process.cwd(),
      piVersion: "0.80.10",
    });

    expect(result.tools.sort()).toEqual([
      "audit_subagent",
      "kill_subagent",
      "list_subagents",
      "spawn_subagent",
    ]);
    expect(result.listResult).toEqual([]);
    expect(result.rpcStarted).toBe(true);
    expect(result.sdkProbePid).not.toBe(process.pid);
    expect(result.orphanPids).toEqual([]);
  }, 60_000);

  it("ignores old notifications while waiting for the list command result", async () => {
    const notifications = [{ message: "[]", requestId: "startup" }];

    await expect(waitForListNotification(notifications, notifications.length, 20, "prompt-1")).rejects.toThrow(
      "Timed out waiting for /agents list",
    );

    const pending = waitForListNotification(notifications, notifications.length, 500, "prompt-1");
    setTimeout(() => notifications.push({ message: "[]", requestId: "unrelated" }), 10);
    setTimeout(() => notifications.push({ message: "[]", requestId: "prompt-1" }), 20);
    await expect(pending).resolves.toEqual([]);
  });

  it("detects and cleans a descendant which outlives its command root", async () => {
    const source = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "child.unref();",
    ].join("\n");
    let failure: any;

    try {
      await runIsolatedCommand(process.execPath, ["-e", source], { timeoutMs: 5_000 });
    } catch (error) {
      failure = error;
    }

    expect(failure?.code).toBe("DESCENDANT_PROCESS");
    expect(failure?.detectedProcessIdentities.length).toBeGreaterThan(0);
    for (const identity of failure.detectedProcessIdentities) {
      expect(await isProcessIdentityAlive(identity)).toBe(false);
    }
  });

  it("cancellation terminates and awaits the isolated process group", async () => {
    const source = [
      "const { spawn } = require('node:child_process');",
      "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    let failure: any;

    try {
      await runIsolatedCommand(process.execPath, ["-e", source], {
        signal: controller.signal,
        timeoutMs: 5_000,
      });
    } catch (error) {
      failure = error;
    }

    expect(failure?.code).toBe("ABORTED");
    expect(failure?.detectedProcessIdentities.length).toBeGreaterThan(0);
    expect(failure?.remainingProcessIdentities).toEqual([]);
    for (const identity of failure.detectedProcessIdentities) {
      expect(await isProcessIdentityAlive(identity)).toBe(false);
    }
  });

  it("honours a signal which was aborted before command startup", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();

    await expect(runIsolatedCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      signal: controller.signal,
      timeoutMs: 5_000,
    })).rejects.toMatchObject({ code: "ABORTED", remainingProcessIdentities: [] });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("rejects requests after abnormal RPC exit and cleans surviving descendants", async () => {
    const root = await mkdtemp(join(tmpdir(), "haveur-rpc-abnormal-"));
    const fixture = join(root, "rpc-exits.mjs");
    await writeFile(fixture, [
      "import { spawn } from 'node:child_process';",
      "spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "setTimeout(() => process.exit(9), 50);",
    ].join("\n"));
    const rpc = startRpc(fixture, root, process.env);

    try {
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
      const requestStarted = Date.now();
      await expect(rpc.request("get_state")).rejects.toThrow("Pi RPC exited before responding");
      expect(Date.now() - requestStarted).toBeLessThan(1_000);

      let failure: any;
      try {
        await rpc.stop();
      } catch (error) {
        failure = error;
      }
      expect(failure?.code).toBe("RPC_SHUTDOWN");
      expect(failure?.detectedProcessIdentities.length).toBeGreaterThan(0);
      expect(failure?.remainingProcessIdentities).toEqual([]);
      for (const identity of failure.detectedProcessIdentities) {
        expect(await isProcessIdentityAlive(identity)).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("turns spawn failures into ordinary promise rejections", async () => {
    await expect(runIsolatedCommand("/definitely/not/a/command", [], { timeoutMs: 100 })).rejects.toMatchObject({
      code: "SPAWN_ERROR",
    });
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  });

  it("fails closed promptly when process census is unavailable", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const started = Date.now();

    await expect(runIsolatedCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      signal: controller.signal,
      timeoutMs: 5_000,
      processGroupIdentities: async () => { throw new Error("forced census failure"); },
    })).rejects.toMatchObject({ code: "CLEANUP_ERROR" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("removes the disposable Pi home even when RPC teardown fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "haveur-cleanup-proof-"));
    const rpcFactory = () => ({
      request: async (type: string) => type === "get_commands"
        ? { data: { commands: [{ name: "agents", source: "extension" }] } }
        : { data: {} },
      runListCommand: async () => [],
      stop: async () => { throw new Error("forced RPC teardown failure"); },
    });

    await expect(smokeInstall({
      packageRoot: process.cwd(),
      piVersion: "0.80.10",
      createTempRoot: async () => root,
      rpcFactory,
    })).rejects.toThrow("forced RPC teardown failure");
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);
});
