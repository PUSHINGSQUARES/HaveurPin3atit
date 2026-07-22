import { Type } from "typebox";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { AgentSupervisor } from "../supervisor.js";
import type { AgentFamily, AgentRecord } from "../types.js";
import { parseUpgradeCommand } from "../upgrade/controller.js";
import { executeUpgradeCommand } from "../upgrade/runtime.js";
import type { UpgradeCommand } from "../upgrade/types.js";

const FamilySchema = Type.Union([
  Type.Literal("codex"),
  Type.Literal("grok"),
  Type.Literal("composer"),
]);
const IsolationSchema = Type.Union([Type.Literal("none"), Type.Literal("worktree")]);

function result<T>(details: T): AgentToolResult<T> {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
  };
}

export type ExtensionOptions = {
  supervisor?: AgentSupervisor;
  version?: string;
  upgradeCommand?: (command: UpgradeCommand, ctx: ExtensionCommandContext) => Promise<object>;
};

export function registerAgentExtension(pi: ExtensionAPI, options: ExtensionOptions = {}): AgentSupervisor {
  const supervisor = options.supervisor ?? new AgentSupervisor({ cwd: process.cwd() });

  pi.registerTool({
    name: "spawn_subagent",
    label: "Spawn subagent",
    description: "Start a session-scoped Codex, Grok, or Composer child.",
    parameters: Type.Object({
      family: FamilySchema,
      task: Type.String(),
      isolation: Type.Optional(IsolationSchema),
    }, { additionalProperties: false }),
    execute: async (_callId, params, signal, _onUpdate, ctx) =>
      result(
        await supervisor.spawn({
          family: params.family as AgentFamily,
          task: params.task,
          isolation: params.isolation,
          signal,
        }, ctx.cwd),
      ),
  });

  pi.registerTool({
    name: "list_subagents",
    label: "List subagents",
    description: "List children started in this session.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async () => result(supervisor.list()),
  });

  pi.registerTool({
    name: "kill_subagent",
    label: "Kill subagent",
    description: "Stop one live child.",
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    execute: async (_callId, params) => result({ id: params.id, killed: supervisor.kill(params.id) }),
  });

  pi.registerTool({
    name: "audit_subagent",
    label: "Audit subagent",
    description: "Explicitly audit a finished child.",
    parameters: Type.Object({ id: Type.String() }, { additionalProperties: false }),
    execute: async (_callId, params) => result(await supervisor.audit(params.id)),
  });

  pi.registerCommand("agents", {
    description: "Manage session children and signed extension upgrades.",
    handler: async (args, ctx) => routeAgentsCommand(supervisor, args, ctx, options),
  });

  pi.on("session_shutdown", async () => {
    await supervisor.killAll();
  });

  return supervisor;
}

async function routeAgentsCommand(
  supervisor: AgentSupervisor,
  input: string,
  ctx: ExtensionCommandContext,
  options: ExtensionOptions,
): Promise<void> {
  try {
    const upgrade = parseUpgradeCommand(input);
    if (upgrade) {
      const payload = await (options.upgradeCommand ?? executeUpgradeCommand)(upgrade, ctx);
      notify(ctx, payload);
      if ((payload as { shutdown?: unknown }).shutdown === true) ctx.shutdown();
      return;
    }
    if (input.trim() === "") {
      ctx.ui.notify("Usage: /agents list | answer <id> <text> | kill <id> | audit <id> | upgrade [check|channel rc|stable|rollback] | version", "info");
      return;
    }
    const [action = "list", id, ...rest] = input.trim().split(/\s+/).filter(Boolean);
  if (action === "list") {
    notify(ctx, supervisor.list());
    return;
  }
  if (!id) {
    ctx.ui.notify("Usage: /agents list | answer <id> <text> | kill <id> | audit <id>", "warning");
    return;
  }
  if (action === "answer") {
    const answer = rest.join(" ").trim();
    if (!answer) {
      ctx.ui.notify("An answer is required.", "warning");
      return;
    }
    await supervisor.answer(id, answer);
    ctx.ui.notify(`Answered ${id}.`, "info");
    return;
  }
  if (action === "kill") {
    ctx.ui.notify(supervisor.kill(id) ? `Stopped ${id}.` : `${id} is not live.`, "info");
    return;
  }
  if (action === "audit") {
    notify(ctx, await supervisor.audit(id));
    return;
  }
  ctx.ui.notify(`Unknown agents action: ${action}`, "warning");
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
  }
}

function notify(ctx: ExtensionCommandContext, payload: AgentRecord[] | object): void {
  ctx.ui.notify(JSON.stringify(payload, null, 2), "info");
}

export default function extension(pi: ExtensionAPI): void {
  registerAgentExtension(pi);
}
