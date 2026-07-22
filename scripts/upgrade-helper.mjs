#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REQUEST_KEYS = [
  "expectedAssetByteSize",
  "expectedAssetSha256",
  "expectedCommit",
  "expectedPackageDigest",
  "piPid",
  "piProcessIdentity",
  "piVersion",
  "priorAssetByteSize",
  "priorAssetSha256",
  "priorCommit",
  "priorPackageDigest",
  "priorTag",
  "signedTargetTag",
  "stagingDirectory",
  "settingsExisted",
  "settingsBackupSha256",
  "targetTag",
].sort();
const SHA256 = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isInside(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
}

export function validateHelperRequest(value) {
  if (!isRecord(value) || Object.keys(value).sort().join("\0") !== REQUEST_KEYS.join("\0")) return null;
  if (!Number.isSafeInteger(value.piPid) || value.piPid <= 0) return null;
  if (!Number.isSafeInteger(value.expectedAssetByteSize) || value.expectedAssetByteSize < 0) return null;
  if (!Number.isSafeInteger(value.priorAssetByteSize) || value.priorAssetByteSize < 0) return null;
  if (typeof value.settingsExisted !== "boolean") return null;
  for (const key of REQUEST_KEYS.filter((key) => key !== "piPid" && key !== "expectedAssetByteSize" && key !== "priorAssetByteSize" && key !== "settingsExisted")) {
    if (typeof value[key] !== "string" || value[key].length === 0) return null;
  }
  if (!COMMIT.test(value.expectedCommit) || !COMMIT.test(value.priorCommit)) return null;
  if (!SHA256.test(value.expectedAssetSha256) || !SHA256.test(value.expectedPackageDigest) || !SHA256.test(value.priorAssetSha256) || !SHA256.test(value.priorPackageDigest) || !SHA256.test(value.settingsBackupSha256)) return null;
  const stagingDirectory = resolve(value.stagingDirectory);
  if (!isInside(resolve(tmpdir()), stagingDirectory) || !stagingDirectory.startsWith(`${resolve(tmpdir())}${process.platform === "win32" ? "\\" : "/"}haveurpin3atit-upgrade-`)) return null;
  return { ...value, stagingDirectory };
}

function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function verifySecureStagingDirectory(directory) {
  const [canonical, canonicalParent, canonicalTmp, info] = await Promise.all([
    realpath(directory),
    realpath(dirname(directory)),
    realpath(tmpdir()),
    lstat(directory),
  ]);
  if (canonical !== join(canonicalParent, basename(directory)) || !isInside(canonicalTmp, canonical) || !info.isDirectory() || info.isSymbolicLink()) return false;
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) return false;
  return (info.mode & 0o022) === 0;
}

async function loadVerifiedStagedArtifact(request) {
  try {
    const manifestPath = join(request.stagingDirectory, "release-manifest.json");
    const signaturePath = join(request.stagingDirectory, "release-manifest.sig");
    const packagePath = join(request.stagingDirectory, "release.zip");
    const [{ verifyReleaseManifest }, manifestText, signatureText, packageBytes] = await Promise.all([
      import("../dist/release/verify.js"),
      readFile(manifestPath, "utf8"),
      readFile(signaturePath, "utf8"),
      readFile(packagePath),
    ]);
    const verified = verifyReleaseManifest(JSON.parse(manifestText), signatureText.trim(), {
      piVersion: request.piVersion,
      assetBytes: packageBytes,
    });
    return verified.ok
      && packageBytes.byteLength === request.expectedAssetByteSize
      && digest(packageBytes) === request.expectedAssetSha256
      && verified.manifest.gitTag === request.targetTag
      && verified.manifest.commit === request.expectedCommit
      && verified.manifest.packageManifestDigest === request.expectedPackageDigest
      ? {
          manifestBytes: Buffer.from(manifestText, "utf8"),
          packageBytes,
          signatureBytes: Buffer.from(signatureText, "utf8"),
        }
      : null;
  } catch {
    return null;
  }
}

