import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const buildConfigUrl = new URL("../tsconfig.build.json", import.meta.url);
const baseConfig = JSON.parse(readFileSync(new URL("../tsconfig.json", import.meta.url), "utf8"));

describe("public package shape", () => {
  it("pins the RC identity and exposes no lifecycle scripts", () => {
    expect(pkg.name).toBe("haveurpin3atit");
    expect(pkg.version).toBe("1.0.0-rc.1");
    expect(pkg.private).not.toBe(true);
    for (const key of [
      "preinstall",
      "install",
      "postinstall",
      "prepare",
      "prepack",
      "postpack",
      "prepublish",
      "prepublishOnly",
      "publish",
      "postpublish",
    ]) {
      expect(pkg.scripts?.[key]).toBeUndefined();
    }
  });

  it("uses Pi as a peer instead of bundling it", () => {
    expect(pkg.peerDependencies["@earendil-works/pi-coding-agent"]).toBe("0.80.10");
    expect(pkg.peerDependencies["@earendil-works/pi-tui"]).toBe("0.80.10");
    expect(pkg.dependencies?.["@earendil-works/pi-coding-agent"]).toBeUndefined();
    expect(pkg.dependencies?.["@earendil-works/pi-tui"]).toBeUndefined();
  });

  it("publishes the compiled extension from the documented entry point", () => {
    expect(pkg.main).toBe("dist/extension/index.js");
    expect(pkg.pi?.extensions).toEqual(["./dist/extension/index.js"]);
    expect(pkg.engines?.node).toBe(">=20");
    expect(pkg.scripts?.build).toBe("tsc -p tsconfig.build.json");
  });

  it("uses a source-only build configuration", () => {
    expect(existsSync(buildConfigUrl)).toBe(true);
    if (!existsSync(buildConfigUrl)) return;

    const buildConfig = JSON.parse(readFileSync(buildConfigUrl, "utf8"));
    expect(buildConfig.compilerOptions?.rootDir).toBe("src");
    expect(buildConfig.compilerOptions?.outDir).toBe("dist");
    expect(buildConfig.compilerOptions?.noEmit).toBe(false);
    expect(buildConfig.include).toEqual(["src/**/*.ts"]);
  });

  it("skips incompatible declarations from upstream Pi dependencies", () => {
    expect(baseConfig.compilerOptions?.strict).toBe(true);
    expect(baseConfig.compilerOptions?.skipLibCheck).toBe(true);
  });
});
