import type { ExtensionAPI, ExtensionCommandContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { describe, expect, it, vi } from "vitest";

import registerExtension, { registerAgentExtension } from "../src/extension/index.js";
import type { AgentSupervisor } from "../src/supervisor.js";

function makePi() {
  const tools: ToolDefinition[] = [];
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
  const events = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    registerTool: (tool: ToolDefinition) => tools.push(tool),
    registerCommand: (name: string, options: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) => commands.set(name, options),
    on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => events.set(event, handler),
  } as unknown as ExtensionAPI;
  return { pi, tools, commands, events };
}

function makeContext() {
  return {
    cwd: "/tmp/session",
    ui: { notify: vi.fn() },
  } as unknown as ExtensionCommandContext;
}

describe("Pi extension registration", () => {
  it("registers exactly four lifecycle tools", () => {
    const harness = makePi();
    const supervisor = {
      spawn: vi.fn(), list: vi.fn(() => []), kill: vi.fn(), killAll: vi.fn(), audit: vi.fn(), answer: vi.fn(), get: vi.fn(),
    } as unknown as AgentSupervisor;

    registerAgentExtension(harness.pi, { supervisor });

    expect(harness.tools.map((tool) => tool.name)).toEqual([
      "spawn_subagent",
      "list_subagents",
      "kill_subagent",
      "audit_subagent",
    ]);
  });

  it("exposes only family, task, and isolation on spawn", () => {
    const harness = makePi();
    const supervisor = { killAll: vi.fn(async () => undefined) } as unknown as AgentSupervisor;
    registerAgentExtension(harness.pi, { supervisor });
    const spawnTool = harness.tools.find((tool) => tool.name === "spawn_subagent");
    const properties = (spawnTool?.parameters as unknown as { properties: Record<string, unknown> }).properties;

    expect(Object.keys(properties)).toEqual(["family", "task", "isolation"]);
    expect(properties).not.toHaveProperty("cwd");
    expect(properties).not.toHaveProperty("worktree");
  });

  it("closes every lifecycle tool schema to unknown fields", () => {
    const harness = makePi();
    const supervisor = { killAll: vi.fn(async () => undefined) } as unknown as AgentSupervisor;
    registerAgentExtension(harness.pi, { supervisor });
    const cases = [
      ["spawn_subagent", { family: "codex", task: "inspect" }, { family: "codex", task: "inspect", unknown: true }],
      ["list_subagents", {}, { unknown: true }],
      ["kill_subagent", { id: "agent-1" }, { id: "agent-1", unknown: true }],
      ["audit_subagent", { id: "agent-1" }, { id: "agent-1", unknown: true }],
    ] as const;

    for (const [name, valid, invalid] of cases) {
      const schema = harness.tools.find((tool) => tool.name === name)!.parameters;
      expect(schema).toMatchObject({ additionalProperties: false });
      expect(Check(schema, valid)).toBe(true);
      expect(Check(schema, invalid)).toBe(false);
    }
  });

  it("exports a Pi-compatible default extension factory", () => {
    const harness = makePi();
    expect(() => registerExtension(harness.pi)).not.toThrow();
    expect(harness.tools).toHaveLength(4);
  });

  it("routes /agents list, answer, kill, and audit", async () => {
    const harness = makePi();
    const supervisor = {
      list: vi.fn(() => [{ id: "agent-1", family: "grok", status: "paused" }]),
      answer: vi.fn(async () => undefined),
      kill: vi.fn(() => true),
      audit: vi.fn(async () => ({ passed: true, summary: "checked" })),
      killAll: vi.fn(async () => undefined),
    } as unknown as AgentSupervisor;
    registerAgentExtension(harness.pi, { supervisor });
    const handler = harness.commands.get("agents")?.handler;
    const ctx = makeContext();

    expect(handler).toBeDefined();
    await handler!("list", ctx);
    await handler!("answer agent-1 use main", ctx);
    await handler!("kill agent-1", ctx);
    await handler!("audit agent-1", ctx);

    expect(supervisor.answer).toHaveBeenCalledWith("agent-1", "use main");
    expect(supervisor.kill).toHaveBeenCalledWith("agent-1");
    expect(supervisor.audit).toHaveBeenCalledWith("agent-1");
    expect(ctx.ui.notify).toHaveBeenCalled();
  });

  it("routes the complete signed-upgrade grammar through the injected executor", async () => {
    const harness = makePi();
    const supervisor = { killAll: vi.fn(async () => undefined) } as unknown as AgentSupervisor;
    const upgradeCommand = vi.fn(async (command) => ({ command }));
    registerAgentExtension(harness.pi, { supervisor, upgradeCommand, version: "1.0.0-rc.1" });
    const handler = harness.commands.get("agents")!.handler;
    const ctx = makeContext();

    await handler("upgrade", ctx);
    await handler("upgrade check", ctx);
    await handler("upgrade channel rc", ctx);
    await handler("upgrade channel stable", ctx);
    await handler("upgrade rollback", ctx);
    await handler("version", ctx);

    expect(upgradeCommand.mock.calls.map(([command]) => command)).toEqual([
      { kind: "upgrade" },
      { kind: "upgrade_check" },
      { kind: "upgrade_channel", channel: "rc" },
      { kind: "upgrade_channel", channel: "stable" },
      { kind: "upgrade_rollback" },
      { kind: "version" },
    ]);
  });

  it("keeps bare /agents as help and exposes version without upgrade effects", async () => {
    const harness = makePi();
    const supervisor = { killAll: vi.fn(async () => undefined) } as unknown as AgentSupervisor;
    registerAgentExtension(harness.pi, { supervisor, version: "1.0.0-rc.1" });
    const handler = harness.commands.get("agents")!.handler;
    const ctx = makeContext();

    await handler("", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("Usage: /agents"), "info");
    await handler("version", ctx);
    expect(ctx.ui.notify).toHaveBeenLastCalledWith(expect.stringContaining("1.0.0-rc.1"), "info");
  });

  it("kills all children during session shutdown", async () => {
    const harness = makePi();
    const supervisor = { killAll: vi.fn(async () => undefined) } as unknown as AgentSupervisor;
    registerAgentExtension(harness.pi, { supervisor });

    await harness.events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, makeContext());

    expect(supervisor.killAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["answer missing-id text", "Unknown agent"],
    ["answer paused-codex text", "continuation failed"],
  ])("awaits and notifies when /agents %s fails", async (input, message) => {
    const harness = makePi();
    const supervisor = {
      answer: vi.fn(async () => { throw new Error(message); }),
      killAll: vi.fn(async () => undefined),
    } as unknown as AgentSupervisor;
    registerAgentExtension(harness.pi, { supervisor });
    const ctx = makeContext();

    await expect(harness.commands.get("agents")!.handler(input, ctx)).resolves.toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith(message, "error");
  });
});
