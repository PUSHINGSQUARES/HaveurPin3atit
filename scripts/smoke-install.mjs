import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);

const EXPECTED_TOOLS = [
  "audit_subagent",
  "kill_subagent",
  "list_subagents",
  "spawn_subagent",
];

function isolatedEnvironment(root, agentDir) {
  return {
    HOME: join(root, "home"),
    LANG: "C",
    LC_ALL: "C",
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    TMPDIR: join(root, "tmp"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
    npm_config_cache: join(root, "npm-cache"),
  };
}

async function processIdentity(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return null;
    throw error;
  }
  let stdout;
  try {
    ({ stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 5_000,
    }));
  } catch (error) {
    if (error?.code === 1) return null;
    throw error;
  }
  const started = stdout.trim();
  return started ? { pid, started } : null;
}

export async function isProcessIdentityAlive(identity) {
  const current = await processIdentity(identity.pid);
  return current !== null && current.started === identity.started;
}

async function processGroupIdentities(pgid) {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,pgid=,lstart="], {
    env: { ...process.env, LC_ALL: "C" },
    timeout: 5_000,
  });
  const identities = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line);
    if (!match || Number(match[2]) !== pgid) continue;
    identities.push({ pid: Number(match[1]), started: match[3] });
  }
  return identities;
}

async function waitForIdentitiesToExit(identities, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let remaining = identities;
  while (remaining.length > 0 && Date.now() < deadline) {
    remaining = (await Promise.all(remaining.map(async (identity) =>
      await isProcessIdentityAlive(identity) ? identity : null))).filter(Boolean);
    if (remaining.length > 0) await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  return remaining;
}

async function terminateProcessGroup(pgid, identities) {
  try { process.kill(-pgid, "SIGTERM"); } catch (error) { if (error?.code !== "ESRCH") throw error; }
  let remaining = await waitForIdentitiesToExit(identities, 1_000);
  if (remaining.length > 0) {
    try { process.kill(-pgid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; }
    remaining = await waitForIdentitiesToExit(remaining, 1_000);
  }
  return remaining;
}

function commandFailure(code, message, detectedProcessIdentities, remainingProcessIdentities = []) {
  const error = new Error(message);
  error.code = code;
  error.detectedProcessIdentities = detectedProcessIdentities;
  error.remainingProcessIdentities = remainingProcessIdentities;
  return error;
}

export function runIsolatedCommand(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pgid = child.pid;
    const census = options.processGroupIdentities ?? processGroupIdentities;
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer;
    let resolveClosed;
    const closed = new Promise((resolveClose) => { resolveClosed = resolveClose; });
    child.once("close", () => resolveClosed());
    const cleanupGroup = async () => {
      try {
        const detected = pgid === undefined ? [] : await census(pgid);
        const remaining = pgid === undefined ? [] : await terminateProcessGroup(pgid, detected);
        return { detected, remaining, cleanupError: null };
      } catch (error) {
        if (pgid !== undefined) {
          try { process.kill(-pgid, "SIGKILL"); } catch (killError) { if (killError?.code !== "ESRCH") return { detected: [], remaining: [], cleanupError: killError }; }
          await Promise.race([closed, new Promise((resolveWait) => setTimeout(resolveWait, 1_000))]);
        }
        return { detected: [], remaining: [], cleanupError: error };
      }
    };
    const finishFailure = async (code, message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const cleanup = await cleanupGroup();
      if (cleanup.cleanupError) {
        reject(commandFailure("CLEANUP_ERROR", `${message} Cleanup census failed: ${cleanup.cleanupError.message}`, [], []));
        return;
      }
      reject(commandFailure(code, message, cleanup.detected, cleanup.remaining));
    };
    const onAbort = () => { void finishFailure("ABORTED", `${command} was aborted.`); };
    child.once("error", (error) => { void finishFailure("SPAWN_ERROR", error.message); });
    if (child.pid === undefined) {
      void finishFailure("SPAWN_ERROR", `${command} did not expose a PID.`);
      return;
    }
    timer = setTimeout(() => {
      void finishFailure("TIMEOUT", `${command} exceeded ${options.timeoutMs ?? 30_000} ms.`);
    }, options.timeoutMs ?? 30_000);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("close", async (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const cleanup = await cleanupGroup();
      if (cleanup.cleanupError) {
        settled = true;
        reject(commandFailure("CLEANUP_ERROR", `Process census failed: ${cleanup.cleanupError.message}`, [], []));
        return;
      }
      if (cleanup.detected.length > 0) {
        settled = true;
        reject(commandFailure("DESCENDANT_PROCESS", `${command} left a descendant process.`, cleanup.detected, cleanup.remaining));
        return;
      }
      settled = true;
      if (code === 0) {
        resolvePromise({ stdout, stderr });
        return;
      }
      reject(new Error(`${command} ${args.join(" ")} failed with code ${code} and signal ${signal}: ${stderr}`));
    });
  });
}

