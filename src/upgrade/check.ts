import { verifyReleaseManifest } from "../release/verify.js";
import type { UpgradeCheckResult } from "./types.js";

export type UpgradeCheckDeps = {
  readonly installedVersion: string;
  readonly updaterVersion?: string;
  readonly piVersion: string;
  readonly fetchSignedManifest: () => Promise<{ manifest: unknown; signature?: string }>;
  readonly readState?: () => unknown;
  readonly write?: (...args: unknown[]) => unknown;
};

type ParsedVersion = {
  core: readonly [number, number, number];
  prerelease: readonly string[];
};

function parseVersion(value: string): ParsedVersion | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*))?$/u.exec(value);
  if (!match) return null;
  const core = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (core.some((part) => !Number.isSafeInteger(part))) return null;
  const prerelease = match[4]?.split(".") ?? [];
  if (prerelease.some((part) => /^\d+$/u.test(part) && part.length > 1 && part.startsWith("0"))) return null;
  return { core, prerelease };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) {
    if (left.length !== right.length) return left.length - right.length;
    return left.localeCompare(right);
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return left.localeCompare(right);
}

export function compareReleaseVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] - b.core[index];
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    if (a.prerelease.length === b.prerelease.length) return 0;
    return a.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (a.prerelease[index] === undefined) return -1;
    if (b.prerelease[index] === undefined) return 1;
    const compared = compareIdentifier(a.prerelease[index], b.prerelease[index]);
    if (compared !== 0) return compared;
  }
  return 0;
}

export function satisfiesUpdaterMinimum(current: string, minimum: string): boolean {
  const compared = compareReleaseVersions(current, minimum);
  return compared !== null && compared >= 0;
}

export async function checkForUpgrade(deps: UpgradeCheckDeps): Promise<UpgradeCheckResult> {
  try {
    const fetched = await deps.fetchSignedManifest();
    const verified = verifyReleaseManifest(fetched.manifest, fetched.signature, { piVersion: deps.piVersion });
    if (!verified.ok) return { kind: "failed", error: verified.error };
    const compared = compareReleaseVersions(verified.manifest.version, deps.installedVersion);
    if (compared === null) return { kind: "failed", error: "invalid_schema" };
    if (!satisfiesUpdaterMinimum(deps.updaterVersion ?? deps.installedVersion, verified.manifest.minimumUpdaterVersion)) {
      return { kind: "failed", error: "updater_incompatible" };
    }
    if (compared === 0) return { kind: "current", version: deps.installedVersion };
    if (compared < 0) return { kind: "failed", error: "older_release" };
    return {
      kind: "available",
      version: verified.manifest.version,
      tag: verified.manifest.gitTag,
      summary: [
        `Installed: ${deps.installedVersion}`,
        `Available: ${verified.manifest.gitTag} (${verified.manifest.channel})`,
        `Pi compatibility: ${verified.manifest.piCompatibility}`,
        `Release notes SHA-256: ${verified.manifest.releaseNotesDigest}`,
        `Package SHA-256: ${verified.manifest.asset.sha256}`,
        "Signature: verified",
      ].join("\n"),
      manifest: verified.manifest,
      signature: fetched.signature!,
    };
  } catch {
    return { kind: "failed", error: "fetch_failed" };
  }
}
