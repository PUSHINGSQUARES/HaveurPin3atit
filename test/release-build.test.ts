import { execFile } from "node:child_process";
import { createHash, sign } from "node:crypto";
import { cp, lstat, mkdtemp, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const builder = await import(new URL("../scripts/build-release.mjs", import.meta.url).href);
const validator = await import(new URL("../scripts/validate-public.mjs", import.meta.url).href);
const execFileAsync = promisify(execFile);

const SIGNATURE = `${"A".repeat(86)}==\n`;

async function fixtureSource(): Promise<{ root: string; manifestPath: string; signaturePath: string }> {
  const root = await mkdtemp(join(tmpdir(), "haveur-release-source-"));
  await Promise.all([
    mkdir(join(root, "src"), { recursive: true }),
    mkdir(join(root, "dist"), { recursive: true }),
    mkdir(join(root, "test"), { recursive: true }),
    mkdir(join(root, "receipts"), { recursive: true }),
    mkdir(join(root, "scripts"), { recursive: true }),
  ]);
  const packageJson = {
    name: "haveurpin3atit",
    version: "1.0.0-rc.1",
    license: "MIT",
    type: "module",
    main: "dist/extension/index.js",
    scripts: { build: "tsc -p tsconfig.build.json", test: "vitest run" },
  };
  const packageText = `${JSON.stringify(packageJson, null, 2)}\n`;
  const manifest = {
    asset: {
      byteSize: 1,
      sha256: "1".repeat(64),
      url: "https://example.invalid/HaveurPin3atit-v1.0.0-rc.1.zip",
    },
    channel: "rc",
    commit: "2".repeat(40),
    gitTag: "v1.0.0-rc.1",
    minimumUpdaterVersion: "1.0.0-rc.1",
    packageManifestDigest: createHash("sha256").update(packageText).digest("hex"),
    piCompatibility: "0.80.10",
    providerMatrixDigest: "4".repeat(64),
    publishedAt: "2026-07-22T00:00:00.000Z",
    releaseNotesDigest: "5".repeat(64),
    version: "1.0.0-rc.1",
  };
  await Promise.all([
    writeFile(join(root, "LICENSE"), "MIT fixture\n"),
    writeFile(join(root, "README.md"), "# Fixture\n"),
    writeFile(join(root, "CHANGELOG.md"), "# Changes\n"),
    writeFile(join(root, "SECURITY.md"), "# Security\n"),
    writeFile(join(root, "package.json"), packageText),
    writeFile(join(root, "src", "index.ts"), "export const source = true;\n"),
    writeFile(join(root, "dist", "index.js"), "export const built = true;\n"),
    writeFile(join(root, "test", "fixture.test.ts"), "export {};\n"),
    writeFile(join(root, "receipts", "README.md"), "# Receipts\n"),
    writeFile(join(root, "scripts", "upgrade-helper.mjs"), "export const helper = true;\n"),
    writeFile(join(root, "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`),
    writeFile(join(root, "release-manifest.sig"), SIGNATURE),
    writeFile(join(root, "private-notes.txt"), "This file must never ship.\n"),
  ]);
  return {
    root,
    manifestPath: join(root, "release-manifest.json"),
    signaturePath: join(root, "release-manifest.sig"),
  };
}

async function buildFixtureRelease(
  source?: Awaited<ReturnType<typeof fixtureSource>>,
  overrides: Record<string, unknown> = {},
) {
  const resolvedSource = source ?? await fixtureSource();
  const outputParent = await mkdtemp(join(tmpdir(), "haveur-release-output-parent-"));
  const outputDirectory = join(outputParent, "release");
  const draft = overrides.draft ?? true;
  return builder.buildRelease({
    sourceRoot: resolvedSource.root,
    outputDirectory,
    manifestPath: resolvedSource.manifestPath,
    ...(draft ? {} : { signaturePath: resolvedSource.signaturePath }),
    sourceDateEpoch: 1_700_000_000,
    runQualityGates: async () => undefined,
    verifySignedManifest: async () => true,
    draft,
    ...overrides,
  });
}

describe("deterministic release builder", () => {
  it("contains the exact public RC files and excludes non-allowlisted files", async () => {
    const result = await buildFixtureRelease();

    expect(result.entries).toEqual([
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "SECURITY.md",
      "checksums.txt",
      "dist/",
      "dist/index.js",
      "package.json",
      "receipts/",
      "receipts/README.md",
      "scripts/",
      "scripts/upgrade-helper.mjs",
      "src/",
      "src/index.ts",
      "test/",
      "test/fixture.test.ts",
    ]);
    expect(result.entries).not.toContain("private-notes.txt");
  });

  it("produces byte-identical archives for the same source epoch", async () => {
    const source = await fixtureSource();
    const first = await buildFixtureRelease(source);
    const second = await buildFixtureRelease(source);

    expect(await readFile(first.archivePath)).toEqual(await readFile(second.archivePath));
    expect(first.sha256).toBe(second.sha256);
  });

  it("marks every draft output as non-releasable and rejects signature input", async () => {
    const source = await fixtureSource();
    const draft = await buildFixtureRelease(source);
    const names = await readdir(dirname(draft.archivePath));

    expect(draft.archivePath).toContain("UNSIGNED-DRAFT-");
    expect(names).toContain("DRAFT-NOT-FOR-RELEASE.txt");
    expect(names).toContain("DRAFT-checksums.txt");
    expect(names).not.toContain("release-manifest.json");
    expect(names).not.toContain("release-manifest.sig");
    expect(await readFile(join(dirname(draft.archivePath), "DRAFT-NOT-FOR-RELEASE.txt"), "utf8"))
      .toContain("NOT FOR RELEASE");

    const outputParent = await mkdtemp(join(tmpdir(), "haveur-release-output-parent-"));
    await expect(builder.buildRelease({
      sourceRoot: source.root,
      outputDirectory: join(outputParent, "release"),
      manifestPath: source.manifestPath,
      signaturePath: source.signaturePath,
      sourceDateEpoch: 1_700_000_000,
      runQualityGates: async () => undefined,
      draft: true,
    })).rejects.toThrow("draft_rejects_signature");
  });

  it("keeps the asset independent of signed evidence and matches the finalized manifest", async () => {
    const source = await fixtureSource();
    const draft = await buildFixtureRelease(source);
    const manifest = JSON.parse(await readFile(source.manifestPath, "utf8"));
    manifest.asset.byteSize = draft.byteSize;
    manifest.asset.sha256 = draft.sha256;
    await writeFile(source.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const finalized = await buildFixtureRelease(source, { draft: false });

    expect(await readFile(finalized.archivePath)).toEqual(await readFile(draft.archivePath));
    expect(finalized.sha256).toBe(manifest.asset.sha256);
    expect(finalized.byteSize).toBe(manifest.asset.byteSize);
    expect(finalized.manifestAssetMatches).toBe(true);
    expect(finalized.entries).not.toContain("release-manifest.json");
    expect(finalized.entries).not.toContain("release-manifest.sig");
  });

  it("copies signed release evidence byte for byte without a signing-key input", async () => {
    const source = await fixtureSource();
    const draft = await buildFixtureRelease(source);
    const manifest = JSON.parse(await readFile(source.manifestPath, "utf8"));
    manifest.asset.byteSize = draft.byteSize;
    manifest.asset.sha256 = draft.sha256;
    await writeFile(source.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const result = await buildFixtureRelease(source, { draft: false });

    expect(result.manifestBytes).toEqual(await readFile(source.manifestPath));
    expect(result.signatureBytes).toEqual(await readFile(source.signaturePath));
    expect(await readFile(join(dirname(result.archivePath), "release-manifest.json"))).toEqual(result.manifestBytes);
    expect(await readFile(join(dirname(result.archivePath), "release-manifest.sig"))).toEqual(result.signatureBytes);
    expect(Object.keys(result)).not.toContain("privateKey");
  });

  it("publishes only into a fresh real directory and leaves no sibling temporary directory", async () => {
    const source = await fixtureSource();
    const existing = await mkdtemp(join(tmpdir(), "haveur-release-existing-"));
    await expect(builder.buildRelease({
      sourceRoot: source.root,
      outputDirectory: existing,
      manifestPath: source.manifestPath,
      sourceDateEpoch: 1_700_000_000,
      runQualityGates: async () => undefined,
      draft: true,
    })).rejects.toThrow("output_directory_must_be_fresh");

    const parent = await mkdtemp(join(tmpdir(), "haveur-release-symlink-parent-"));
    const target = join(parent, "target");
    await mkdir(target);
    const linkedOutput = join(parent, "release");
    await symlink(target, linkedOutput);
    await expect(builder.buildRelease({
      sourceRoot: source.root,
      outputDirectory: linkedOutput,
      manifestPath: source.manifestPath,
      sourceDateEpoch: 1_700_000_000,
      runQualityGates: async () => undefined,
      draft: true,
    })).rejects.toThrow("output_directory_must_be_fresh");

    const built = await buildFixtureRelease(source);
    const outputDirectory = dirname(built.archivePath);
    expect((await lstat(outputDirectory)).isDirectory()).toBe(true);
    expect((await readdir(dirname(outputDirectory))).filter((name) => name.startsWith(".release.tmp-"))).toEqual([]);
  });

  it("opens, tests, lists, and extracts the public ZIP with verified bytes and modes", async () => {
    const source = await fixtureSource();
    const result = await buildFixtureRelease(source);
    const extracted = await mkdtemp(join(tmpdir(), "haveur-release-extracted-"));

    await expect(execFileAsync("unzip", ["-t", result.archivePath])).resolves.toMatchObject({ stderr: "" });
    const listing = await execFileAsync("unzip", ["-Z1", result.archivePath]);
    expect(listing.stdout.trim().split("\n")).toEqual(result.entries);
    await execFileAsync("unzip", ["-qq", result.archivePath, "-d", extracted]);

    for (const relativePath of ["LICENSE", "README.md", "scripts/upgrade-helper.mjs", "src/index.ts"]) {
      expect(await readFile(join(extracted, relativePath))).toEqual(await readFile(join(source.root, relativePath)));
      expect((await stat(join(extracted, relativePath))).mode & 0o777).toBe(0o644);
    }
    for (const relativePath of ["dist", "receipts", "scripts", "src", "test"]) {
      expect((await stat(join(extracted, relativePath))).mode & 0o777).toBe(0o755);
    }

    const checksumLines = (await readFile(join(extracted, "checksums.txt"), "utf8")).trim().split("\n");
    for (const line of checksumLines) {
      const match = /^([0-9a-f]{64})  (.+)$/u.exec(line);
      expect(match).not.toBeNull();
      expect(createHash("sha256").update(await readFile(join(extracted, match?.[2] ?? ""))).digest("hex"))
        .toBe(match?.[1]);
    }
  });

  it("uses the pinned verifier by default and rejects a mismatched signature", async () => {
    const source = await fixtureSource();
    const outputParent = await mkdtemp(join(tmpdir(), "haveur-release-output-parent-"));
    const privateKey = await readFile(new URL("./fixtures/release-key-private.pem", import.meta.url), "utf8");
    const manifest = JSON.parse(await readFile(source.manifestPath, "utf8"));
    const mismatchedSignature = sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64");
    await writeFile(source.signaturePath, `${mismatchedSignature}\n`);

    await expect(builder.buildRelease({
      sourceRoot: new URL("..", import.meta.url).pathname,
      outputDirectory: join(outputParent, "release"),
      manifestPath: source.manifestPath,
      signaturePath: source.signaturePath,
      sourceDateEpoch: 1_700_000_000,
      runQualityGates: async () => undefined,
      draft: false,
    })).rejects.toThrow("invalid_release_signature");
  });

  it("rejects npm lifecycle scripts before packaging", async () => {
    const source = await fixtureSource();
    const packagePath = join(source.root, "package.json");
    const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
    packageJson.scripts.postinstall = "node surprise.mjs";
    await writeFile(packagePath, `${JSON.stringify(packageJson)}\n`);

    await expect(buildFixtureRelease(source)).rejects.toThrow("lifecycle_script");
  });

  it.each([".git", "node_modules"])("rejects a nested %s tree before it can ship", async (name) => {
    const source = await fixtureSource();
    await mkdir(join(source.root, "src", name), { recursive: true });
    await writeFile(join(source.root, "src", name, "private.txt"), "must not ship\n");

    await expect(buildFixtureRelease(source)).rejects.toThrow("forbidden_nested_directory");
  });
});

describe("public-tree validator", () => {
  it.each([
    ["private_path", ["/", "Volumes", "/example/private"].join("")],
    ["private_path", ["/", "Users", "/example/private"].join("")],
    ["secret_pattern", ["sk", "-test-secret"].join("")],
    ["email_address", ["person", "@", "example.com"].join("")],
    ["environment_assignment", ["ACCESS_TOKEN", "=", "example"].join("")],
    ["zero_width", "visible\u200bhidden"],
    ["hidden_html", ["<div", " hidden", ">not visible</div>"].join("")],
    ["large_base64", "A".repeat(300)],
  ])("rejects %s", async (code, content) => {
    const root = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    await writeFile(join(root, "fixture.txt"), content);

    await expect(validator.validatePublicTree(root)).rejects.toThrow(code);
  });

  it("rejects dotfiles, NUL bytes, and invalid UTF-8", async () => {
    const dotRoot = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    await writeFile(join(dotRoot, ".metadata"), "hidden\n");
    await expect(validator.validatePublicTree(dotRoot)).rejects.toThrow("hidden_metadata");

    const nulRoot = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    await writeFile(join(nulRoot, "fixture.txt"), Buffer.from([0x61, 0x00, 0x62]));
    await expect(validator.validatePublicTree(nulRoot)).rejects.toThrow("binary_file");

    const utfRoot = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    await writeFile(join(utfRoot, "fixture.txt"), Buffer.from([0xc3, 0x28]));
    await expect(validator.validatePublicTree(utfRoot)).rejects.toThrow("invalid_utf8");
  });

  it("allows only the root public .gitignore dotfile", async () => {
    const root = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    await writeFile(join(root, ".gitignore"), "node_modules/\n");
    await expect(validator.validatePublicTree(root)).resolves.toMatchObject({ filesScanned: 1 });

    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", ".gitignore"), "private/\n");
    await expect(validator.validatePublicTree(root)).rejects.toThrow("hidden_metadata");
  });

  it("permits an explicitly allowlisted public contact address", async () => {
    const root = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    const address = ["security", "@", "example.com"].join("");
    await writeFile(join(root, "SECURITY.md"), `Contact ${address}.\n`);

    await expect(validator.validatePublicTree(root, {
      allowedEmails: [address],
    })).resolves.toMatchObject({ filesScanned: 1 });
  });

  it("allows only the pinned bytes of the deterministic signing fixture", async () => {
    const root = await mkdtemp(join(tmpdir(), "haveur-public-fixture-"));
    const target = join(root, "test", "fixtures", "release-key-private.pem");
    await mkdir(dirname(target), { recursive: true });
    await cp(new URL("./fixtures/release-key-private.pem", import.meta.url), target);

    await expect(validator.validatePublicTree(root)).resolves.toMatchObject({ filesScanned: 1 });
    await writeFile(target, `${await readFile(target, "utf8")}changed\n`);
    await expect(validator.validatePublicTree(root)).rejects.toThrow("secret_pattern");
  });
});

describe("public release documentation", () => {
  it("documents the pinned install and exactly four public tools", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const toolNames = [...readme.matchAll(/`([a-z]+_subagents?)`/gu)].map((match) => match[1]);

    expect(readme).toContain("pi install git:github.com/PUSHINGSQUARES/HaveurPin3atit@v1.0.0-rc.1");
    expect(new Set(toolNames)).toEqual(new Set([
      "spawn_subagent",
      "list_subagents",
      "kill_subagent",
      "audit_subagent",
    ]));
    expect(toolNames).toHaveLength(4);
    expect(readme).toContain("shared xAI adapter");
    expect(readme).toContain("AI-assisted tools contributed to implementation and review.");
    expect(readme).toContain("Child lifecycle controls stay consistent when the Pi parent changes.");
    expect(readme).toContain("--draft");
    expect(readme).toContain("signs the manifest outside this repository");
  });

  it("uses the public project holder in the license", async () => {
    const license = await readFile(new URL("../LICENSE", import.meta.url), "utf8");
    expect(license).toContain("Copyright (c) 2026 Pushing Squares");
  });

  it("documents signed checks, Pi support, and private vulnerability reporting", async () => {
    const security = await readFile(new URL("../SECURITY.md", import.meta.url), "utf8");

    expect(security).toContain("Pi 0.80.10");
    expect(security).toContain("Ed25519");
    expect(security).toContain("SHA-256");
    expect(security).toContain("GitHub Security Advisory");
    expect(security).toContain("never updates silently");
  });

  it("keeps public prose inside the release voice gate", async () => {
    for (const name of ["README.md", "SECURITY.md", "CHANGELOG.md"]) {
      const content = await readFile(new URL(`../${name}`, import.meta.url), "utf8");
      expect(content, name).not.toMatch(/[—–]/u);
      expect(content, name).not.toMatch(/\b(?:genuinely|honestly|straightforward|very|really|quite|basically)\b/iu);
    }
  });
});
