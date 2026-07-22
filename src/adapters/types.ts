import type { AgentAdapter, AgentFamily } from "../types.js";

export type StdinMode = "ignore" | "pipe";

export type AgentCommand = {
  command: string;
  args: string[];
  stdin: StdinMode;
};

export function adapterForFamily(family: AgentFamily): AgentAdapter {
  return family === "codex" ? "codex" : "xai";
}

export function buildAgentCommand(
  family: AgentFamily,
  task: string,
  cwd: string,
): AgentCommand {
  if (family === "codex") {
    return { command: "codex", args: ["exec", "--json", "--", task], stdin: "ignore" };
  }
  return {
    command: "grok",
    args: ["--cwd", cwd, "--single", task],
    stdin: "ignore",
  };
}
