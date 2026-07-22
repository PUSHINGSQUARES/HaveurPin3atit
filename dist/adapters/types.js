export function adapterForFamily(family) {
    return family === "codex" ? "codex" : "xai";
}
export function buildAgentCommand(family, task, cwd) {
    if (family === "codex") {
        return { command: "codex", args: ["exec", "--json", "--", task], stdin: "ignore" };
    }
    return {
        command: "grok",
        args: ["--cwd", cwd, "--single", task],
        stdin: "ignore",
    };
}
//# sourceMappingURL=types.js.map