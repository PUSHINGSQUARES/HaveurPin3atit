import { readFileSync } from "node:fs";
import { createPublicKey, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { canonicalJson } from "../src/release/canonical.js";
import { RELEASE_PUBLIC_KEY_PEM } from "../src/release/public-key.js";
import {
  sha256,
  verifyReleaseManifest,
  verifyReleaseManifestWithKey,
  type VerifyReleaseResult,
} from "../src/release/verify.js";

const fixturePrivateKey = readFileSync(
  new URL("./fixtures/release-key-private.pem", import.meta.url),
  "utf8",
);
const fixturePublicKey = readFileSync(
  new URL("./fixtures/release-key-public.pem", import.meta.url),
  "utf8",
);
const assetBytes = Buffer.from("signed release fixture\n", "utf8");

const baseManifest = {
  version: "1.0.0-rc.1",
  channel: "rc",
  gitTag: "v1.0.0-rc.1",
  commit: "0123456789abcdef0123456789abcdef01234567",
  piCompatibility: ">=0.80.10 <0.81.0",
  asset: {
    url: "https://example.invalid/HaveurPin3atit-v1.0.0-rc.1.zip",
    byteSize: assetBytes.byteLength,
    sha256: sha256(assetBytes),
  },
  packageManifestDigest: "1".repeat(64),
  providerMatrixDigest: "2".repeat(64),
  releaseNotesDigest: "3".repeat(64),
  minimumUpdaterVersion: "1.0.0-rc.1",
  publishedAt: "2026-07-21T20:00:00.000Z",
} as const;

function signFixture(manifest: unknown = baseManifest) {
  return sign(null, Buffer.from(canonicalJson(manifest), "utf8"), fixturePrivateKey).toString("base64");
}

function verify(
  manifest: unknown = baseManifest,
  ...args: [
    signature?: string,
    options?: { piVersion?: string; assetBytes?: Uint8Array; assetSha256?: string },
  ]
): VerifyReleaseResult {
  const resolvedSignature = args.length === 0 ? signFixture(manifest) : args[0];
  const options = args[1] ?? { piVersion: "0.80.10", assetBytes };
  return verifyReleaseManifestWithKey(manifest, resolvedSignature, fixturePublicKey, options);
}

describe("canonical release manifests", () => {
  it("sorts object keys recursively while preserving array order", () => {
    expect(canonicalJson({ z: [{ b: 2, a: 1 }, "last"], a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"z":[{"a":1,"b":2},"last"]}',
    );
  });

  it.each([
    ["non-finite", { value: Number.POSITIVE_INFINITY }],
    ["undefined object value", { value: undefined }],
    ["undefined array value", [undefined]],
    ["unsupported bigint", { value: 1n }],
    ["unsupported function", { value: () => undefined }],
  ])("rejects %s rather than normalizing it", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(/canonical JSON/i);
  });

  it("emits UTF-8 content with no trailing whitespace", () => {
    const canonical = canonicalJson({ label: "Pi π" });
    expect(Buffer.from(canonical, "utf8").toString("utf8")).toBe(canonical);
    expect(canonical).not.toMatch(/\s$/u);
  });

  it.each([
    ["lone high surrogate value", { value: "\ud800" }],
    ["lone low surrogate value", { value: "\udc00" }],
    ["lone surrogate key", { ["\ud800"]: "value" }],
  ])("rejects %s", (_name, value) => {
    expect(() => canonicalJson(value)).toThrow(/Unicode scalar/u);
  });
});

describe("signed release verification", () => {
  it("accepts a canonical manifest signed by the release key", () => {
    expect(verify()).toEqual({ ok: true, manifest: baseManifest });
  });

  it("rejects one-byte manifest tampering", () => {
    const signature = signFixture(baseManifest);
    const tampered = { ...baseManifest, releaseNotesDigest: "4".repeat(64) };
    expect(verify(tampered, signature)).toEqual({ ok: false, error: "invalid_signature" });
  });

  it("keeps the production verifier pinned to a valid non-fixture Ed25519 key", () => {
    expect(createPublicKey(RELEASE_PUBLIC_KEY_PEM).asymmetricKeyType).toBe("ed25519");
    expect(RELEASE_PUBLIC_KEY_PEM).not.toBe(fixturePublicKey);
    expect(verifyReleaseManifest(baseManifest, signFixture(), { piVersion: "0.80.10", assetBytes })).toEqual({
      ok: false,
      error: "invalid_signature",
    });
  });

  it("rejects invalid and absent signatures", () => {
    expect(verify(baseManifest, Buffer.alloc(64).toString("base64"))).toEqual({
      ok: false,
      error: "invalid_signature",
    });
    expect(verify(baseManifest, undefined)).toEqual({ ok: false, error: "unsigned" });
  });

  it("rejects a checksum or byte-size mismatch", () => {
    expect(verify(baseManifest, signFixture(), { piVersion: "0.80.10", assetBytes: Buffer.from("tampered") })).toEqual({
      ok: false,
      error: "checksum_mismatch",
    });
    expect(verify(baseManifest, signFixture(), { piVersion: "0.80.10", assetSha256: "f".repeat(64) })).toEqual({
      ok: false,
      error: "checksum_mismatch",
    });
  });

  it("rejects incompatible Pi versions", () => {
    expect(verify(baseManifest, signFixture(), { piVersion: "0.81.0", assetBytes })).toEqual({
      ok: false,
      error: "incompatible_pi",
    });
    expect(verify(baseManifest, signFixture(), { piVersion: "0.80.99", assetBytes })).toEqual({
      ok: true,
      manifest: baseManifest,
    });
  });

  it.each([
    ["extra top-level key", { ...baseManifest, unexpected: true }],
    ["missing field", Object.fromEntries(Object.entries(baseManifest).filter(([key]) => key !== "commit"))],
    ["extra asset key", { ...baseManifest, asset: { ...baseManifest.asset, unexpected: true } }],
    ["bad digest", { ...baseManifest, providerMatrixDigest: "not-a-digest" }],
    ["bad byte size", { ...baseManifest, asset: { ...baseManifest.asset, byteSize: -1 } }],
    ["open-ended Pi range", { ...baseManifest, piCompatibility: ">=0.80.10" }],
    ["reversed Pi range", { ...baseManifest, piCompatibility: ">=0.81.0 <0.80.10" }],
  ])("rejects malformed closed schema: %s", (_name, manifest) => {
    expect(verifyReleaseManifestWithKey(manifest, "unused", fixturePublicKey)).toEqual({
      ok: false,
      error: "invalid_schema",
    });
  });
});
