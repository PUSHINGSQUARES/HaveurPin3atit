#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { canonicalJson } from "../dist/release/canonical.js";
import { parseReleaseManifest } from "../dist/release/schema.js";

const execFileAsync = promisify(execFile);
const TOOL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIFECYCLE_SCRIPTS = new Set([
  "install", "postinstall", "postpack", "postprepare", "postpublish", "postversion",
  "preinstall", "prepack", "prepare", "preprepare", "prepublish", "prepublishOnly",
  "preversion", "publish", "version",
]);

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

function verifyCanonicalSignature(value, signatureBytes, key) {
  const text = signatureBytes.toString("utf8").trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(text)) return false;
  const signature = Buffer.from(text, "base64");
  return signature.byteLength === 64
    && signature.toString("base64") === text
    && verify(null, Buffer.from(canonicalJson(value), "utf8"), key, signature);
}

function parseArguments(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!value) throw new Error(`missing_value:${flag}`);
    if (flag === "--release") result.releaseDirectory = value;
    else if (flag === "--expected-commit") result.expectedCommit = value;
    else throw new Error(`unknown_argument:${flag}`);
  }
  return result;
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value)
    && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
}

async function zipEntry(archive, path) {
  const { stdout } = await execFileAsync("unzip", ["-p", archive, path], { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 });
  return Buffer.from(stdout);
}

function allowedArchiveEntry(name) {
  if (["CHANGELOG.md", "LICENSE", "README.md", "SECURITY.md", "checksums.txt", "package.json"].includes(name)) return true;
  if (["dist/", "receipts/", "scripts/", "src/", "test/"].includes(name)) return true;
  if (["dist/", "receipts/", "src/", "test/"].some((prefix) => name.startsWith(prefix))) return true;
  return name === "scripts/upgrade-helper.mjs";
}

