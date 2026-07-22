import type { ReleaseChannel } from "../release/schema.js";
import type {
  HelperResult,
  StagedUpgrade,
  UpgradeCandidate,
  UpgradeCheckResult,
  UpgradeCommand,
  UpgradeResult,
} from "./types.js";

export type RunUpgradeDeps = {
  readonly check: () => Promise<UpgradeCheckResult>;
  readonly confirm: (summary: string, options: { defaultChoice: "cancel" }) => Promise<"install" | undefined>;
  readonly stageAndVerify: (candidate: UpgradeCandidate) => Promise<StagedUpgrade>;
  readonly writeScopedBackup: () => Promise<void>;
  readonly launchDetachedHelper: (staged: StagedUpgrade) => Promise<void>;
};

export type UpgradeHelperDeps = {
  readonly piPid: number;
  readonly priorTag: string;
  readonly targetTag: string;
  readonly signedTargetTag: string;
  readonly expectedCommit: string;
  readonly expectedPackageDigest: string;
  readonly verifySignedTarget: () => Promise<boolean>;
  readonly verifyPriorRelease: () => Promise<boolean>;
  readonly waitForExit: (pid: number) => Promise<void>;
  readonly installVerifiedPackage: () => Promise<void>;
  readonly verifyInstalled: (expected: { commit: string; packageManifestDigest: string }) => Promise<boolean>;
  readonly restorePriorRelease: () => Promise<void>;
  readonly writeReceipt: (result: HelperResult) => Promise<void>;
};

export type RollbackDeps = {
  readonly selectedTag: string;
  readonly verifySignedTag: (tag: string) => Promise<boolean>;
  readonly confirm: (message: string, options: { defaultChoice: "cancel" }) => Promise<"rollback" | undefined>;
  readonly launchDetachedRollback: (tag: string) => Promise<void>;
};

const SIGNED_TAG = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u;

export function isSignedReleaseTag(tag: string): boolean {
  return SIGNED_TAG.test(tag);
}

export function parseUpgradeCommand(input: string): UpgradeCommand | null {
  const tokens = input.trim().split(/\s+/u).filter(Boolean);
  if (tokens.length === 1 && tokens[0] === "version") return { kind: "version" };
  if (tokens[0] !== "upgrade") return null;
  if (tokens.length === 1) return { kind: "upgrade" };
  if (tokens.length === 2 && tokens[1] === "check") return { kind: "upgrade_check" };
  if (tokens.length === 2 && tokens[1] === "rollback") return { kind: "upgrade_rollback" };
  if (tokens.length === 3 && tokens[1] === "channel" && (tokens[2] === "rc" || tokens[2] === "stable")) {
    return { kind: "upgrade_channel", channel: tokens[2] as ReleaseChannel };
  }
  return null;
}

export async function runUpgrade(deps: RunUpgradeDeps): Promise<UpgradeResult> {
  const candidate = await deps.check();
  if (candidate.kind === "current") return { state: "current", version: candidate.version };
  if (candidate.kind === "failed") return { state: "failed", error: candidate.error };
  const accepted = await deps.confirm(candidate.summary, { defaultChoice: "cancel" });
  if (accepted !== "install") return { state: "cancelled" };
  try {
    const staged = await deps.stageAndVerify(candidate);
    await deps.writeScopedBackup();
    await deps.launchDetachedHelper(staged);
    return { state: "awaiting_exit", version: staged.version };
  } catch (error) {
    return { state: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

export async function confirmChannelChange(
  channel: ReleaseChannel,
  confirm: (message: string, options: { defaultChoice: "cancel" }) => Promise<"confirm" | undefined>,
  writeChannel: (channel: ReleaseChannel) => Promise<void>,
): Promise<boolean> {
  const first = await confirm(`Change upgrade channel to ${channel}?`, { defaultChoice: "cancel" });
  if (first !== "confirm") return false;
  const second = await confirm(`Confirm ${channel} channel.`, { defaultChoice: "cancel" });
  if (second !== "confirm") return false;
  await writeChannel(channel);
  return true;
}

export async function runRollback(deps: RollbackDeps): Promise<UpgradeResult> {
  if (!isSignedReleaseTag(deps.selectedTag) || !await deps.verifySignedTag(deps.selectedTag)) {
    return { state: "failed", error: "Rollback target is not a signed release tag." };
  }
  const accepted = await deps.confirm(`Restore ${deps.selectedTag}?`, { defaultChoice: "cancel" });
  if (accepted !== "rollback") return { state: "cancelled" };
  await deps.launchDetachedRollback(deps.selectedTag);
  return { state: "awaiting_exit", version: deps.selectedTag.slice(1) };
}

export async function runUpgradeHelper(deps: UpgradeHelperDeps): Promise<HelperResult> {
  const withReceipt = async (result: HelperResult): Promise<HelperResult> => {
    try {
      await deps.writeReceipt(result);
      return result;
    } catch (error) {
      return { ...result, receiptError: error instanceof Error ? error.message : String(error) };
    }
  };
  if (!Number.isSafeInteger(deps.piPid) || deps.piPid <= 0) return withReceipt({ state: "failed", error: "Invalid Pi PID." });
  if (!isSignedReleaseTag(deps.priorTag)) return withReceipt({ state: "failed", error: "Prior version is not an exact release tag." });
  if (!isSignedReleaseTag(deps.targetTag) || deps.signedTargetTag !== deps.targetTag) {
    return withReceipt({ state: "failed", error: "Target is not an exact signed release tag." });
  }
  if (!await deps.verifySignedTarget()) return withReceipt({ state: "failed", error: "Target manifest signature is invalid." });
  if (!await deps.verifyPriorRelease()) return withReceipt({ state: "failed", error: "Prior release evidence is invalid." });
  try {
    await deps.waitForExit(deps.piPid);
  } catch (error) {
    return withReceipt({ state: "failed", error: error instanceof Error ? error.message : String(error) });
  }
  try {
    await deps.installVerifiedPackage();
    const verified = await deps.verifyInstalled({
      commit: deps.expectedCommit,
      packageManifestDigest: deps.expectedPackageDigest,
    });
    if (!verified) throw new Error("Installed release did not match the signed target.");
    return withReceipt({ state: "installed", tag: deps.targetTag });
  } catch (error) {
    try {
      await deps.restorePriorRelease();
      return withReceipt({ state: "rolled_back", tag: deps.priorTag });
    } catch (rollbackError) {
      const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      return withReceipt({ state: "failed", error: `Rollback failed: ${message}` });
    }
  }
}
