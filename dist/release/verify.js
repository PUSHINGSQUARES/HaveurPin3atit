import { createHash, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import { RELEASE_PUBLIC_KEY_PEM } from "./public-key.js";
import { parseReleaseManifest, satisfiesPiCompatibility } from "./schema.js";
export function sha256(data) {
    return createHash("sha256").update(data).digest("hex");
}
function validBase64Signature(value) {
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(value) || value.length % 4 !== 0)
        return null;
    const signature = Buffer.from(value, "base64");
    if (signature.byteLength !== 64 || signature.toString("base64") !== value)
        return null;
    return signature;
}
function digestsMatch(left, right) {
    if (!/^[0-9a-f]{64}$/u.test(right))
        return false;
    return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}
/** Lower-level verifier for fixture tests and offline signing-tool validation. */
export function verifyReleaseManifestWithKey(input, signatureB64, publicKeyPem, options = {}) {
    const manifest = parseReleaseManifest(input);
    if (!manifest)
        return { ok: false, error: "invalid_schema" };
    if (!signatureB64)
        return { ok: false, error: "unsigned" };
    const signature = validBase64Signature(signatureB64);
    if (!signature)
        return { ok: false, error: "invalid_signature" };
    let signatureValid = false;
    try {
        signatureValid = verifySignature(null, Buffer.from(canonicalJson(manifest), "utf8"), publicKeyPem, signature);
    }
    catch {
        return { ok: false, error: "invalid_signature" };
    }
    if (!signatureValid)
        return { ok: false, error: "invalid_signature" };
    if (manifest.gitTag !== `v${manifest.version}`)
        return { ok: false, error: "invalid_schema" };
    if (options.piVersion !== undefined && !satisfiesPiCompatibility(options.piVersion, manifest.piCompatibility)) {
        return { ok: false, error: "incompatible_pi" };
    }
    if (options.assetBytes !== undefined) {
        if (options.assetBytes.byteLength !== manifest.asset.byteSize)
            return { ok: false, error: "checksum_mismatch" };
        if (!digestsMatch(manifest.asset.sha256, sha256(options.assetBytes)))
            return { ok: false, error: "checksum_mismatch" };
    }
    if (options.assetSha256 !== undefined && !digestsMatch(manifest.asset.sha256, options.assetSha256)) {
        return { ok: false, error: "checksum_mismatch" };
    }
    return { ok: true, manifest };
}
export function verifyReleaseManifest(input, signatureB64, options = {}) {
    return verifyReleaseManifestWithKey(input, signatureB64, RELEASE_PUBLIC_KEY_PEM, options);
}
//# sourceMappingURL=verify.js.map