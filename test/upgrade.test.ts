import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { ReleaseManifest } from "../src/release/schema.js";
import { checkForUpgrade, compareReleaseVersions, satisfiesUpdaterMinimum } from "../src/upgrade/check.js";
import {
  confirmChannelChange,
  parseUpgradeCommand,
  runRollback,
  runUpgrade,
  runUpgradeHelper,
} from "../src/upgrade/controller.js";
import { stageAndVerifyUpgrade } from "../src/upgrade/stage.js";

const assetBytes = Buffer.from("upgrade fixture", "utf8");
const manifest: ReleaseManifest = {
  version: "1.0.0-rc.2",
  channel: "rc",
  gitTag: "v1.0.0-rc.2",
  commit: "1".repeat(40),
  piCompatibility: ">=0.80.10 <0.81.0",
  asset: {
    url: "https://example.invalid/release.zip",
    byteSize: assetBytes.byteLength,
    sha256: "dcbd47236dddd66342892bae1325e3084a47da2855b23f2a9cbc6a569effa4b8",
  },
  packageManifestDigest: "2".repeat(64),
  providerMatrixDigest: "3".repeat(64),
  releaseNotesDigest: "4".repeat(64),
  minimumUpdaterVersion: "1.0.0-rc.1",
  publishedAt: "2026-07-21T20:00:00.000Z",
};

const candidate = {
  kind: "available" as const,
  version: manifest.version,
  tag: manifest.gitTag,
  summary: "RC2",
  manifest,
  signature: Buffer.alloc(64).toString("base64"),
};

