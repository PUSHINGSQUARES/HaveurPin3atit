#!/usr/bin/env node

import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { canonicalJson } from "../dist/release/canonical.js";
import { buildRelease } from "./build-release.mjs";

const VERSION = "1.0.0-rc.1";
const TAG = `v${VERSION}`;
const ARCHIVE = `HaveurPin3atit-${TAG}.zip`;
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIGEST = /^[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readRegularFile(path, maximumBytes) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > maximumBytes) throw new Error("invalid_file");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function signingKey(sourceRoot) {
  const configured = process.env.RC_SIGNING_KEY_FILE;
  if (!configured) throw new Error("signing_key_missing");
  const [source, keyPath] = await Promise.all([realpath(sourceRoot), realpath(configured)]);
  const keyRelative = relative(source, keyPath);
  if (keyRelative === "" || (!keyRelative.startsWith("..") && !keyRelative.startsWith("/"))) {
    throw new Error("signing_key_inside_repository");
  }
  const privateKey = createPrivateKey(await readRegularFile(keyPath, 16 * 1024));
  const { RELEASE_PUBLIC_KEY_PEM } = await import(
    `${pathToFileURL(join(sourceRoot, "dist", "release", "public-key.js")).href}?release-key`
  );
  const expected = createPublicKey(RELEASE_PUBLIC_KEY_PEM).export({ type: "spki", format: "der" });
  const actual = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new Error("signing_key_does_not_match_trust_anchor");
  }
  return privateKey;
}

async function keyIsPresent() {
  try {
    const configured = process.env.RC_SIGNING_KEY_FILE;
    if (!configured) return false;
    createPrivateKey(await readRegularFile(await realpath(configured), 16 * 1024));
    return true;
  } catch {
    return false;
  }
}