async function verifyStagedManifest(request) {
  return (await loadVerifiedStagedArtifact(request)) !== null;
}

async function treeDigest(root) {
  const hasher = createHash("sha256");
  async function visit(directory, prefix = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Installed release contains a symbolic link.");
      if (entry.isDirectory()) {
        hasher.update(`D\0${relativePath}\0`);
        await visit(absolutePath, relativePath);
      } else if (entry.isFile()) {
        const bytes = await readFile(absolutePath);
        hasher.update(`F\0${relativePath}\0${bytes.byteLength}\0`);
        hasher.update(bytes);
      } else {
        throw new Error("Installed release contains an unsupported filesystem entry.");
      }
    }
  }
  await visit(root);
  return hasher.digest("hex");
}

async function extractVerifiedBytes(bytes, destination) {
  const path = join(tmpdir(), `haveurpin3atit-verified-${process.pid}-${Date.now()}.zip`);
  const handle = await open(path, "wx+", 0o600);
  try {
    await handle.write(bytes, 0, bytes.byteLength, 0);
    await handle.sync();
    await rm(path, { force: true });
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn("unzip", ["-qq", "/dev/fd/3", "-d", destination], {
        stdio: ["ignore", "ignore", "pipe", handle.fd],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk) => { stderr += chunk.toString(); });
      child.once("error", rejectPromise);
      child.once("exit", (code) => code === 0 ? resolvePromise() : rejectPromise(new Error(`unzip failed (${code}): ${stderr.trim()}`)));
    });
  } finally {
    await handle.close();
    await rm(path, { force: true });
  }
}

async function verifyInstalledRelease(packageRoot, expected, piVersion) {
  try {
    const [{ verifyReleaseManifest }, manifestText, signatureText, packageBytes] = await Promise.all([
      import("../dist/release/verify.js"),
      readFile(join(packageRoot, "release-manifest.json"), "utf8"),
      readFile(join(packageRoot, "release-manifest.sig"), "utf8"),
      readFile(join(packageRoot, "package.json")),
    ]);
    const verified = verifyReleaseManifest(JSON.parse(manifestText), signatureText.trim(), { piVersion });
    return verified.ok
      && verified.manifest.gitTag === expected.tag
      && verified.manifest.commit === expected.commit
      && verified.manifest.packageManifestDigest === expected.packageManifestDigest
      && digest(packageBytes) === expected.packageManifestDigest
      && (expected.treeDigest === undefined || await treeDigest(packageRoot) === expected.treeDigest);
  } catch {
    return false;
  }
}

async function loadVerifiedPriorArtifact(request, settingsBackupPath) {
  try {
    const [backupBytes, priorBytes, { verifyReleaseManifest }, manifestText, signatureText] = await Promise.all([
      readFile(settingsBackupPath),
      readFile(join(request.stagingDirectory, "prior-release.zip")),
      import("../dist/release/verify.js"),
      readFile(join(request.stagingDirectory, "prior-release-manifest.json"), "utf8"),
      readFile(join(request.stagingDirectory, "prior-release-manifest.sig"), "utf8"),
    ]);
    if (digest(backupBytes) !== request.settingsBackupSha256) return null;
    const verified = verifyReleaseManifest(JSON.parse(manifestText), signatureText.trim(), {
      piVersion: request.piVersion,
      assetBytes: priorBytes,
    });
    return verified.ok
      && priorBytes.byteLength === request.priorAssetByteSize
      && digest(priorBytes) === request.priorAssetSha256
      && verified.manifest.gitTag === request.priorTag
      && verified.manifest.commit === request.priorCommit
      && verified.manifest.packageManifestDigest === request.priorPackageDigest
      ? {
          manifestBytes: Buffer.from(manifestText, "utf8"),
          packageBytes: priorBytes,
          signatureBytes: Buffer.from(signatureText, "utf8"),
        }
      : null;
  } catch {
    return null;
  }
}

async function verifyPriorManifest(request, settingsBackupPath) {
  return (await loadVerifiedPriorArtifact(request, settingsBackupPath)) !== null;
}

