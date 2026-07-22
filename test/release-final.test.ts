import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const builder = await import(new URL("../scripts/build-release.mjs", import.meta.url).href);
const execFileAsync = promisify(execFile);
const commit = "7".repeat(40);

async function fixtureSource(publicKeyPem?: string) {
  const root = await mkdtemp(join(tmpdir(), "haveur-final-source-"));
  await Promise.all([
    mkdir(join(root, "src"), { recursive: true }),
    mkdir(join(root, "dist", "extension"), { recursive: true }),
    mkdir(join(root, "dist", "release"), { recursive: true }),
    mkdir(join(root, "test"), { recursive: true }),
    mkdir(join(root, "receipts"), { recursive: true }),
    mkdir(join(root, "rc"), { recursive: true }),
    mkdir(join(root, "scripts"), { recursive: true }),
  ]);
  const packageJson = {
    name: "haveurpin3atit",
    version: "1.0.0-rc.1",
    license: "MIT",
    type: "module",
    main: "dist/extension/index.js",
    files: ["dist", "src", "test", "receipts", "scripts/upgrade-helper.mjs", "release-manifest.json", "release-manifest.sig", "README.md", "SECURITY.md", "CHANGELOG.md", "LICENSE"],
    pi: { extensions: ["./dist/extension/index.js"] },
    scripts: { build: "tsc -p tsconfig.build.json", test: "vitest run" },
    peerDependencies: {
      "@earendil-works/pi-coding-agent": "0.80.10",
      "@earendil-works/pi-tui": "0.80.10",
    },
    engines: { node: ">=20" },
  };
  const packageBytes = Buffer.from(`${JSON.stringify(packageJson, null, 2)}\n`);
  const placeholder = {
    asset: { byteSize: 1, sha256: "1".repeat(64), url: "https://example.invalid/HaveurPin3atit-v1.0.0-rc.1.zip" },
    channel: "rc",
    commit,
    gitTag: "v1.0.0-rc.1",
    minimumUpdaterVersion: "1.0.0-rc.1",
    packageManifestDigest: createHash("sha256").update(packageBytes).digest("hex"),
    piCompatibility: "0.80.10",
    providerMatrixDigest: "2".repeat(64),
    publishedAt: "2026-07-22T00:00:00.000Z",
    releaseNotesDigest: "3".repeat(64),
    version: "1.0.0-rc.1",
  };
  await Promise.all([
    writeFile(join(root, "LICENSE"), "MIT fixture\n"),
    writeFile(join(root, "README.md"), "# Fixture\n"),
    writeFile(join(root, "CHANGELOG.md"), "# RC 1\n\nVerified core release.\n"),
    writeFile(join(root, "SECURITY.md"), "# Security\n"),
    writeFile(join(root, "package.json"), packageBytes),
    writeFile(join(root, "src", "index.ts"), "export const source = true;\n"),
    writeFile(join(root, "dist", "extension", "index.js"), "export const built = true;\n"),
    writeFile(join(root, "dist", "release", "public-key.js"),
      `export const RELEASE_PUBLIC_KEY_PEM = ${JSON.stringify(publicKeyPem ?? "invalid")};\n`),
    writeFile(join(root, "dist", "release", "canonical.js"),
      await readFile(new URL("../dist/release/canonical.js", import.meta.url))),
    writeFile(join(root, "dist", "release", "schema.js"),
      await readFile(new URL("../dist/release/schema.js", import.meta.url))),
    writeFile(join(root, "test", "fixture.test.ts"), "export {};\n"),
    writeFile(join(root, "receipts", "README.md"), "# Receipts\n"),
    writeFile(join(root, "rc", "provider-registry.json"), `${JSON.stringify([
      { id: "anthropic", label: "Anthropic", category: "subscription", auth: "oauth" },
      { id: "openai-codex", label: "OpenAI Codex", category: "subscription", auth: "oauth" },
    ], null, 2)}\n`),
    writeFile(join(root, "scripts", "upgrade-helper.mjs"), "export const helper = true;\n"),
    writeFile(join(root, "scripts", "sign-release.mjs"),
      await readFile(new URL("../scripts/sign-release.mjs", import.meta.url))),
    writeFile(join(root, "scripts", "verify-release.mjs"),
      await readFile(new URL("../scripts/verify-release.mjs", import.meta.url))),
    writeFile(join(root, "scripts", "build-release.mjs"),
      await readFile(new URL("../scripts/build-release.mjs", import.meta.url))),
    writeFile(join(root, "scripts", "validate-public.mjs"),
      await readFile(new URL("../scripts/validate-public.mjs", import.meta.url))),
    writeFile(join(root, "release-manifest.json"), `${JSON.stringify(placeholder, null, 2)}\n`),
  ]);
  return { root, manifestPath: join(root, "release-manifest.json") };
}

