export type ReleaseChannel = "rc" | "stable";

export type ReleaseManifest = {
  readonly version: string;
  readonly channel: ReleaseChannel;
  readonly gitTag: string;
  readonly commit: string;
  readonly piCompatibility: string;
  readonly asset: {
    readonly url: string;
    readonly byteSize: number;
    readonly sha256: string;
  };
  readonly packageManifestDigest: string;
  readonly providerMatrixDigest: string;
  readonly releaseNotesDigest: string;
  readonly minimumUpdaterVersion: string;
  readonly publishedAt: string;
};

const TOP_LEVEL_KEYS = [
  "asset",
  "channel",
  "commit",
  "gitTag",
  "minimumUpdaterVersion",
  "packageManifestDigest",
  "piCompatibility",
  "providerMatrixDigest",
  "publishedAt",
  "releaseNotesDigest",
  "version",
] as const;
const ASSET_KEYS = ["byteSize", "sha256", "url"] as const;
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/u;
const PI_VERSION_SOURCE = "(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)";
const PI_VERSION = new RegExp(`^${PI_VERSION_SOURCE}$`, "u");
const PI_BOUNDED_RANGE = new RegExp(`^>=(${PI_VERSION_SOURCE}) <(${PI_VERSION_SOURCE})$`, "u");
const PI_CARET_RANGE = new RegExp(`^\\^(${PI_VERSION_SOURCE})$`, "u");
const DIGEST = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(record).sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function isVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION.test(value);
}

type ParsedPiVersion = readonly [major: number, minor: number, patch: number];

function parsePiVersion(value: string): ParsedPiVersion | null {
  if (!PI_VERSION.test(value)) return null;
  const parts = value.split(".").map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  return parts as unknown as ParsedPiVersion;
}

function comparePiVersions(left: ParsedPiVersion, right: ParsedPiVersion): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

function caretUpperBound(version: ParsedPiVersion): ParsedPiVersion {
  if (version[0] > 0) return [version[0] + 1, 0, 0];
  if (version[1] > 0) return [0, version[1] + 1, 0];
  return [0, 0, version[2] + 1];
}

export function isPiCompatibilityRange(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (parsePiVersion(value)) return true;
  const caret = PI_CARET_RANGE.exec(value);
  if (caret) return parsePiVersion(caret[1]) !== null;
  const bounded = PI_BOUNDED_RANGE.exec(value);
  if (!bounded) return false;
  const lower = parsePiVersion(bounded[1]);
  const upper = parsePiVersion(bounded[2]);
  return lower !== null && upper !== null && comparePiVersions(lower, upper) < 0;
}

export function satisfiesPiCompatibility(version: string, range: string): boolean {
  const candidate = parsePiVersion(version);
  if (!candidate || !isPiCompatibilityRange(range)) return false;
  const exact = parsePiVersion(range);
  if (exact) return comparePiVersions(candidate, exact) === 0;
  const caret = PI_CARET_RANGE.exec(range);
  if (caret) {
    const lower = parsePiVersion(caret[1]);
    return lower !== null
      && comparePiVersions(candidate, lower) >= 0
      && comparePiVersions(candidate, caretUpperBound(lower)) < 0;
  }
  const bounded = PI_BOUNDED_RANGE.exec(range);
  if (!bounded) return false;
  const lower = parsePiVersion(bounded[1]);
  const upper = parsePiVersion(bounded[2]);
  return lower !== null
    && upper !== null
    && comparePiVersions(candidate, lower) >= 0
    && comparePiVersions(candidate, upper) < 0;
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

export function parseReleaseManifest(value: unknown): ReleaseManifest | null {
  if (!isRecord(value) || !hasExactKeys(value, TOP_LEVEL_KEYS)) return null;
  if (!isVersion(value.version)) return null;
  if (value.channel !== "rc" && value.channel !== "stable") return null;
  if (typeof value.gitTag !== "string" || !VERSION.test(value.gitTag.slice(1)) || !value.gitTag.startsWith("v")) return null;
  if (typeof value.commit !== "string" || !COMMIT.test(value.commit)) return null;
  if (!isPiCompatibilityRange(value.piCompatibility)) return null;
  if (!isRecord(value.asset) || !hasExactKeys(value.asset, ASSET_KEYS)) return null;
  if (!isHttpsUrl(value.asset.url)) return null;
  if (!Number.isSafeInteger(value.asset.byteSize) || (value.asset.byteSize as number) < 0) return null;
  if (!isDigest(value.asset.sha256)) return null;
  if (!isDigest(value.packageManifestDigest)) return null;
  if (!isDigest(value.providerMatrixDigest)) return null;
  if (!isDigest(value.releaseNotesDigest)) return null;
  if (!isVersion(value.minimumUpdaterVersion)) return null;
  if (!isCanonicalTimestamp(value.publishedAt)) return null;
  return value as ReleaseManifest;
}
