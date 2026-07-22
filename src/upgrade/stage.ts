import { isAbsolute, posix } from "node:path";

import { sha256 } from "../release/verify.js";
import type { StagedUpgrade, UpgradeCandidate } from "./types.js";

export type PackageInspection = {
  readonly entries: readonly { path: string; type: "file" | "directory" | "symlink" }[];
  readonly packageJson: { scripts?: Record<string, unknown> };
};

export type StageDeps = {
  readonly createTempDirectory: () => Promise<string>;
  readonly downloadAsset: (url: string) => Promise<Uint8Array>;
  readonly writePackage: (directory: string, bytes: Uint8Array) => Promise<string>;
  readonly inspectPackage: (packagePath: string) => Promise<PackageInspection>;
  readonly runOfflineSmoke: (packagePath: string) => Promise<boolean>;
};

const REQUIRED_FILES = ["package.json", "dist/extension/index.js"];
const LIFECYCLE_SCRIPTS = new Set([
  "dependencies",
  "install",
  "postinstall",
  "postpack",
  "postprepare",
  "postpublish",
  "postversion",
  "preinstall",
  "prepack",
  "prepare",
  "preprepare",
  "prepublish",
  "prepublishOnly",
  "preversion",
  "publish",
  "version",
]);

function isSafeEntry(entry: PackageInspection["entries"][number]): boolean {
  if (entry.path.includes("\\") || /^[A-Za-z]:/u.test(entry.path)) return false;
  const path = entry.type === "directory" && entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
  const segments = path.split("/");
  const normalized = posix.normalize(path);
  return entry.type !== "symlink"
    && path.length > 0
    && !isAbsolute(path)
    && segments.every((segment) => segment !== "" && segment !== "." && segment !== "..")
    && normalized !== ".."
    && !normalized.startsWith("../")
    && !normalized.startsWith("/");
}

function normalizedEntryPath(entry: PackageInspection["entries"][number]): string {
  const path = entry.type === "directory" && entry.path.endsWith("/") ? entry.path.slice(0, -1) : entry.path;
  return posix.normalize(path);
}

export async function stageAndVerifyUpgrade(candidate: UpgradeCandidate, deps: StageDeps): Promise<StagedUpgrade> {
  const bytes = await deps.downloadAsset(candidate.manifest.asset.url);
  if (bytes.byteLength !== candidate.manifest.asset.byteSize || sha256(bytes) !== candidate.manifest.asset.sha256) {
    throw new Error("Downloaded package checksum does not match the signed manifest.");
  }
  const stagingDirectory = await deps.createTempDirectory();
  const packagePath = await deps.writePackage(stagingDirectory, bytes);
  const inspection = await deps.inspectPackage(packagePath);
  if (!inspection.entries.every(isSafeEntry)) throw new Error("Release package contains an unsafe entry.");
  const normalizedPaths = inspection.entries.map(normalizedEntryPath);
  const exactPaths = new Set(normalizedPaths);
  const caseFoldedPaths = new Set(normalizedPaths.map((path) => path.toLocaleLowerCase("en-US")));
  if (exactPaths.size !== normalizedPaths.length || caseFoldedPaths.size !== normalizedPaths.length) {
    throw new Error("Release package contains duplicate or case-colliding entries.");
  }
  const files = new Set(inspection.entries.filter(({ type }) => type === "file").map(({ path }) => posix.normalize(path)));
  if (!REQUIRED_FILES.every((path) => files.has(path))) throw new Error("Release package shape is incomplete.");
  const scripts = inspection.packageJson.scripts ?? {};
  if (Object.keys(scripts).some((name) => LIFECYCLE_SCRIPTS.has(name))) throw new Error("Release package contains a lifecycle script.");
  if (!await deps.runOfflineSmoke(packagePath)) throw new Error("Staged package failed its offline smoke test.");
  return { ...candidate, stagingDirectory, packagePath };
}
