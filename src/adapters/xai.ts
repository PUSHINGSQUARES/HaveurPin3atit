import type { AgentFamily } from "../types.js";
import { buildAgentCommand, type AgentCommand } from "./types.js";

export type XaiFamily = Extract<AgentFamily, "grok" | "composer">;

export function buildXaiCommand(family: XaiFamily, task: string, cwd: string): AgentCommand {
  return buildAgentCommand(family, task, cwd);
}