async function verifyArchiveStructure(archive) {
  await execFileAsync("unzip", ["-t", archive], { maxBuffer: 4 * 1024 * 1024 });
  const [{ stdout: listingText }, { stdout: modesText }] = await Promise.all([
    execFileAsync("unzip", ["-Z1", archive], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }),
    execFileAsync("zipinfo", ["-l", archive], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 }),
  ]);
  const entries = listingText.trim().split("\n").filter(Boolean);
  if (entries.length === 0 || new Set(entries).size !== entries.length) throw new Error("archive_entries_invalid");
  for (const entry of entries) {
    const segments = entry.split("/");
    if (entry.startsWith("/") || entry.includes("\\") || segments.includes("..") || !allowedArchiveEntry(entry)) {
      throw new Error("archive_entry_not_allowed");
    }
  }
  for (const line of modesText.split("\n")) {
    const match = /^\s*([dl-][rwx-]{9})\s/u.exec(line);
    if (!match) continue;
    if (match[1] !== "drwxr-xr-x" && match[1] !== "-rw-r--r--") throw new Error("archive_mode_invalid");
  }
  for (const required of ["CHANGELOG.md", "LICENSE", "README.md", "SECURITY.md", "checksums.txt", "package.json", "dist/", "receipts/", "scripts/", "src/", "test/", "scripts/upgrade-helper.mjs"]) {
    if (!entries.includes(required)) throw new Error("archive_required_entry_missing");
  }
  const internalChecksums = (await zipEntry(archive, "checksums.txt")).toString("utf8").trim().split("\n");
  const parsed = new Map();
  for (const line of internalChecksums) {
    const match = /^([0-9a-f]{64})  (.+)$/u.exec(line);
    if (!match || parsed.has(match[2])) throw new Error("archive_checksums_invalid");
    parsed.set(match[2], match[1]);
  }
  const files = entries.filter((entry) => !entry.endsWith("/") && entry !== "checksums.txt");
  if (parsed.size !== files.length || files.some((entry) => !parsed.has(entry))) {
    throw new Error("archive_checksums_incomplete");
  }
  for (const [name, digest] of parsed) {
    if (sha256(await zipEntry(archive, name)) !== digest) throw new Error("archive_internal_digest_mismatch");
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options.releaseDirectory || !options.expectedCommit) throw new Error("required_argument_missing");
  const publicKeyPath = process.env.RC_SIGNING_PUBLIC_KEY_FILE;
  if (!publicKeyPath) throw new Error("verification_key_missing");
  const releaseDirectory = resolve(options.releaseDirectory);
  const { RELEASE_PUBLIC_KEY_PEM } = await import(
    `${pathToFileURL(join(TOOL_ROOT, "dist", "release", "public-key.js")).href}?release-key`
  );
  const publicKey = createPublicKey(await readRegularFile(resolve(publicKeyPath), 16 * 1024));
  const expectedKey = createPublicKey(RELEASE_PUBLIC_KEY_PEM).export({ type: "spki", format: "der" });
  const suppliedKey = publicKey.export({ type: "spki", format: "der" });
  if (expectedKey.length !== suppliedKey.length || !timingSafeEqual(expectedKey, suppliedKey)) {
    throw new Error("verification_key_does_not_match_trust_anchor");
  }
  const [manifestBytes, manifestSignature, channelBytes, channelSignature, matrixBytes, checksumsBytes] = await Promise.all([
    readRegularFile(join(releaseDirectory, "release-manifest.json"), 64 * 1024),
    readRegularFile(join(releaseDirectory, "release-manifest.sig"), 1024),
    readRegularFile(join(releaseDirectory, "channels", "rc.json"), 256 * 1024),
    readRegularFile(join(releaseDirectory, "channels", "rc.sig"), 1024),
    readRegularFile(join(releaseDirectory, "provider-matrix.json"), 1024 * 1024),
    readRegularFile(join(releaseDirectory, "checksums.txt"), 64 * 1024),
  ]);
  const manifest = parseReleaseManifest(JSON.parse(manifestBytes.toString("utf8")));
  if (!manifest || manifest.commit !== options.expectedCommit || manifest.version !== "1.0.0-rc.1"
    || manifest.gitTag !== "v1.0.0-rc.1" || manifest.piCompatibility !== "0.80.10") {
    throw new Error("manifest_identity_invalid");
  }
  if (!verifyCanonicalSignature(manifest, manifestSignature, publicKey)) throw new Error("manifest_signature_invalid");
  const channel = JSON.parse(channelBytes.toString("utf8"));
  if (!exactKeys(channel, ["channel", "coreReleaseVerification", "liveProviderCertification", "manifest", "tag", "version"])
    || channel.channel !== "rc" || channel.version !== manifest.version || channel.tag !== manifest.gitTag
    || channel.tag === "main" || channel.manifest !== "release-manifest.json"
    || channel.coreReleaseVerification?.status !== "PASS"
    || channel.liveProviderCertification?.status !== "NOT CERTIFIED") {
    throw new Error("channel_invalid");
  }
  if (!verifyCanonicalSignature(channel, channelSignature, publicKey)) throw new Error("channel_signature_invalid");
  const matrix = JSON.parse(matrixBytes.toString("utf8"));
  if (!Array.isArray(matrix) || matrix.length === 0
    || JSON.stringify(matrix) !== JSON.stringify(channel.liveProviderCertification.routes)
    || matrix.some((route) => !exactKeys(route, ["receiptIds", "routeId", "status"])
      || route.status !== "HOLD" || !Array.isArray(route.receiptIds) || route.receiptIds.length !== 0)) {
    throw new Error("provider_certification_invalid");
  }
  if (sha256(matrixBytes) !== manifest.providerMatrixDigest) throw new Error("provider_matrix_digest_mismatch");

  const archiveName = `HaveurPin3atit-${manifest.gitTag}.zip`;
  const archive = join(releaseDirectory, archiveName);
  const archiveBytes = await readRegularFile(archive, 128 * 1024 * 1024);
  if (archiveBytes.byteLength !== manifest.asset.byteSize || sha256(archiveBytes) !== manifest.asset.sha256) {
    throw new Error("asset_digest_mismatch");
  }
  await verifyArchiveStructure(archive);
  const [packageBytes, releaseNotes] = await Promise.all([
    zipEntry(archive, "package.json"),
    zipEntry(archive, "CHANGELOG.md"),
  ]);
  if (sha256(packageBytes) !== manifest.packageManifestDigest || sha256(releaseNotes) !== manifest.releaseNotesDigest) {
    throw new Error("source_digest_mismatch");
  }
  const packageJson = JSON.parse(packageBytes.toString("utf8"));
  if (packageJson.name !== "haveurpin3atit" || packageJson.version !== manifest.version
    || packageJson.main !== "dist/extension/index.js"
    || JSON.stringify(packageJson.pi?.extensions) !== JSON.stringify(["./dist/extension/index.js"])
    || packageJson.peerDependencies?.["@earendil-works/pi-coding-agent"] !== "0.80.10") {
    throw new Error("package_identity_mismatch");
  }
  if (Object.keys(packageJson.scripts ?? {}).some((name) => LIFECYCLE_SCRIPTS.has(name))) {
    throw new Error("lifecycle_script");
  }
  const files = {
    [archiveName]: archiveBytes,
    "channels/rc.json": channelBytes,
    "channels/rc.sig": channelSignature,
    "provider-matrix.json": matrixBytes,
    "release-manifest.json": manifestBytes,
    "release-manifest.sig": manifestSignature,
  };
  const expectedChecksums = Object.entries(files).map(([name, bytes]) => `${sha256(bytes)}  ${name}`).join("\n") + "\n";
  if (checksumsBytes.toString("utf8") !== expectedChecksums) throw new Error("checksums_invalid");
  process.stdout.write("RELEASE VERIFIED\nLIVE PROVIDERS NOT CERTIFIED\n");
}

try {
  await main();
} catch {
  process.stderr.write("RELEASE VERIFICATION FAILED\n");
  process.exitCode = 1;
}
