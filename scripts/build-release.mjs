#!/usr/bin/env node

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { validatePublicTree } from "./validate-public.mjs";

const execFileAsync = promisify(execFile);
const ROOT_FILES = ["CHANGELOG.md", "LICENSE", "README.md", "SECURITY.md", "package.json"];
const ROOT_DIRECTORIES = ["dist", "receipts", "src", "test"];
const ROOT_NESTED_FILES = ["scripts/upgrade-helper.mjs"];
const LIFECYCLE_SCRIPTS = new Set([
  "install", "postinstall", "postpack", "postprepare", "postpublish", "postversion",
  "preinstall", "prepack", "prepare", "preprepare", "prepublish", "prepublishOnly",
  "preversion", "publish", "version",
]);
const CRC_TABLE = Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1);
  return crc >>> 0;
});

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function normalizedEpoch(value) {
  const epoch = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(epoch) || epoch < 315_532_800) throw new Error("invalid_source_date_epoch");
  return epoch;
}

function dosTimestamp(epoch) {
  const date = new Date(epoch * 1_000);
  const year = date.getUTCFullYear();
  if (year < 1980 || year > 2107) throw new Error("source_date_epoch_out_of_zip_range");
  return {
    date: ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate(),
    time: (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | Math.floor(date.getUTCSeconds() / 2),
  };
}

function localHeader(name, bytes, crc, timestamp) {
  const nameBytes = Buffer.from(name, "utf8");
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800, 6);
  header.writeUInt16LE(0, 8);
  header.writeUInt16LE(timestamp.time, 10);
  header.writeUInt16LE(timestamp.date, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(bytes.length, 18);
  header.writeUInt32LE(bytes.length, 22);
  header.writeUInt16LE(nameBytes.length, 26);
  return Buffer.concat([header, nameBytes, bytes]);
}

function centralHeader(name, bytes, crc, timestamp, offset, directory) {
  const nameBytes = Buffer.from(name, "utf8");
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(0x0314, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(0x0800, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(timestamp.time, 12);
  header.writeUInt16LE(timestamp.date, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(bytes.length, 20);
  header.writeUInt32LE(bytes.length, 24);
  header.writeUInt16LE(nameBytes.length, 28);
  header.writeUInt32LE(((directory ? 0o40755 : 0o100644) << 16) >>> 0, 38);
  header.writeUInt32LE(offset, 42);
  return Buffer.concat([header, nameBytes]);
}

function makeZip(entries, epoch) {
  const timestamp = dosTimestamp(epoch);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const bytes = entry.bytes ?? Buffer.alloc(0);
    const crc = crc32(bytes);
    const local = localHeader(entry.name, bytes, crc, timestamp);
    localParts.push(local);
    centralParts.push(centralHeader(entry.name, bytes, crc, timestamp, offset, entry.name.endsWith("/")));
    offset += local.length;
  }
  const central = Buffer.concat(centralParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, central, end]);
}

async function collectEntries(root, relative = "") {
  const entries = [];
  const children = await readdir(resolve(root, relative), { withFileTypes: true });
  for (const child of children.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
    const path = relative ? `${relative}/${child.name}` : child.name;
    const stat = await lstat(resolve(root, path));
    if (stat.isSymbolicLink()) throw new Error(`symlink:${path}`);
    if (stat.isDirectory()) {
      entries.push({ name: `${path}/` });
      entries.push(...await collectEntries(root, path));
    } else if (stat.isFile()) {
      entries.push({ name: path, bytes: await readFile(resolve(root, path)) });
    }
  }
  return entries;
}

async function copyDirectory(source, destination) {
  const stat = await lstat(source);
  if (!stat.isDirectory()) throw new Error(`missing_public_directory:${basename(source)}`);
  await cp(source, destination, { recursive: true, dereference: false, errorOnExist: true });
}

function assertNoLifecycleScripts(packageJson) {
  for (const key of Object.keys(packageJson.scripts ?? {})) {
    if (LIFECYCLE_SCRIPTS.has(key)) throw new Error(`lifecycle_script:${key}`);
  }
}

async function defaultQualityGates(sourceRoot) {
  await execFileAsync("npm", ["test"], { cwd: sourceRoot, maxBuffer: 10 * 1024 * 1024 });
  await execFileAsync("npm", ["run", "build"], { cwd: sourceRoot, maxBuffer: 10 * 1024 * 1024 });
}

async function defaultVerifySignedManifest(sourceRoot, manifest, signature) {
  const verifierUrl = pathToFileURL(join(sourceRoot, "dist", "release", "verify.js")).href;
  const { verifyReleaseManifest } = await import(verifierUrl);
  return verifyReleaseManifest(manifest, signature.trim()).ok;
}

async function assertFreshOutputDirectory(outputDirectory) {
  try {
    await lstat(outputDirectory);
    throw new Error("output_directory_must_be_fresh");
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  const parent = await lstat(dirname(outputDirectory));
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("output_parent_must_be_real_directory");
}

async function publishAtomically(outputDirectory, artifacts) {
  const parent = dirname(outputDirectory);
  const temporaryDirectory = await mkdtemp(join(parent, `.${basename(outputDirectory)}.tmp-`));
  try {
    for (const [name, bytes] of artifacts) {
      await writeFile(join(temporaryDirectory, name), bytes, { flag: "wx", mode: 0o644 });
    }
    await assertFreshOutputDirectory(outputDirectory);
    await rename(temporaryDirectory, outputDirectory);
  } catch (error) {
    await rm(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}

export async function buildRelease(options) {
  const sourceRoot = resolve(options.sourceRoot ?? ".");
  if (!options.outputDirectory) throw new Error("output_directory_required");
  if (!options.manifestPath || (!options.draft && !options.signaturePath)) throw new Error("signed_manifest_required");
  if (options.draft && options.signaturePath) throw new Error("draft_rejects_signature");
  const outputDirectory = resolve(options.outputDirectory);
  await assertFreshOutputDirectory(outputDirectory);
  const epoch = normalizedEpoch(options.sourceDateEpoch ?? process.env.SOURCE_DATE_EPOCH);
  await (options.runQualityGates ?? defaultQualityGates)(sourceRoot);

  const manifestBytes = await readFile(resolve(options.manifestPath));
  const signatureBytes = options.signaturePath ? await readFile(resolve(options.signaturePath)) : Buffer.alloc(0);
  const manifest = JSON.parse(manifestBytes.toString("utf8"));
  if (manifest.version !== "1.0.0-rc.1" || manifest.gitTag !== `v${manifest.version}`) throw new Error("release_identity_mismatch");
  if (!options.draft) {
    if (signatureBytes.length === 0) throw new Error("signed_manifest_required");
    const signature = signatureBytes.toString("utf8");
    const signatureValid = await (options.verifySignedManifest ?? defaultVerifySignedManifest)(sourceRoot, manifest, signature);
    if (!signatureValid) throw new Error("invalid_release_signature");
  }

  const packageBytes = await readFile(join(sourceRoot, "package.json"));
  const packageJson = JSON.parse(packageBytes.toString("utf8"));
  assertNoLifecycleScripts(packageJson);
  if (manifest.packageManifestDigest !== sha256(packageBytes)) throw new Error("package_manifest_digest_mismatch");

  const stagingRoot = await mkdtemp(join(tmpdir(), "haveur-release-stage-"));
  try {
    for (const file of ROOT_FILES) await cp(join(sourceRoot, file), join(stagingRoot, file), { errorOnExist: true });
    for (const directory of ROOT_DIRECTORIES) await copyDirectory(join(sourceRoot, directory), join(stagingRoot, directory));
    for (const file of ROOT_NESTED_FILES) {
      await mkdir(dirname(join(stagingRoot, file)), { recursive: true });
      await cp(join(sourceRoot, file), join(stagingRoot, file), { errorOnExist: true });
    }
    const beforeChecksums = await collectEntries(stagingRoot);
    const checksums = beforeChecksums
      .filter((entry) => entry.bytes)
      .map((entry) => `${sha256(entry.bytes)}  ${entry.name}`)
      .join("\n");
    await writeFile(join(stagingRoot, "checksums.txt"), `${checksums}\n`, { flag: "wx" });
    await validatePublicTree(stagingRoot, { allowedEmails: options.allowedEmails ?? [] });

    const entries = await collectEntries(stagingRoot);
    const archiveBytes = makeZip(entries, epoch);
    const archiveName = `${options.draft ? "UNSIGNED-DRAFT-" : ""}HaveurPin3atit-${manifest.gitTag}.zip`;
    const archivePath = join(outputDirectory, archiveName);
    const archiveSha256 = sha256(archiveBytes);
    const manifestAssetMatches = manifest.asset?.byteSize === archiveBytes.byteLength
      && manifest.asset?.sha256 === archiveSha256;
    if (!options.draft && !manifestAssetMatches) throw new Error("release_asset_digest_mismatch");
    const checksumsName = options.draft ? "DRAFT-checksums.txt" : "checksums.txt";
    const artifacts = [
      [archiveName, archiveBytes],
      [`${archiveName}.sha256`, Buffer.from(`${archiveSha256}  ${archiveName}\n`)],
    ];
    if (options.draft) {
      artifacts.push(
        [checksumsName, Buffer.from(`${archiveSha256}  ${archiveName}\n`)],
        ["DRAFT-NOT-FOR-RELEASE.txt", Buffer.from(
          `NOT FOR RELEASE\nUnsigned asset draft for ${manifest.gitTag}.\nByte size: ${archiveBytes.byteLength}\nSHA-256: ${archiveSha256}\n`,
        )],
      );
    } else {
      const externalChecksums = [
        `${archiveSha256}  ${archiveName}`,
        `${sha256(manifestBytes)}  release-manifest.json`,
        `${sha256(signatureBytes)}  release-manifest.sig`,
      ].join("\n");
      artifacts.push(
        ["release-manifest.json", manifestBytes],
        ["release-manifest.sig", signatureBytes],
        [checksumsName, Buffer.from(`${externalChecksums}\n`)],
      );
    }
    await publishAtomically(outputDirectory, artifacts);

    return {
      archivePath,
      byteSize: archiveBytes.byteLength,
      checksumsPath: join(outputDirectory, checksumsName),
      entries: entries.map((entry) => entry.name),
      manifestAssetMatches,
      manifestBytes,
      sha256: archiveSha256,
      signatureBytes,
    };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

function parseCli(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--draft") {
      result.draft = true;
      continue;
    }
    const value = argv[index + 1];
    if (argument === "--source") result.sourceRoot = value;
    else if (argument === "--out") result.outputDirectory = value;
    else if (argument === "--manifest") result.manifestPath = value;
    else if (argument === "--signature") result.signaturePath = value;
    else throw new Error(`unknown_argument:${argument}`);
    if (value === undefined) throw new Error(`missing_value:${argument}`);
    index += 1;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await buildRelease(parseCli(process.argv.slice(2)));
    process.stdout.write(`RELEASE BUILD OK\n${result.archivePath}\nSHA-256 ${result.sha256}\n`);
  } catch (error) {
    process.stderr.write(`RELEASE BUILD FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
