#!/usr/bin/env node

import { lstat, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);
const ALLOWED_ROOT_DOTFILES = new Set([".gitignore"]);
const DEFAULT_ALLOWED_EMAILS = [["test", "@", "example.invalid"].join("")];
const PINNED_PUBLIC_FIXTURES = new Map([
  ["test/fixtures/release-key-private.pem", "02e232df9ad818cc3b31191b5744591b77840d4a9713dceb317b74b35ffe4099"],
]);
// Binary files fail closed unless a release adds an exact path and SHA-256 digest here.
const SAFE_BINARY_FILES = new Map();
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/u;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/giu;
const ENVIRONMENT_ASSIGNMENT = /^(?:export\s+)?[A-Z_][A-Z0-9_]{2,}\s*=\s*\S+/mu;
const LESS_THAN = String.fromCharCode(60);
const HIDDEN_HTML = new RegExp(
  `${LESS_THAN}!--|${LESS_THAN}[^>]+(?:\\shidden(?:\\s|=|>)|style\\s*=\\s*["'][^"']*(?:display\\s*:\\s*none|visibility\\s*:\\s*hidden))`,
  "iu",
);
const LARGE_BASE64 = /(?:^|[^A-Za-z0-9+/])([A-Za-z0-9+/]{256,}={0,2})(?=$|[^A-Za-z0-9+/=])/mu;
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u,
  /\bya29\.[A-Za-z0-9_-]{10,}\b/u,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret)\s*[:=]\s*["']?[A-Za-z0-9_./+-]{8,}/iu,
];
const PRIVATE_FRAGMENTS = [
  ["/", "Users", "/"].join(""),
  ["/", "Volumes", "/"].join(""),
];

function finding(code, relativePath) {
  return new Error(`${code}:${relativePath}`);
}

function scanText(text, relativePath, allowedEmails) {
  if (PRIVATE_FRAGMENTS.some((fragment) => text.includes(fragment))) throw finding("private_path", relativePath);
  if (SECRET_PATTERNS.some((pattern) => pattern.test(text))) throw finding("secret_pattern", relativePath);
  if (!relativePath.endsWith(".sig") && ENVIRONMENT_ASSIGNMENT.test(text)) {
    throw finding("environment_assignment", relativePath);
  }
  if (ZERO_WIDTH.test(text)) throw finding("zero_width", relativePath);
  if (HIDDEN_HTML.test(text)) throw finding("hidden_html", relativePath);
  if (LARGE_BASE64.test(text)) throw finding("large_base64", relativePath);

  for (const match of text.matchAll(EMAIL)) {
    if (!allowedEmails.has(match[0].toLocaleLowerCase("en-US"))) throw finding("email_address", relativePath);
  }
}

async function walk(root, relative = "") {
  const directory = resolve(root, relative);
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (SKIPPED_DIRECTORIES.has(entry.name)) {
      if (relative === "") continue;
      throw finding("forbidden_nested_directory", child);
    }
    if ((entry.name.startsWith(".") || entry.name.startsWith("._"))
      && !(relative === "" && ALLOWED_ROOT_DOTFILES.has(entry.name))) {
      throw finding("hidden_metadata", child);
    }
    const stat = await lstat(resolve(root, child));
    if (stat.isSymbolicLink()) throw finding("symlink", child);
    if (stat.isDirectory()) files.push(...await walk(root, child));
    else if (stat.isFile()) files.push(child);
  }
  return files;
}

export async function validatePublicTree(root, options = {}) {
  const absoluteRoot = resolve(root);
  const allowedEmails = new Set(
    [...DEFAULT_ALLOWED_EMAILS, ...(options.allowedEmails ?? [])]
      .map((value) => value.toLocaleLowerCase("en-US")),
  );
  const files = await walk(absoluteRoot);
  let filesScanned = 0;
  for (const relativePath of files) {
    scanText(relativePath, relativePath, allowedEmails);
    const bytes = await readFile(resolve(absoluteRoot, relativePath));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const pinnedDigest = PINNED_PUBLIC_FIXTURES.get(relativePath);
    if (pinnedDigest && digest === pinnedDigest) {
      filesScanned += 1;
      continue;
    }
    if (bytes.includes(0)) {
      if (SAFE_BINARY_FILES.get(relativePath) !== digest) throw finding("binary_file", relativePath);
      filesScanned += 1;
      continue;
    }
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw finding("invalid_utf8", relativePath);
    }
    scanText(text, relativePath, allowedEmails);
    filesScanned += 1;
  }
  return { filesScanned };
}

function parseCli(argv) {
  const allowedEmails = [];
  let root = ".";
  for (const argument of argv) {
    if (argument.startsWith("--allow-email=")) allowedEmails.push(argument.slice("--allow-email=".length));
    else if (argument.startsWith("--")) throw new Error(`unknown_argument:${argument}`);
    else root = argument;
  }
  return { root, allowedEmails };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCli(process.argv.slice(2));
    const result = await validatePublicTree(options.root, options);
    process.stdout.write(`PUBLIC VALIDATION OK (${result.filesScanned} files)\n`);
  } catch (error) {
    process.stderr.write(`PUBLIC VALIDATION FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