export async function getProcessIdentity(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return null;
    if (error?.code !== "EPERM") throw error;
  }
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 5_000,
    });
    const identity = stdout.trim();
    if (!identity) throw new Error("Process identity lookup returned no data.");
    return identity;
  } catch (error) {
    throw new Error(`Could not observe Pi process ${pid}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function waitForProcessExit(pid, expectedIdentity, timeoutMs = 300_000, readIdentity = getProcessIdentity) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const identity = await readIdentity(pid);
    if (identity === null || identity !== expectedIdentity) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error("Pi did not exit before the helper deadline.");
}

function isOwnedSetting(value) {
  if (typeof value === "string") return value.toLowerCase().includes("haveurpin3atit");
  return isRecord(value) && typeof value.source === "string" && value.source.toLowerCase().includes("haveurpin3atit");
}

async function writeSettingsAtomic(settingsPath, settings) {
  await mkdir(dirname(settingsPath), { recursive: true });
  const temporary = `${settingsPath}.${process.pid}.tmp`;
  await rm(temporary, { force: true });
  await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  await rename(temporary, settingsPath);
}

async function pinOwnedPackage(settingsPath, packageRoot) {
  const parsed = JSON.parse(await readFile(settingsPath, "utf8"));
  if (!isRecord(parsed)) throw new Error("Current Pi settings are invalid.");
  const packages = Array.isArray(parsed.packages) ? parsed.packages.filter((value) => !isOwnedSetting(value)) : [];
  await writeSettingsAtomic(settingsPath, { ...parsed, packages: [...packages, packageRoot] });
}

export async function injectReleaseEvidence(packageRoot, manifestBytes, signatureBytes) {
  await Promise.all([
    writeFile(join(packageRoot, "release-manifest.json"), manifestBytes, { flag: "wx", mode: 0o600 }),
    writeFile(join(packageRoot, "release-manifest.sig"), signatureBytes, { flag: "wx", mode: 0o600 }),
  ]);
}

async function materializeVerifiedArtifact({ bytes, commit, manifestBytes, packageManifestDigest, signatureBytes, tag }, agentRoot, settingsPath, piVersion) {
  const releasesRoot = join(agentRoot, "haveurpin3atit", "releases");
  const packageRoot = join(releasesRoot, commit);
  const temporaryRoot = `${packageRoot}.${process.pid}.tmp`;
  await mkdir(releasesRoot, { recursive: true });
  await rm(temporaryRoot, { recursive: true, force: true });
  await mkdir(temporaryRoot, { mode: 0o700 });
  await extractVerifiedBytes(bytes, temporaryRoot);
  await injectReleaseEvidence(temporaryRoot, manifestBytes, signatureBytes);
  const extracted = await verifyInstalledRelease(temporaryRoot, {
    tag,
    commit,
    packageManifestDigest,
  }, piVersion);
  if (!extracted) throw new Error("Extracted release does not match its signed manifest.");
  const expectedTreeDigest = await treeDigest(temporaryRoot);
  await rm(packageRoot, { recursive: true, force: true });
  await rename(temporaryRoot, packageRoot);
  if (await treeDigest(packageRoot) !== expectedTreeDigest) throw new Error("Placed release differs from the verified extraction.");
  const validationAgentRoot = await mkdtemp(join(tmpdir(), "haveurpin3atit-pi-validation-"));
  try {
    await execFileAsync("pi", ["install", packageRoot], {
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", PI_CODING_AGENT_DIR: validationAgentRoot },
    });
  } finally {
    await rm(validationAgentRoot, { recursive: true, force: true });
  }
  if (await treeDigest(packageRoot) !== expectedTreeDigest) throw new Error("Pi package validation changed the verified release tree.");
  await pinOwnedPackage(settingsPath, packageRoot);
  if (await treeDigest(packageRoot) !== expectedTreeDigest) {
    await disableOwnedPackage(settingsPath);
    throw new Error("Release tree changed during activation; the package was disabled.");
  }
  return { packageRoot, treeDigest: expectedTreeDigest };
}

async function installVerifiedArtifact(request, agentRoot, settingsPath) {
  if (!await verifySecureStagingDirectory(request.stagingDirectory)) {
    throw new Error("Staged release changed before installation.");
  }
  const artifact = await loadVerifiedStagedArtifact(request);
  if (!artifact) throw new Error("Staged release changed before installation.");
  return materializeVerifiedArtifact({
    bytes: artifact.packageBytes,
    commit: request.expectedCommit,
    manifestBytes: artifact.manifestBytes,
    packageManifestDigest: request.expectedPackageDigest,
    signatureBytes: artifact.signatureBytes,
    tag: request.targetTag,
  }, agentRoot, settingsPath, request.piVersion);
}

async function installVerifiedPriorArtifact(request, agentRoot, settingsPath, settingsBackupPath) {
  if (!await verifySecureStagingDirectory(request.stagingDirectory)) {
    throw new Error("Prior release staging changed before rollback.");
  }
  const artifact = await loadVerifiedPriorArtifact(request, settingsBackupPath);
  if (!artifact) throw new Error("Prior release evidence changed before rollback.");
  return materializeVerifiedArtifact({
    bytes: artifact.packageBytes,
    commit: request.priorCommit,
    manifestBytes: artifact.manifestBytes,
    packageManifestDigest: request.priorPackageDigest,
    signatureBytes: artifact.signatureBytes,
    tag: request.priorTag,
  }, agentRoot, settingsPath, request.piVersion);
}

async function disableOwnedPackage(settingsPath) {
  const parsed = JSON.parse(await readFile(settingsPath, "utf8"));
  if (!isRecord(parsed)) throw new Error("Current Pi settings are invalid.");
  const packages = Array.isArray(parsed.packages) ? parsed.packages.filter((value) => !isOwnedSetting(value)) : [];
  const extensions = Array.isArray(parsed.extensions) ? parsed.extensions.filter((value) => !isOwnedSetting(value)) : [];
  await writeSettingsAtomic(settingsPath, { ...parsed, packages, extensions });
}

export async function restoreScopedSettings(settingsPath, backupPath, settingsExisted, expectedDigest, replacementRoot) {
  const backupBytes = await readFile(backupPath);
  if (expectedDigest !== undefined && digest(backupBytes) !== expectedDigest) throw new Error("Scoped settings backup changed after staging.");
  const backup = JSON.parse(backupBytes.toString("utf8"));
  if (!isRecord(backup) || !Array.isArray(backup.packages) || !Array.isArray(backup.extensions)) {
    throw new Error("Scoped settings backup is invalid.");
  }
  let current = {};
  try {
    const parsed = JSON.parse(await readFile(settingsPath, "utf8"));
    if (!isRecord(parsed)) throw new Error("Current Pi settings are invalid.");
    current = parsed;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const next = { ...current };
  const currentPackages = Array.isArray(current.packages) ? current.packages : [];
  const currentExtensions = Array.isArray(current.extensions) ? current.extensions : [];
  const restoredPackages = replacementRoot === undefined
    ? backup.packages
    : backup.packages.length === 0
      ? [replacementRoot]
      : backup.packages.map((value) => (isRecord(value) ? { ...value, source: replacementRoot } : replacementRoot));
  const restoredExtensions = replacementRoot === undefined ? backup.extensions : backup.extensions.map(() => join(replacementRoot, "dist", "extension", "index.js"));
  const packages = [...currentPackages.filter((value) => !isOwnedSetting(value)), ...restoredPackages];
  const extensions = [...currentExtensions.filter((value) => !isOwnedSetting(value)), ...restoredExtensions];
  if (packages.length > 0 || "packages" in current || backup.packages.length > 0) next.packages = packages;
  if (extensions.length > 0 || "extensions" in current || backup.extensions.length > 0) next.extensions = extensions;
  if (!settingsExisted && Object.keys(next).every((key) => (key === "packages" || key === "extensions") && Array.isArray(next[key]) && next[key].length === 0)) {
    await rm(settingsPath, { force: true });
    return;
  }
  await writeSettingsAtomic(settingsPath, next);
}

export async function runHelperRequest(request, overrides = {}) {
  const validated = validateHelperRequest(request);
  if (!validated) return { state: "failed", error: "Invalid helper request." };
  const agentRoot = resolve(overrides.agentRoot ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
  const settingsPath = join(agentRoot, "settings.json");
  const settingsBackupPath = join(validated.stagingDirectory, "settings.backup.json");
  const receiptPath = join(agentRoot, "upgrade-receipts", `${Date.now()}-${validated.targetTag}.json`);
  let installedRoot;
  const deps = {
    piPid: validated.piPid,
    priorTag: validated.priorTag,
    targetTag: validated.targetTag,
    signedTargetTag: validated.signedTargetTag,
    expectedCommit: validated.expectedCommit,
    expectedPackageDigest: validated.expectedPackageDigest,
    verifySignedTarget: overrides.verifySignedTarget ?? (async () => await verifySecureStagingDirectory(validated.stagingDirectory) && await verifyStagedManifest(validated)),
    verifyPriorRelease: overrides.verifyPriorRelease ?? (() => verifyPriorManifest(validated, settingsBackupPath)),
    waitForExit: overrides.waitForExit ?? ((pid) => waitForProcessExit(pid, validated.piProcessIdentity)),
    installVerifiedPackage: overrides.installVerifiedPackage ?? (async () => { installedRoot = await installVerifiedArtifact(validated, agentRoot, settingsPath); }),
    verifyInstalled: overrides.verifyInstalled ?? ((expected) => installedRoot
      ? verifyInstalledRelease(installedRoot.packageRoot, { ...expected, tag: validated.targetTag, treeDigest: installedRoot.treeDigest }, validated.piVersion)
      : Promise.resolve(false)),
    restorePriorRelease: overrides.restorePriorRelease ?? (async () => {
      const restoredArtifact = await installVerifiedPriorArtifact(validated, agentRoot, settingsPath, settingsBackupPath);
      const expectedPrior = {
        tag: validated.priorTag,
        commit: validated.priorCommit,
        packageManifestDigest: validated.priorPackageDigest,
        treeDigest: restoredArtifact.treeDigest,
      };
      if (!await verifyInstalledRelease(restoredArtifact.packageRoot, expectedPrior, validated.piVersion)) {
        throw new Error("Prior release changed before rollback activation.");
      }
      await restoreScopedSettings(settingsPath, settingsBackupPath, validated.settingsExisted, validated.settingsBackupSha256, restoredArtifact.packageRoot);
      if (!await verifyInstalledRelease(restoredArtifact.packageRoot, expectedPrior, validated.piVersion)) {
        await disableOwnedPackage(settingsPath);
        throw new Error("Restored package changed during rollback activation; the package was disabled.");
      }
    }),
    writeReceipt: overrides.writeReceipt ?? (async (result) => {
      await mkdir(join(agentRoot, "upgrade-receipts"), { recursive: true });
      await writeFile(receiptPath, `${JSON.stringify({
        ...result,
        finishedAt: new Date().toISOString(),
        priorCommit: validated.priorCommit,
        priorPackageDigest: validated.priorPackageDigest,
        priorTag: validated.priorTag,
        targetCommit: validated.expectedCommit,
        targetPackageDigest: validated.expectedPackageDigest,
        targetTag: validated.targetTag,
      }, null, 2)}\n`, { flag: "wx" });
    }),
  };
  const runner = overrides.runUpgradeHelper
    ?? (await import("../dist/upgrade/controller.js")).runUpgradeHelper;
  return runner(deps);
}

async function main() {
  if (process.argv.length !== 4 || process.argv[2] !== "--request") throw new Error("Usage: upgrade-helper.mjs --request <request.json>");
  const request = JSON.parse(await readFile(process.argv[3], "utf8"));
  const result = await runHelperRequest(request);
  if (result.state === "failed") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