export function startRpc(cliPath, cwd, env) {
  const child = spawn(process.execPath, [cliPath, "--mode", "rpc", "--no-session", "--no-approve"], {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pgid = child.pid;

  const notifications = [];
  const pending = new Map();
  let nextId = 0;
  let stdoutBuffer = "";
  let stderr = "";
  let activeRequestId = null;
  let terminalError = null;
  let closed = false;
  let stopping = false;
  let exitResult;
  const exited = new Promise((resolveExit) => { exitResult = resolveExit; });

  const rejectPending = (error) => {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };

  child.once("error", (error) => {
    terminalError = error;
    closed = true;
    rejectPending(error);
    exitResult({ code: null, signal: null, error });
  });
  child.stdin.on("error", (error) => {
    terminalError = error;
    rejectPending(error);
  });
  if (pgid === undefined) {
    terminalError = new Error("Pi RPC process did not expose a PID.");
    closed = true;
  }

  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString();
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = stdoutBuffer.slice(0, newline).replace(/\r$/u, "");
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.type === "response" && message.id && pending.has(message.id)) {
        const waiter = pending.get(message.id);
        pending.delete(message.id);
        if (message.success) waiter.resolve(message);
        else waiter.reject(new Error(message.error));
      } else if (message.type === "extension_ui_request" && message.method === "notify") {
        notifications.push({ message: message.message, requestId: activeRequestId });
      }
    }
  });
  child.once("close", (code, signal) => {
    closed = true;
    const closeError = new Error(`Pi RPC exited before responding. code=${code} signal=${signal} stderr=${stderr}`);
    if (!stopping) terminalError ??= closeError;
    rejectPending(terminalError ?? closeError);
    exitResult({ code, signal });
  });

  function sendRequest(type, body = {}) {
    const id = `smoke-${++nextId}`;
    if (closed || terminalError) {
      return { id, promise: Promise.reject(terminalError ?? new Error("Pi RPC is closed.")) };
    }
    const promise = new Promise((resolveRequest, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Pi RPC timed out for ${type}. stderr=${stderr}`));
      }, 10_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveRequest(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      child.stdin.write(`${JSON.stringify({ id, type, ...body })}\n`, (error) => {
        if (!error) return;
        const waiter = pending.get(id);
        pending.delete(id);
        waiter?.reject(error);
      });
    });
    return { id, promise };
  }

  function request(type, body = {}) {
    return sendRequest(type, body).promise;
  }

  async function runListCommand() {
    const startIndex = notifications.length;
    const sent = sendRequest("prompt", { message: "/agents list" });
    activeRequestId = sent.id;
    try {
      await sent.promise;
      return await waitForListNotification(notifications, startIndex, 10_000, sent.id);
    } finally {
      activeRequestId = null;
    }
  }

  async function stop() {
    if (pgid === undefined) throw terminalError ?? new Error("Pi RPC process did not expose a PID.");
    const detected = await processGroupIdentities(pgid);
    stopping = true;
    if (child.exitCode === null && child.signalCode === null && !closed) {
      try { process.kill(-pgid, "SIGTERM"); } catch (error) { if (error?.code !== "ESRCH") terminalError ??= error; }
    }
    const result = await Promise.race([
      exited,
      new Promise((resolveTimeout) => setTimeout(() => resolveTimeout(null), 5_000)),
    ]);
    if (result === null) {
      try { process.kill(-pgid, "SIGKILL"); } catch (error) { if (error?.code !== "ESRCH") throw error; }
      terminalError ??= new Error("Pi RPC did not shut down after SIGTERM.");
      await Promise.race([exited, new Promise((resolveTimeout) => setTimeout(resolveTimeout, 1_000))]);
    }
    if (result !== null && ![0, 143].includes(result.code) && result.signal !== "SIGTERM") {
      terminalError ??= result.error ?? new Error(`Pi RPC shutdown failed. code=${result.code} signal=${result.signal} stderr=${stderr}`);
    }
    const fresh = await processGroupIdentities(pgid);
    const allDetected = [...new Map([...detected, ...fresh].map((identity) => [`${identity.pid}:${identity.started}`, identity])).values()];
    const remaining = await terminateProcessGroup(pgid, allDetected);
    if (remaining.length > 0) throw commandFailure("DESCENDANT_PROCESS", "Pi RPC left a descendant process.", detected, remaining);
    if (terminalError) throw commandFailure("RPC_SHUTDOWN", terminalError.message, allDetected, remaining);
    return { detectedProcessIdentities: allDetected, remainingProcessIdentities: remaining };
  }

  return { child, notifications, request, runListCommand, stop };
}

export async function waitForListNotification(notifications, startIndex, timeoutMs, requestId) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let index = startIndex; index < notifications.length; index += 1) {
      const notification = notifications[index];
      if (notification.requestId !== requestId) continue;
      try {
        const value = JSON.parse(notification.message);
        if (Array.isArray(value)) return value;
      } catch {
        // Ignore a non-JSON notification from the correlated command.
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error("Timed out waiting for /agents list.");
}

async function sdkProbe(agentDir, workspace) {
  const { ModelRuntime, SessionManager, createAgentSession } = await import("@earendil-works/pi-coding-agent");
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
  });
  const { session } = await createAgentSession({
    agentDir,
    cwd: workspace,
    modelRuntime,
    noTools: "builtin",
    sessionManager: SessionManager.inMemory(),
  });
  try {
    return { pid: process.pid, tools: session.getActiveToolNames() };
  } finally {
    session.dispose();
  }
}

export async function smokeInstall({ packageRoot, piVersion, createTempRoot, rpcFactory = startRpc }) {
  const resolvedPackageRoot = resolve(packageRoot);
  const root = createTempRoot
    ? await createTempRoot()
    : await mkdtemp(join(tmpdir(), "haveur-pi-smoke-"));
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  let rpc;
  let cleanupReport = { detectedProcessIdentities: [], remainingProcessIdentities: [] };

  try {
    await Promise.all([
      mkdir(agentDir, { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(join(root, "home"), { recursive: true }),
      mkdir(join(root, "tmp"), { recursive: true }),
    ]);
    const env = isolatedEnvironment(root, agentDir);
    const piBin = join(resolvedPackageRoot, "node_modules", ".bin", "pi");
    await access(piBin, fsConstants.X_OK);

    await runIsolatedCommand("npm", ["run", "build", "--silent"], {
      cwd: resolvedPackageRoot,
      env,
      timeoutMs: 30_000,
    });
    const versionResult = await runIsolatedCommand(piBin, ["--version"], {
      cwd: workspace,
      env,
      timeoutMs: 10_000,
    });
    if (versionResult.stdout.trim() !== piVersion) {
      throw new Error(`Expected Pi ${piVersion}, received ${versionResult.stdout.trim()}.`);
    }
    await runIsolatedCommand(piBin, ["install", resolvedPackageRoot, "--no-approve"], {
      cwd: workspace,
      env,
      timeoutMs: 30_000,
    });

    const settings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8"));
    const installedSources = (settings.packages ?? []).map((entry) =>
      resolve(agentDir, typeof entry === "string" ? entry : entry.source),
    );
    if (!installedSources.includes(resolvedPackageRoot)) {
      throw new Error("Pi native install did not persist the local package source.");
    }

    const cliPath = join(
      resolvedPackageRoot,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "cli.js",
    );
    rpc = rpcFactory(cliPath, workspace, env);
    await rpc.request("get_state");
    const commands = await rpc.request("get_commands");
    if (!commands.data.commands.some((command) => command.name === "agents" && command.source === "extension")) {
      throw new Error("Installed package did not register the /agents command in Pi RPC mode.");
    }
    const listResult = await rpc.runListCommand();
    const probeResult = await runIsolatedCommand(process.execPath, [SCRIPT_PATH, "--sdk-probe", agentDir, workspace], {
      cwd: workspace,
      env,
      timeoutMs: 20_000,
    });
    const probe = JSON.parse(probeResult.stdout);
    const tools = probe.tools.filter((name) => EXPECTED_TOOLS.includes(name));
    const unexpectedExtensionTools = probe.tools.filter((name) => !EXPECTED_TOOLS.includes(name));
    if (unexpectedExtensionTools.length > 0) {
      throw new Error(`Unexpected active tools: ${unexpectedExtensionTools.join(", ")}`);
    }

    const rpcToStop = rpc;
    rpc = undefined;
    cleanupReport = await rpcToStop.stop();

    return {
      listResult,
      orphanPids: cleanupReport.remainingProcessIdentities.map((identity) => identity.pid),
      rpcStarted: true,
      sdkProbePid: probe.pid,
      tools,
    };
  } finally {
    try {
      if (rpc) await rpc.stop();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(SCRIPT_PATH)) {
  const operation = process.argv[2];
  const run = operation === "--sdk-probe"
    ? sdkProbe(resolve(process.argv[3]), resolve(process.argv[4]))
    : smokeInstall({ packageRoot: resolve(operation ?? process.cwd()), piVersion: "0.80.10" });
  run
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
      process.exitCode = 1;
    });
}