async function assertNoLiveReceipts(sourceRoot) {
  const directory = join(sourceRoot, "receipts", "parents");
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some((entry) => entry.name !== ".gitkeep" || !entry.isFile())) {
      throw new Error("live_receipts_require_strict_certification");
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

async function assertDeterministicAsset(sourceRoot, assetBytes, sourceDateEpoch, packageBytes) {
  const epoch = Number(sourceDateEpoch);
  if (!Number.isSafeInteger(epoch)) throw new Error("invalid_source_date_epoch");
  const temporary = await mkdtemp(join(tmpdir(), "haveur-signing-rebuild-"));
  try {
    const manifestPath = join(temporary, "placeholder-manifest.json");
    const placeholder = {
      asset: { byteSize: 0, sha256: "0".repeat(64), url: "https://example.invalid/rebuilt.zip" },
      channel: "rc",
      commit: "0".repeat(40),
      gitTag: TAG,
      minimumUpdaterVersion: VERSION,
      packageManifestDigest: sha256(packageBytes),
      piCompatibility: "0.80.10",
      providerMatrixDigest: "0".repeat(64),
      publishedAt: "2026-07-22T00:00:00.000Z",
      releaseNotesDigest: "0".repeat(64),
      version: VERSION,
    };
    await writeFile(manifestPath, `${JSON.stringify(placeholder)}\n`, { flag: "wx", mode: 0o600 });
    const rebuilt = await buildRelease({
      sourceRoot,
      outputDirectory: join(temporary, "draft"),
      manifestPath,
      sourceDateEpoch: epoch,
      runQualityGates: async () => undefined,
      draft: true,
    });
    const expected = await readRegularFile(rebuilt.archivePath, 128 * 1024 * 1024);
    if (expected.length !== assetBytes.length || !timingSafeEqual(expected, assetBytes)) {
      throw new Error("asset_not_deterministic_source_build");
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function holdMatrix(sourceRoot) {
  const routes = ["openai-codex", "xai"]
    .map((routeId) => ({ receiptIds: [], routeId, status: "HOLD" }));
  const bytes = Buffer.from(`${JSON.stringify(routes, null, 2)}\n`);
  const path = join(sourceRoot, "rc", "provider-matrix.json");
  try {
    await writeFile(path, bytes, { flag: "wx", mode: 0o644 });
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    const existing = await readRegularFile(path, 1024 * 1024);
    if (!existing.equals(bytes)) throw new Error("provider_matrix_conflict");
  }
  return { bytes, routes };
}

function signatureFor(value, key) {
  return `${sign(null, Buffer.from(canonicalJson(value), "utf8"), key).toString("base64")}\n`;
}

function parseArguments(argv) {
  if (argv.length === 1 && argv[0] === "--check-key") return { checkKey: true };
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value) throw new Error(`missing_value:${flag}`);
    if (flag === "--source") result.sourceRoot = value;
    else if (flag === "--asset") result.assetPath = value;
    else if (flag === "--out") result.outputDirectory = value;
    else if (flag === "--commit") result.commit = value;
    else if (flag === "--published-at") result.publishedAt = value;
    else if (flag === "--source-date-epoch") result.sourceDateEpoch = value;
    else throw new Error(`unknown_argument:${flag}`);
  }
  return result;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.checkKey) {
    process.stdout.write(await keyIsPresent() ? "SIGNING KEY PRESENT\n" : "SIGNING KEY MISSING\n");
    return;
  }
  if (!options.sourceRoot || !options.assetPath || !options.outputDirectory || !options.commit
    || !options.publishedAt || !options.sourceDateEpoch) {
    throw new Error("required_argument_missing");
  }
  if (!COMMIT.test(options.commit)) throw new Error("invalid_commit");
  if (new Date(options.publishedAt).toISOString() !== options.publishedAt) throw new Error("invalid_published_at");

  const sourceRoot = await realpath(resolve(options.sourceRoot));
  if (sourceRoot !== await realpath(TOOL_ROOT)) throw new Error("source_must_match_signing_tool_root");
  const outputDirectory = resolve(options.outputDirectory);
  const key = await signingKey(sourceRoot);
  await assertNoLiveReceipts(sourceRoot);
  const [assetBytes, packageBytes, releaseNotes, matrix] = await Promise.all([
    readRegularFile(resolve(options.assetPath), 128 * 1024 * 1024),
    readRegularFile(join(sourceRoot, "package.json"), 1024 * 1024),
    readRegularFile(join(sourceRoot, "CHANGELOG.md"), 1024 * 1024),
    holdMatrix(sourceRoot),
  ]);
  const packageJson = JSON.parse(packageBytes.toString("utf8"));
  if (packageJson.name !== "haveurpin3atit" || packageJson.version !== VERSION
    || packageJson.main !== "dist/extension/index.js"
    || JSON.stringify(packageJson.pi?.extensions) !== JSON.stringify(["./dist/extension/index.js"])) {
    throw new Error("package_identity_mismatch");
  }
  const piCompatibility = packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"];
  if (piCompatibility !== "0.80.10") throw new Error("pi_compatibility_mismatch");
  await assertDeterministicAsset(sourceRoot, assetBytes, options.sourceDateEpoch, packageBytes);
  const assetSha256 = sha256(assetBytes);
  if (!DIGEST.test(assetSha256)) throw new Error("asset_digest_invalid");
  const manifest = {
    asset: {
      byteSize: assetBytes.byteLength,
      sha256: assetSha256,
      url: `https://github.com/PUSHINGSQUARES/HaveurPin3atit/releases/download/${TAG}/${ARCHIVE}`,
    },
    channel: "rc",
    commit: options.commit,
    gitTag: TAG,
    minimumUpdaterVersion: VERSION,
    packageManifestDigest: sha256(packageBytes),
    piCompatibility,
    providerMatrixDigest: sha256(matrix.bytes),
    publishedAt: options.publishedAt,
    releaseNotesDigest: sha256(releaseNotes),
    version: VERSION,
  };
  const channel = {
    channel: "rc",
    coreReleaseVerification: { status: "PASS" },
    liveProviderCertification: { routes: matrix.routes, status: "NOT CERTIFIED" },
    manifest: "release-manifest.json",
    tag: TAG,
    version: VERSION,
  };
  const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`);
  const manifestSignature = Buffer.from(signatureFor(manifest, key));
  const channelBytes = Buffer.from(`${canonicalJson(channel)}\n`);
  const channelSignature = Buffer.from(signatureFor(channel, key));

  await mkdir(dirname(outputDirectory), { recursive: true });
  await mkdir(outputDirectory);
  try {
    await mkdir(join(outputDirectory, "channels"));
    await Promise.all([
      writeFile(join(outputDirectory, ARCHIVE), assetBytes, { flag: "wx", mode: 0o644 }),
      writeFile(join(outputDirectory, "release-manifest.json"), manifestBytes, { flag: "wx", mode: 0o644 }),
      writeFile(join(outputDirectory, "release-manifest.sig"), manifestSignature, { flag: "wx", mode: 0o644 }),
      writeFile(join(outputDirectory, "provider-matrix.json"), matrix.bytes, { flag: "wx", mode: 0o644 }),
      writeFile(join(outputDirectory, "channels", "rc.json"), channelBytes, { flag: "wx", mode: 0o644 }),
      writeFile(join(outputDirectory, "channels", "rc.sig"), channelSignature, { flag: "wx", mode: 0o644 }),
    ]);
    const checksums = [
      [ARCHIVE, assetBytes],
      ["channels/rc.json", channelBytes],
      ["channels/rc.sig", channelSignature],
      ["provider-matrix.json", matrix.bytes],
      ["release-manifest.json", manifestBytes],
      ["release-manifest.sig", manifestSignature],
    ].map(([name, bytes]) => `${sha256(bytes)}  ${name}`).join("\n");
    await writeFile(join(outputDirectory, "checksums.txt"), `${checksums}\n`, { flag: "wx", mode: 0o644 });
  } catch (error) {
    await rm(outputDirectory, { recursive: true, force: true });
    throw error;
  }
  process.stdout.write("RELEASE SIGNED\n");
}

try {
  await main();
} catch {
  process.stderr.write("RELEASE SIGNING FAILED\n");
  process.exitCode = 1;
}
