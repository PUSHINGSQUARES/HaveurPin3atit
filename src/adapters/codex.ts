import { buildAgentCommand, type AgentCommand } from "./types.js";

export function buildCodexCommand(task: string, cwd: string): AgentCommand {
  return buildAgentCommand("codex", task, cwd);
}
