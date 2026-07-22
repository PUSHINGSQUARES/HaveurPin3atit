import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { verifyReleaseManifest } from "../release/verify.js";
import type { ReleaseChannel, ReleaseManifest } from "../release/schema.js";
import { checkForUpgrade, compareReleaseVersions, satisfiesUpdaterMinimum } from "./check.js";
import { confirmChannelChange, runRollback, runUpgrade } from "./controller.js";
import { stageAndVerifyUpgrade, type PackageInspection } from "./stage.js";
import type { StagedUpgrade, UpgradeCandidate, UpgradeCommand } from "./types.js";

const execFileAsync = promisify(execFile);
const INSTALLED_VERSION = "1.0.0-rc.1";
const PI_VERSION = "0.80.10";
const REPOSITORY = "PUSHINGSQUARES/HaveurPin3atit";
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CHANNEL_BASE = `https://github.com/${REPOSITORY}/releases/download`;

type CurrentRelease = {
  readonly manifest: ReleaseManifest;
  readonly signature: string;
};

type UpgradeReceipt = {
  readonly state: "installed";
  readonly priorTag: string;
};

function agentRoot(): string {
  return resolve(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
}

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Release fetch failed with HTTP ${response.status}.`);
  return new Uint8Array(await response.arrayBuffer());
}

async function fetchText(url: string): Promise<string> {
  return Buffer.from(await fetchBytes(url)).toString("utf8");
}

function manifestUrls(release: string): { manifest: string; signature: string } {
  return {
    manifest: `${CHANNEL_BASE}/${release}/release-manifest.json`,
    signature: `${CHANNEL_BASE}/${release}/release-manifest.sig`,
  };
}

async function fetchSignedRelease(release: string): Promise<{ manifest: unknown; signature: string }> {
  const urls = manifestUrls(release);
  const [manifestText, signature] = await Promise.all([fetchText(urls.manifest), fetchText(urls.signature)]);
  return { manifest: JSON.parse(manifestText), signature: signature.trim() };
}

async function readChannel(): Promise<ReleaseChannel> {
  try {
    const value = JSON.parse(await readFile(join(agentRoot(), "haveurpin3atit", "channel.json"), "utf8")) as unknown;
    if (value && typeof value === "object" && "channel" in value) {
      const channel = (value as { channel?: unknown }).channel;
      if (channel === "rc" || channel === "stable") return channel;
    }
  } catch {
    // Missing or malformed local preference falls back to the conservative RC channel.
  }
  return "rc";
}

async function writeChannel(channel: ReleaseChannel): Promise<void> {
  const directory = join(agentRoot(), "haveurpin3atit");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "channel.json"), `${JSON.stringify({ channel }, null, 2)}\n`, { mode: 0o600 });
}

async function readCurrentRelease(): Promise<CurrentRelease> {
  const [manifestText, signature, packageBytes] = await Promise.all([
    readFile(join(PACKAGE_ROOT, "release-manifest.json"), "utf8"),
    readFile(join(PACKAGE_ROOT, "release-manifest.sig"), "utf8"),
    readFile(join(PACKAGE_ROOT, "package.json")),
  ]);
  const verified = verifyReleaseManifest(JSON.parse(manifestText), signature.trim(), { piVersion: PI_VERSION });
  if (!verified.ok || hash(packageBytes) !== verified.manifest.packageManifestDigest) {
    throw new Error("The installed release does not match its signed manifest.");
  }
  return { manifest: verified.manifest, signature: signature.trim() };
}

async function inspectZip(packagePath: string): Promise<PackageInspection> {
  const [{ stdout: names }, { stdout: longListing }, { stdout: packageJson }] = await Promise.all([
    execFileAsync("unzip", ["-Z1", packagePath], { timeout: 10_000 }),
    execFileAsync("zipinfo", ["-l", packagePath], { timeout: 10_000 }),
    execFileAsync("unzip", ["-p", packagePath, "package.json"], { timeout: 10_000 }),
  ]);
  if (longListing.split(/\r?\n/u).some((line) => line.startsWith("l"))) {
    throw new Error("Release package contains a symbolic link.");
  }
  const entries = names.split(/\r?\n/u).filter(Boolean).map((path) => ({
    path,
    type: path.endsWith("/") ? "directory" as const : "file" as const,
  }));
  return { entries, packageJson: JSON.parse(packageJson) as PackageInspection["packageJson"] };
}

async function smokeZip(packagePath: string): Promise<boolean> {
  const directory = join(dirname(packagePath), "package");
  try {
    await mkdir(directory, { recursive: false });
    await execFileAsync("unzip", ["-qq", packagePath, "-d", directory], { timeout: 20_000 });
    await execFileAsync(process.execPath, ["--check", join(directory, "dist", "extension", "index.js")], {
      timeout: 10_000,
      env: { PATH: process.env.PATH ?? "" },
    });
    return true;
  } catch {
    return false;
  }
}

async function stage(candidate: UpgradeCandidate): Promise<StagedUpgrade> {
  return stageAndVerifyUpgrade(candidate, {
    createTempDirectory: () => mkdtemp(join(tmpdir(), "haveurpin3atit-upgrade-")),
    downloadAsset: fetchBytes,
    writePackage: async (directory, bytes) => {
      const packagePath = join(directory, "release.zip");
      await writeFile(packagePath, bytes, { flag: "wx", mode: 0o600 });
      return packagePath;
    },
    inspectPackage: inspectZip,
    runOfflineSmoke: smokeZip,
  });
}

async function processIdentity(pid: number): Promise<string> {
  const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { ...process.env, LC_ALL: "C" },
    timeout: 5_000,
  });
  const identity = stdout.trim();
  if (!identity) throw new Error("Could not identify the running Pi process.");
  return identity;
}

function isOwnedSetting(value: unknown): boolean {
  if (typeof value === "string") return value.toLowerCase().includes("haveurpin3atit");
  return value !== null
    && typeof value === "object"
    && "source" in value
    && typeof (value as { source?: unknown }).source === "string"
    && (value as { source: string }).source.toLowerCase().includes("haveurpin3atit");
}

async function settingsBackup(stagingDirectory: string): Promise<{ existed: boolean; sha256: string }> {
  const source = join(agentRoot(), "settings.json");
  try {
    const settings = JSON.parse(await readFile(source, "utf8")) as { packages?: unknown; extensions?: unknown };
    const backup = {
      packages: Array.isArray(settings.packages) ? settings.packages.filter(isOwnedSetting) : [],
      extensions: Array.isArray(settings.extensions) ? settings.extensions.filter(isOwnedSetting) : [],
    };
    const bytes = Buffer.from(`${JSON.stringify(backup, null, 2)}\n`, "utf8");
    await writeFile(join(stagingDirectory, "settings.backup.json"), bytes, { flag: "wx", mode: 0o600 });
    return { existed: true, sha256: hash(bytes) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const bytes = Buffer.from('{"packages":[],"extensions":[]}\n', "utf8");
    await writeFile(join(stagingDirectory, "settings.backup.json"), bytes, { flag: "wx", mode: 0o600 });
    return { existed: false, sha256: hash(bytes) };
  }
}

async function launchHelper(
  staged: StagedUpgrade,
  prior: CurrentRelease,
  backup: { existed: boolean; sha256: string },
): Promise<void> {
  const priorAssetBytes = await fetchBytes(prior.manifest.asset.url);
  const priorAssetVerified = verifyReleaseManifest(prior.manifest, prior.signature, {
    piVersion: PI_VERSION,
    assetBytes: priorAssetBytes,
  });
  if (!priorAssetVerified.ok) throw new Error("The prior release asset no longer matches its signed manifest.");
  await Promise.all([
    writeFile(join(staged.stagingDirectory, "release-manifest.json"), `${JSON.stringify(staged.manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 }),
    writeFile(join(staged.stagingDirectory, "release-manifest.sig"), `${staged.signature}\n`, { flag: "wx", mode: 0o600 }),
    writeFile(join(staged.stagingDirectory, "prior-release-manifest.json"), `${JSON.stringify(prior.manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 }),
    writeFile(join(staged.stagingDirectory, "prior-release-manifest.sig"), `${prior.signature}\n`, { flag: "wx", mode: 0o600 }),
    writeFile(join(staged.stagingDirectory, "prior-release.zip"), priorAssetBytes, { flag: "wx", mode: 0o600 }),
  ]);
  const request = {
    expectedAssetByteSize: staged.manifest.asset.byteSize,
    expectedAssetSha256: staged.manifest.asset.sha256,
    expectedCommit: staged.manifest.commit,
    expectedPackageDigest: staged.manifest.packageManifestDigest,
    piPid: process.pid,
    piProcessIdentity: await processIdentity(process.pid),
    piVersion: PI_VERSION,
    priorAssetByteSize: prior.manifest.asset.byteSize,
    priorAssetSha256: prior.manifest.asset.sha256,
    priorCommit: prior.manifest.commit,
    priorPackageDigest: prior.manifest.packageManifestDigest,
    priorTag: prior.manifest.gitTag,
    settingsBackupSha256: backup.sha256,
    settingsExisted: backup.existed,
    signedTargetTag: staged.manifest.gitTag,
    stagingDirectory: staged.stagingDirectory,
    targetTag: staged.manifest.gitTag,
  };
  const requestPath = join(staged.stagingDirectory, "helper-request.json");
  await writeFile(requestPath, `${JSON.stringify(request, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  const helper = spawn(process.execPath, [join(PACKAGE_ROOT, "scripts", "upgrade-helper.mjs"), "--request", requestPath], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  helper.unref();
}

async function latestPriorTag(): Promise<string | null> {
  const directory = join(agentRoot(), "upgrade-receipts");
  try {
    const files = await readdir(directory);
    const ranked = await Promise.all(files.filter((name) => name.endsWith(".json")).map(async (name) => ({
      name,
      modified: (await stat(join(directory, name))).mtimeMs,
    })));
    ranked.sort((left, right) => right.modified - left.modified);
    for (const { name } of ranked) {
      try {
        const receipt = JSON.parse(await readFile(join(directory, name), "utf8")) as Partial<UpgradeReceipt>;
        if (receipt.state === "installed" && typeof receipt.priorTag === "string") return receipt.priorTag;
      } catch {
        // Ignore a malformed local receipt and keep looking for an earlier valid one.
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function installChoice(ctx: ExtensionCommandContext, title: string): Promise<"install" | undefined> {
  return await ctx.ui.select(title, ["Cancel", "Install"]) === "Install" ? "install" : undefined;
}

async function rollbackChoice(ctx: ExtensionCommandContext, title: string): Promise<"rollback" | undefined> {
  return await ctx.ui.select(title, ["Cancel", "Rollback"]) === "Rollback" ? "rollback" : undefined;
}

async function availableFor(release: string, installedVersion: string): Promise<UpgradeCandidate> {
  const fetched = await fetchSignedRelease(release);
  const verified = verifyReleaseManifest(fetched.manifest, fetched.signature, { piVersion: PI_VERSION });
  if (!verified.ok) throw new Error(verified.error);
  if (verified.manifest.gitTag !== release) throw new Error("Signed rollback manifest does not match the selected release tag.");
  if (!satisfiesUpdaterMinimum(INSTALLED_VERSION, verified.manifest.minimumUpdaterVersion)) throw new Error("updater_incompatible");
  if (compareReleaseVersions(verified.manifest.version, installedVersion) === null) throw new Error("invalid_schema");
  return {
    kind: "available",
    version: verified.manifest.version,
    tag: verified.manifest.gitTag,
    summary: `${verified.manifest.gitTag} (${verified.manifest.channel})`,
    manifest: verified.manifest,
    signature: fetched.signature,
  };
}

async function performInstall(candidate: UpgradeCandidate, ctx: ExtensionCommandContext, confirmation: "install" | "rollback") {
  const prior = await readCurrentRelease();
  let staged: StagedUpgrade | undefined;
  let backup = { existed: false, sha256: "" };
  const result = confirmation === "install"
    ? await runUpgrade({
      check: async () => candidate,
      confirm: async () => installChoice(ctx, `Install ${candidate.tag}?`),
      stageAndVerify: async (value) => (staged = await stage(value)),
      writeScopedBackup: async () => { backup = await settingsBackup(staged!.stagingDirectory); },
      launchDetachedHelper: (value) => launchHelper(value, prior, backup),
    })
    : await runRollback({
      selectedTag: candidate.tag,
      verifySignedTag: async (tag) => tag === candidate.manifest.gitTag,
      confirm: async () => rollbackChoice(ctx, `Restore ${candidate.tag}?`),
      launchDetachedRollback: async () => {
        staged = await stage(candidate);
        backup = await settingsBackup(staged.stagingDirectory);
        await launchHelper(staged, prior, backup);
      },
    });
  return result.state === "awaiting_exit" ? { ...result, shutdown: true } : result;
}

export async function executeUpgradeCommand(command: UpgradeCommand, ctx: ExtensionCommandContext): Promise<object> {
  if (command.kind === "version") {
    try {
      const current = await readCurrentRelease();
      return {
        version: current.manifest.version,
        commit: current.manifest.commit,
        channel: await readChannel(),
        piCompatibility: current.manifest.piCompatibility,
        signature: "verified",
      };
    } catch {
      return { version: INSTALLED_VERSION, channel: await readChannel(), signature: "unverified" };
    }
  }
  if (command.kind === "upgrade_channel") {
    const changed = await confirmChannelChange(
      command.channel,
      async (message) => await ctx.ui.select(message, ["Cancel", "Confirm"]) === "Confirm" ? "confirm" : undefined,
      writeChannel,
    );
    return { state: changed ? "channel_changed" : "cancelled", channel: changed ? command.channel : await readChannel() };
  }
  const current = await readCurrentRelease();
  if (command.kind === "upgrade_rollback") {
    const priorTag = await latestPriorTag();
    if (!priorTag) return { state: "failed", error: "No verified prior release is available." };
    return performInstall(await availableFor(priorTag, current.manifest.version), ctx, "rollback");
  }
  const channel = await readChannel();
  const result = await checkForUpgrade({
    installedVersion: current.manifest.version,
    updaterVersion: INSTALLED_VERSION,
    piVersion: PI_VERSION,
    fetchSignedManifest: () => fetchSignedRelease(`channel-${channel}`),
  });
  if (result.kind === "available" && result.manifest.channel !== channel) {
    return { kind: "failed", error: "Channel manifest does not match the selected channel." };
  }
  if (command.kind === "upgrade_check" || result.kind !== "available") return result;
  return performInstall(result, ctx, "install");
}