describe("prompted upgrades", () => {
  it("injects the exact verified release evidence beside an extracted payload", async () => {
    // @ts-expect-error The JavaScript helper is outside the TypeScript build graph.
    const { injectReleaseEvidence } = await import("../scripts/upgrade-helper.mjs");
    const directory = await mkdtemp(join(tmpdir(), "haveur-evidence-"));
    const manifestBytes = Buffer.from('{"version":"1.0.0-rc.2"}\n', "utf8");
    const signatureBytes = Buffer.from("verified-signature\n", "utf8");
    try {
      await injectReleaseEvidence(directory, manifestBytes, signatureBytes);
      expect(await readFile(join(directory, "release-manifest.json"))).toEqual(manifestBytes);
      expect(await readFile(join(directory, "release-manifest.sig"))).toEqual(signatureBytes);
      await expect(injectReleaseEvidence(directory, manifestBytes, signatureBytes)).rejects.toMatchObject({ code: "EEXIST" });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("validates a closed detached-helper request before delegation", async () => {
    // The helper is intentionally plain ESM because Pi launches it after the parent exits.
    // @ts-expect-error The JavaScript helper is outside the TypeScript build graph.
    const { runHelperRequest, validateHelperRequest } = await import("../scripts/upgrade-helper.mjs");
    const request = {
      expectedAssetByteSize: manifest.asset.byteSize,
      expectedAssetSha256: manifest.asset.sha256,
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      piPid: 42,
      piProcessIdentity: "Tue Jul 21 20:00:00 2026",
      piVersion: "0.80.10",
      priorAssetByteSize: 123,
      priorAssetSha256: "7".repeat(64),
      priorCommit: "0".repeat(40),
      priorPackageDigest: "5".repeat(64),
      priorTag: "v1.0.0-rc.1",
      settingsBackupSha256: "6".repeat(64),
      settingsExisted: true,
      signedTargetTag: manifest.gitTag,
      stagingDirectory: join(tmpdir(), "haveurpin3atit-upgrade-fixture"),
      targetTag: manifest.gitTag,
    };
    const runner = vi.fn(async () => ({ state: "installed", tag: manifest.gitTag }));

    expect(validateHelperRequest({ ...request, extra: true })).toBeNull();
    expect(validateHelperRequest({ ...request, priorCommit: "main" })).toBeNull();
    expect(validateHelperRequest({ ...request, stagingDirectory: join(tmpdir(), "..", "outside") })).toBeNull();
    await expect(runHelperRequest(request, { runUpgradeHelper: runner })).resolves.toEqual({
      state: "installed",
      tag: manifest.gitTag,
    });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it("check mode is read-only", async () => {
    const snapshot = { tag: "v1.0.0-rc.1", settings: "unchanged" };
    const readState = vi.fn(() => structuredClone(snapshot));
    const write = vi.fn();
    await checkForUpgrade({
      installedVersion: "1.0.0-rc.1",
      piVersion: "0.80.10",
      fetchSignedManifest: vi.fn(async () => ({ manifest: {}, signature: undefined })),
      readState,
      write,
    });
    expect(readState()).toEqual(snapshot);
    expect(write).not.toHaveBeenCalled();
  });

  it("dismissed confirmation cancels without staging", async () => {
    const stageAndVerify = vi.fn();
    const result = await runUpgrade({
      check: vi.fn(async () => candidate),
      confirm: vi.fn(async () => undefined),
      stageAndVerify,
      writeScopedBackup: vi.fn(),
      launchDetachedHelper: vi.fn(),
    });
    expect(result).toEqual({ state: "cancelled" });
    expect(stageAndVerify).not.toHaveBeenCalled();
  });

  it("defaults the install confirmation to cancel", async () => {
    const confirm = vi.fn(async () => "install" as const);
    const staged = { ...candidate, stagingDirectory: "/tmp/stage", packagePath: "/tmp/stage/release.zip" };
    const result = await runUpgrade({
      check: vi.fn(async () => candidate),
      confirm,
      stageAndVerify: vi.fn(async () => staged),
      writeScopedBackup: vi.fn(async () => undefined),
      launchDetachedHelper: vi.fn(async () => undefined),
    });

    expect(confirm).toHaveBeenCalledWith("RC2", { defaultChoice: "cancel" });
    expect(result).toEqual({ state: "awaiting_exit", version: "1.0.0-rc.2" });
  });

  it("parses only the complete upgrade command grammar", () => {
    expect(parseUpgradeCommand("upgrade")).toEqual({ kind: "upgrade" });
    expect(parseUpgradeCommand("upgrade check")).toEqual({ kind: "upgrade_check" });
    expect(parseUpgradeCommand("upgrade channel rc")).toEqual({ kind: "upgrade_channel", channel: "rc" });
    expect(parseUpgradeCommand("upgrade channel stable")).toEqual({ kind: "upgrade_channel", channel: "stable" });
    expect(parseUpgradeCommand("upgrade rollback")).toEqual({ kind: "upgrade_rollback" });
    expect(parseUpgradeCommand("version")).toEqual({ kind: "version" });
    expect(parseUpgradeCommand("upgrade channel main")).toBeNull();
    expect(parseUpgradeCommand("upgrade check extra")).toBeNull();
  });

  it("requires two cancel-default confirmations before changing channel", async () => {
    const confirm = vi.fn()
      .mockResolvedValueOnce("confirm")
      .mockResolvedValueOnce(undefined);
    const writeChannel = vi.fn(async () => undefined);

    expect(await confirmChannelChange("stable", confirm, writeChannel)).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenNthCalledWith(1, expect.any(String), { defaultChoice: "cancel" });
    expect(confirm).toHaveBeenNthCalledWith(2, expect.any(String), { defaultChoice: "cancel" });
    expect(writeChannel).not.toHaveBeenCalled();
  });

  it("rolls back only to a selected signed tag after cancel-default confirmation", async () => {
    const launchDetachedRollback = vi.fn(async () => undefined);
    const result = await runRollback({
      selectedTag: "v1.0.0-rc.1",
      verifySignedTag: vi.fn(async () => true),
      confirm: vi.fn(async () => "rollback"),
      launchDetachedRollback,
    });
    expect(result).toEqual({ state: "awaiting_exit", version: "1.0.0-rc.1" });
    expect(launchDetachedRollback).toHaveBeenCalledWith("v1.0.0-rc.1");

    await expect(runRollback({
      selectedTag: "main",
      verifySignedTag: vi.fn(async () => true),
      confirm: vi.fn(),
      launchDetachedRollback,
    })).resolves.toEqual({ state: "failed", error: "Rollback target is not a signed release tag." });
  });

  it("orders prereleases and rejects an older channel candidate", () => {
    expect(compareReleaseVersions("1.0.0-rc.2", "1.0.0-rc.1")).toBeGreaterThan(0);
    expect(compareReleaseVersions("1.0.0", "1.0.0-rc.9")).toBeGreaterThan(0);
    expect(compareReleaseVersions("1.0.0-rc.1", "1.0.0-rc.2")).toBeLessThan(0);
    expect(compareReleaseVersions("1.0.0-rc.100000000000000000000", "1.0.0-rc.9")).toBeGreaterThan(0);
    expect(compareReleaseVersions("1.0.0-rc.01", "1.0.0-rc.1")).toBeNull();
    expect(satisfiesUpdaterMinimum("1.0.0-rc.1", "1.0.0-rc.2")).toBe(false);
  });

  it("does not roll back a verified install when receipt writing fails", async () => {
    const restorePriorRelease = vi.fn(async () => undefined);
    const result = await runUpgradeHelper({
      piPid: 42,
      priorTag: "v1.0.0-rc.1",
      targetTag: manifest.gitTag,
      signedTargetTag: manifest.gitTag,
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      verifySignedTarget: vi.fn(async () => true),
      verifyPriorRelease: vi.fn(async () => true),
      waitForExit: vi.fn(async () => undefined),
      installVerifiedPackage: vi.fn(async () => undefined),
      verifyInstalled: vi.fn(async () => true),
      restorePriorRelease,
      writeReceipt: vi.fn(async () => { throw new Error("disk full"); }),
    });

    expect(result).toEqual({ state: "installed", tag: manifest.gitTag, receiptError: "disk full" });
    expect(restorePriorRelease).not.toHaveBeenCalled();
  });

  it("fails closed when Pi process observation errors", async () => {
    // @ts-expect-error The JavaScript helper is outside the TypeScript build graph.
    const { waitForProcessExit } = await import("../scripts/upgrade-helper.mjs");
    await expect(waitForProcessExit(42, "identity", 100, async () => {
      throw new Error("ps unavailable");
    })).rejects.toThrow(/ps unavailable/u);
  });

  it("restores only owned settings and preserves unrelated changes", async () => {
    // @ts-expect-error The JavaScript helper is outside the TypeScript build graph.
    const { restoreScopedSettings } = await import("../scripts/upgrade-helper.mjs");
    const directory = await mkdtemp(join(tmpdir(), "haveur-settings-"));
    const settingsPath = join(directory, "settings.json");
    const backupPath = join(directory, "settings.backup.json");
    try {
      await writeFile(settingsPath, JSON.stringify({
        theme: "new-theme",
        packages: ["git:github.com/example/other@v2", "git:github.com/PUSHINGSQUARES/HaveurPin3atit@bad"],
        extensions: ["/new/unrelated.js", "/new/haveurpin3atit.js"],
      }));
      await writeFile(backupPath, JSON.stringify({
        packages: ["git:github.com/PUSHINGSQUARES/HaveurPin3atit@v1.0.0-rc.1"],
        extensions: ["/old/haveurpin3atit.js"],
      }));

      await restoreScopedSettings(settingsPath, backupPath, true);
      expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({
        theme: "new-theme",
        packages: ["git:github.com/example/other@v2", "git:github.com/PUSHINGSQUARES/HaveurPin3atit@v1.0.0-rc.1"],
        extensions: ["/new/unrelated.js", "/old/haveurpin3atit.js"],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("restores the prior tag after post-exit verification failure", async () => {
    const installVerifiedPackage = vi.fn(async () => undefined);
    const restorePriorRelease = vi.fn(async () => undefined);
    const result = await runUpgradeHelper({
      piPid: 42,
      priorTag: "v1.0.0-rc.1",
      targetTag: "v1.0.0-rc.2",
      signedTargetTag: "v1.0.0-rc.2",
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      verifySignedTarget: vi.fn(async () => true),
      verifyPriorRelease: vi.fn(async () => true),
      waitForExit: vi.fn(async () => undefined),
      installVerifiedPackage,
      verifyInstalled: vi.fn(async () => false),
      restorePriorRelease,
      writeReceipt: vi.fn(async () => undefined),
    });
    expect(result).toEqual({ state: "rolled_back", tag: "v1.0.0-rc.1" });
    expect(restorePriorRelease).toHaveBeenCalledTimes(1);
  });

  it("rejects branch names before waiting for Pi or installing", async () => {
    const waitForExit = vi.fn(async () => undefined);
    const installVerifiedPackage = vi.fn(async () => undefined);
    const result = await runUpgradeHelper({
      piPid: 42,
      priorTag: "v1.0.0-rc.1",
      targetTag: "main",
      signedTargetTag: "main",
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      verifySignedTarget: vi.fn(async () => true),
      verifyPriorRelease: vi.fn(async () => true),
      waitForExit,
      installVerifiedPackage,
      verifyInstalled: vi.fn(async () => true),
      restorePriorRelease: vi.fn(async () => undefined),
      writeReceipt: vi.fn(async () => undefined),
    });

    expect(result).toEqual({ state: "failed", error: "Target is not an exact signed release tag." });
    expect(waitForExit).not.toHaveBeenCalled();
    expect(installVerifiedPackage).not.toHaveBeenCalled();
  });

  it("rejects an invalid staged manifest before waiting or installing", async () => {
    const waitForExit = vi.fn(async () => undefined);
    const installVerifiedPackage = vi.fn(async () => undefined);
    const result = await runUpgradeHelper({
      piPid: 42,
      priorTag: "v1.0.0-rc.1",
      targetTag: manifest.gitTag,
      signedTargetTag: manifest.gitTag,
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      verifySignedTarget: vi.fn(async () => false),
      verifyPriorRelease: vi.fn(async () => true),
      waitForExit,
      installVerifiedPackage,
      verifyInstalled: vi.fn(async () => true),
      restorePriorRelease: vi.fn(async () => undefined),
      writeReceipt: vi.fn(async () => undefined),
    });

    expect(result).toEqual({ state: "failed", error: "Target manifest signature is invalid." });
    expect(waitForExit).not.toHaveBeenCalled();
    expect(installVerifiedPackage).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated prior-release evidence before waiting or installing", async () => {
    const waitForExit = vi.fn(async () => undefined);
    const installVerifiedPackage = vi.fn(async () => undefined);
    const result = await runUpgradeHelper({
      piPid: 42,
      priorTag: "v1.0.0-rc.1",
      targetTag: manifest.gitTag,
      signedTargetTag: manifest.gitTag,
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      verifySignedTarget: vi.fn(async () => true),
      verifyPriorRelease: vi.fn(async () => false),
      waitForExit,
      installVerifiedPackage,
      verifyInstalled: vi.fn(async () => true),
      restorePriorRelease: vi.fn(async () => undefined),
      writeReceipt: vi.fn(async () => undefined),
    });

    expect(result).toEqual({ state: "failed", error: "Prior release evidence is invalid." });
    expect(waitForExit).not.toHaveBeenCalled();
    expect(installVerifiedPackage).not.toHaveBeenCalled();
  });

  it("verifies the installed commit and digest from the signed target", async () => {
    const verifyInstalled = vi.fn(async () => true);
    const result = await runUpgradeHelper({
      piPid: 42,
      priorTag: "v1.0.0-rc.1",
      targetTag: manifest.gitTag,
      signedTargetTag: manifest.gitTag,
      expectedCommit: manifest.commit,
      expectedPackageDigest: manifest.packageManifestDigest,
      verifySignedTarget: vi.fn(async () => true),
      verifyPriorRelease: vi.fn(async () => true),
      waitForExit: vi.fn(async () => undefined),
      installVerifiedPackage: vi.fn(async () => undefined),
      verifyInstalled,
      restorePriorRelease: vi.fn(async () => undefined),
      writeReceipt: vi.fn(async () => undefined),
    });

    expect(result).toEqual({ state: "installed", tag: manifest.gitTag });
    expect(verifyInstalled).toHaveBeenCalledWith({
      commit: manifest.commit,
      packageManifestDigest: manifest.packageManifestDigest,
    });
  });

  it("verifies package integrity and shape before writing into the staging directory", async () => {
    const createTempDirectory = vi.fn(async () => "/tmp/stage");
    const writePackage = vi.fn(async () => "/tmp/stage/release.zip");
    const staged = await stageAndVerifyUpgrade(candidate, {
      createTempDirectory,
      downloadAsset: vi.fn(async () => assetBytes),
      writePackage,
      inspectPackage: vi.fn(async () => ({
        entries: [
          { path: "dist/", type: "directory" as const },
          { path: "package.json", type: "file" as const },
          { path: "dist/extension/index.js", type: "file" as const },
        ],
        packageJson: { scripts: { test: "vitest run" } },
      })),
      runOfflineSmoke: vi.fn(async () => true),
    });

    expect(staged).toMatchObject({ stagingDirectory: "/tmp/stage", packagePath: "/tmp/stage/release.zip" });
    expect(createTempDirectory).toHaveBeenCalledTimes(1);
    expect(writePackage).toHaveBeenCalledWith("/tmp/stage", assetBytes);
  });

  it("rejects checksum failure and lifecycle scripts without staging", async () => {
    const createTempDirectory = vi.fn(async () => "/tmp/stage");
    const common = {
      createTempDirectory,
      writePackage: vi.fn(async () => "/tmp/stage/release.zip"),
      runOfflineSmoke: vi.fn(async () => true),
    };
    await expect(stageAndVerifyUpgrade(candidate, {
      ...common,
      downloadAsset: vi.fn(async () => Buffer.from("tampered")),
      inspectPackage: vi.fn(),
    })).rejects.toThrow(/checksum/u);
    expect(createTempDirectory).not.toHaveBeenCalled();

    await expect(stageAndVerifyUpgrade(candidate, {
      ...common,
      downloadAsset: vi.fn(async () => assetBytes),
      inspectPackage: vi.fn(async () => ({
        entries: [
          { path: "package.json", type: "file" as const },
          { path: "dist/extension/index.js", type: "file" as const },
        ],
        packageJson: { scripts: { postinstall: "node surprise.js" } },
      })),
    })).rejects.toThrow(/lifecycle/u);
    expect(createTempDirectory).toHaveBeenCalledTimes(1);
  });

  it("rejects traversal, Windows absolute paths, and symlinks before staging", async () => {
    for (const unsafe of ["../escape", "C:/escape", "dist\\escape", "dist/../escape"]) {
      const createTempDirectory = vi.fn(async () => "/tmp/stage");
      await expect(stageAndVerifyUpgrade(candidate, {
        createTempDirectory,
        downloadAsset: vi.fn(async () => assetBytes),
        writePackage: vi.fn(),
        inspectPackage: vi.fn(async () => ({
          entries: [
            { path: "package.json", type: "file" as const },
            { path: "dist/extension/index.js", type: "file" as const },
            { path: unsafe, type: unsafe === "../escape" ? "symlink" as const : "file" as const },
          ],
          packageJson: {},
        })),
        runOfflineSmoke: vi.fn(),
      })).rejects.toThrow(/unsafe/u);
      expect(createTempDirectory).toHaveBeenCalledTimes(1);
    }
  });

  it("rejects duplicate, case-colliding, and expanded lifecycle entries", async () => {
    for (const extraEntries of [
      [{ path: "package.json", type: "file" as const }],
      [{ path: "DIST/extension/index.js", type: "file" as const }],
    ]) {
      await expect(stageAndVerifyUpgrade(candidate, {
        createTempDirectory: vi.fn(async () => "/tmp/stage"),
        downloadAsset: vi.fn(async () => assetBytes),
        writePackage: vi.fn(async () => "/tmp/stage/release.zip"),
        inspectPackage: vi.fn(async () => ({
          entries: [
            { path: "package.json", type: "file" as const },
            { path: "dist/extension/index.js", type: "file" as const },
            ...extraEntries,
          ],
          packageJson: {},
        })),
        runOfflineSmoke: vi.fn(),
      })).rejects.toThrow(/duplicate|case-colliding/u);
    }

    await expect(stageAndVerifyUpgrade(candidate, {
      createTempDirectory: vi.fn(async () => "/tmp/stage"),
      downloadAsset: vi.fn(async () => assetBytes),
      writePackage: vi.fn(async () => "/tmp/stage/release.zip"),
      inspectPackage: vi.fn(async () => ({
        entries: [
          { path: "package.json", type: "file" as const },
          { path: "dist/extension/index.js", type: "file" as const },
        ],
        packageJson: { scripts: { prepack: "node surprise.js" } },
      })),
      runOfflineSmoke: vi.fn(),
    })).rejects.toThrow(/lifecycle/u);
  });
});