async function draftArchive(source: Awaited<ReturnType<typeof fixtureSource>>) {
  const parent = await mkdtemp(join(tmpdir(), "haveur-final-draft-"));
  return builder.buildRelease({
    sourceRoot: source.root,
    outputDirectory: join(parent, "draft"),
    manifestPath: source.manifestPath,
    sourceDateEpoch: 1_700_000_000,
    runQualityGates: async () => undefined,
    draft: true,
  });
}

async function signingFixture() {
  const keyDirectory = await mkdtemp(join(tmpdir(), "haveur-final-keys-"));
  const privateKeyPath = join(keyDirectory, "release-private.pem");
  const publicKeyPath = join(keyDirectory, "release-public.pem");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  await Promise.all([
    writeFile(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 }),
    writeFile(publicKeyPath, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 }),
  ]);
  return { privateKeyPath, publicKeyPath, publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString() };
}

describe("final RC signing and independent verification", () => {
  it("reports signing-key presence without exposing key details", async () => {
    const keys = await signingFixture();
    const script = new URL("../scripts/sign-release.mjs", import.meta.url).pathname;
    const present = await execFileAsync(process.execPath, [script, "--check-key"], {
      env: { ...process.env, RC_SIGNING_KEY_FILE: keys.privateKeyPath },
    });
    const missing = await execFileAsync(process.execPath, [script, "--check-key"], {
      env: { ...process.env, RC_SIGNING_KEY_FILE: "" },
    });

    expect(present.stdout).toBe("SIGNING KEY PRESENT\n");
    expect(present.stderr).toBe("");
    expect(missing.stdout).toBe("SIGNING KEY MISSING\n");
    expect(missing.stderr).toBe("");
    expect(present.stdout).not.toContain(keys.privateKeyPath);
  });

  it("signs an immutable RC with core verification separate from provider certification", async () => {
    const keys = await signingFixture();
    const source = await fixtureSource(keys.publicKeyPem);
    const draft = await draftArchive(source);
    const outputParent = await mkdtemp(join(tmpdir(), "haveur-final-output-"));
    const output = join(outputParent, "release");
    const signScript = join(source.root, "scripts", "sign-release.mjs");
    const verifyScript = join(source.root, "scripts", "verify-release.mjs");

    const signed = await execFileAsync(process.execPath, [
      signScript,
      "--source", source.root,
      "--asset", draft.archivePath,
      "--out", output,
      "--commit", commit,
      "--published-at", "2026-07-22T00:00:00.000Z",
      "--source-date-epoch", "1700000000",
    ], { env: { ...process.env, RC_SIGNING_KEY_FILE: keys.privateKeyPath } });
    expect(signed.stdout).toBe("RELEASE SIGNED\n");

    const channel = JSON.parse(await readFile(join(output, "channels", "rc.json"), "utf8"));
    const matrixPath = join(source.root, "rc", "provider-matrix.json");
    const matrix = JSON.parse(await readFile(matrixPath, "utf8"));
    const manifest = JSON.parse(await readFile(join(output, "release-manifest.json"), "utf8"));
    expect(channel.tag).toBe("v1.0.0-rc.1");
    expect(channel.tag).not.toMatch(/main|branch/iu);
    expect(channel.coreReleaseVerification.status).toBe("PASS");
    expect(channel.liveProviderCertification.status).toBe("NOT CERTIFIED");
    expect(channel.liveProviderCertification.routes).toHaveLength(2);
    expect(channel.liveProviderCertification.routes.map((route: { routeId: string }) => route.routeId))
      .toEqual(["openai-codex", "xai"]);
    expect(channel.liveProviderCertification.routes.every((route: { status: string }) => route.status === "HOLD")).toBe(true);
    expect(matrix).toEqual(channel.liveProviderCertification.routes);
    expect(manifest.providerMatrixDigest).toBe(
      createHash("sha256").update(await readFile(matrixPath)).digest("hex"),
    );

    const verified = await execFileAsync(process.execPath, [
      verifyScript,
      "--release", output,
      "--expected-commit", commit,
    ], { env: { ...process.env, RC_SIGNING_PUBLIC_KEY_FILE: keys.publicKeyPath } });
    expect(verified.stdout).toBe("RELEASE VERIFIED\nLIVE PROVIDERS NOT CERTIFIED\n");
    expect(verified.stderr).toBe("");

    await expect(execFileAsync(process.execPath, [
      new URL("../scripts/verify-release.mjs", import.meta.url).pathname,
      "--release", output,
      "--source", source.root,
      "--expected-commit", commit,
    ], { env: { ...process.env, RC_SIGNING_PUBLIC_KEY_FILE: keys.publicKeyPath } })).rejects.toMatchObject({ code: 1 });

    const archive = join(output, "HaveurPin3atit-v1.0.0-rc.1.zip");
    await writeFile(archive, Buffer.concat([await readFile(archive), Buffer.from("tampered")]));
    await expect(execFileAsync(process.execPath, [
      verifyScript,
      "--release", output,
      "--expected-commit", commit,
    ], { env: { ...process.env, RC_SIGNING_PUBLIC_KEY_FILE: keys.publicKeyPath } })).rejects.toMatchObject({ code: 1 });
  });

  it("rejects a signing key stored inside the repository", async () => {
    const keys = await signingFixture();
    const source = await fixtureSource(keys.publicKeyPem);
    const draft = await draftArchive(source);
    const privateInside = join(source.root, "release-private.pem");
    await writeFile(privateInside, await readFile(keys.privateKeyPath), { mode: 0o600 });
    const outputParent = await mkdtemp(join(tmpdir(), "haveur-final-output-"));

    await expect(execFileAsync(process.execPath, [
      join(source.root, "scripts", "sign-release.mjs"),
      "--source", source.root,
      "--asset", draft.archivePath,
      "--out", join(outputParent, "release"),
      "--commit", commit,
      "--published-at", "2026-07-22T00:00:00.000Z",
      "--source-date-epoch", "1700000000",
    ], { env: { ...process.env, RC_SIGNING_KEY_FILE: privateInside } })).rejects.toMatchObject({ code: 1 });
  });

  it("rejects an external signing key that does not match the embedded trust anchor", async () => {
    const trusted = await signingFixture();
    const untrusted = await signingFixture();
    const source = await fixtureSource(trusted.publicKeyPem);
    const draft = await draftArchive(source);
    const outputParent = await mkdtemp(join(tmpdir(), "haveur-final-output-"));

    await expect(execFileAsync(process.execPath, [
      join(source.root, "scripts", "sign-release.mjs"),
      "--source", source.root,
      "--asset", draft.archivePath,
      "--out", join(outputParent, "release"),
      "--commit", commit,
      "--published-at", "2026-07-22T00:00:00.000Z",
      "--source-date-epoch", "1700000000",
    ], { env: { ...process.env, RC_SIGNING_KEY_FILE: untrusted.privateKeyPath } })).rejects.toMatchObject({ code: 1 });
  });

  it("rejects wrong package identity and any JSON entry in the live receipt directory", async () => {
    const keys = await signingFixture();
    const source = await fixtureSource(keys.publicKeyPem);
    const draft = await draftArchive(source);
    const packagePath = join(source.root, "package.json");
    const packageJson = JSON.parse(await readFile(packagePath, "utf8"));
    packageJson.name = "wrong-package";
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
    const outputParent = await mkdtemp(join(tmpdir(), "haveur-final-output-"));
    const signArgs = [
      join(source.root, "scripts", "sign-release.mjs"),
      "--source", source.root,
      "--asset", draft.archivePath,
      "--out", join(outputParent, "wrong-identity"),
      "--commit", commit,
      "--published-at", "2026-07-22T00:00:00.000Z",
      "--source-date-epoch", "1700000000",
    ];
    await expect(execFileAsync(process.execPath, signArgs, {
      env: { ...process.env, RC_SIGNING_KEY_FILE: keys.privateKeyPath },
    })).rejects.toMatchObject({ code: 1 });

    packageJson.name = "haveurpin3atit";
    await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
    await mkdir(join(source.root, "receipts", "parents", "nested"), { recursive: true });
    await symlink(join(source.root, "README.md"), join(source.root, "receipts", "parents", "nested", "evidence.JSON"));
    signArgs[signArgs.indexOf("--out") + 1] = join(outputParent, "symlinked-receipt");
    await expect(execFileAsync(process.execPath, signArgs, {
      env: { ...process.env, RC_SIGNING_KEY_FILE: keys.privateKeyPath },
    })).rejects.toMatchObject({ code: 1 });
  });

  it("rejects an archive changed after the deterministic build but before signing", async () => {
    const keys = await signingFixture();
    const source = await fixtureSource(keys.publicKeyPem);
    const draft = await draftArchive(source);
    await writeFile(draft.archivePath, Buffer.concat([await readFile(draft.archivePath), Buffer.from("pre-sign swap")]));
    const outputParent = await mkdtemp(join(tmpdir(), "haveur-final-output-"));

    await expect(execFileAsync(process.execPath, [
      join(source.root, "scripts", "sign-release.mjs"),
      "--source", source.root,
      "--asset", draft.archivePath,
      "--out", join(outputParent, "release"),
      "--commit", commit,
      "--published-at", "2026-07-22T00:00:00.000Z",
      "--source-date-epoch", "1700000000",
    ], { env: { ...process.env, RC_SIGNING_KEY_FILE: keys.privateKeyPath } })).rejects.toMatchObject({ code: 1 });
  });
});
