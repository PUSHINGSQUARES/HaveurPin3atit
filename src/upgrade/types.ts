import type { ReleaseManifest, ReleaseChannel } from "../release/schema.js";
import type { VerifyReleaseError } from "../release/verify.js";

export type UpgradeState =
  | "checking"
  | "current"
  | "available"
  | "cancelled"
  | "staged"
  | "awaiting_exit"
  | "installed"
  | "rolled_back"
  | "failed";

export type UpgradeCandidate = {
  kind: "available";
  version: string;
  tag: string;
  summary: string;
  manifest: ReleaseManifest;
  signature: string;
};

export type UpgradeCheckResult =
  | { kind: "current"; version: string }
  | UpgradeCandidate
  | { kind: "failed"; error: VerifyReleaseError | "older_release" | "updater_incompatible" | "fetch_failed" };

export type StagedUpgrade = UpgradeCandidate & {
  stagingDirectory: string;
  packagePath: string;
};

export type UpgradeResult =
  | { state: "current"; version: string }
  | { state: "cancelled" }
  | { state: "awaiting_exit"; version: string }
  | { state: "failed"; error: string };

export type HelperResult =
  | { state: "installed"; tag: string; receiptError?: string }
  | { state: "rolled_back"; tag: string; receiptError?: string }
  | { state: "failed"; error: string; receiptError?: string };

export type UpgradeCommand =
  | { kind: "upgrade" }
  | { kind: "upgrade_check" }
  | { kind: "upgrade_channel"; channel: ReleaseChannel }
  | { kind: "upgrade_rollback" }
  | { kind: "version" };
