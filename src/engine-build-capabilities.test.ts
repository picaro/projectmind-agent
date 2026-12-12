import { describe, expect, it, vi } from "vitest";
import {
  CachedEngineBuildDiscovery,
  discoverEngineBuildCapabilities,
  godotWebTemplatePath,
  isAcceptedGodotVersion,
  type DiscoveryDeps,
} from "./engine-build-capabilities.js";
import { engineBuildCapability } from "./index.js";

const GODOT = "/Applications/Godot.app/Contents/MacOS/Godot";
const HOME = "/Users/builder";
const MANIFEST_PATH = "/Library/Application Support/ProjectMind/engine-build-capabilities.json";

function manifest(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    version: 1,
    provisioning: "operator",
    architecture: "arm64",
    ramMb: 16384,
    engines: [{ name: "GODOT", version: "4.4.1", installPath: GODOT, headless: true, exportTemplates: ["web"] }],
    ...overrides,
  });
}

function deps(overrides: Partial<DiscoveryDeps> & { files?: string[]; manifestText?: string | null } = {}): DiscoveryDeps {
  const files = new Set(overrides.files ?? [GODOT, godotWebTemplatePath(HOME)]);
  const manifestText = overrides.manifestText === undefined ? manifest() : overrides.manifestText;
  return {
    manifestPath: MANIFEST_PATH,
    readFile: (file) => (file === MANIFEST_PATH ? manifestText : null),
    fileExists: (file) => files.has(file),
    probeVersion: async () => "4.4.1.stable.official.49a5bc7b6",
    homeDir: HOME,
    platform: "darwin",
    arch: "arm64",
    ...overrides,
  };
}

describe("isAcceptedGodotVersion", () => {
  it.each([
    ["4.4.1.stable.official.49a5bc7b6", true],
    ["4.4.1.stable", true],
    ["4.4.1.stable.mono.official.49a5bc7b6", false],
    ["4.4.0.stable.official", false],
    ["4.4.10.stable.official", false],
    ["4.4.1.rc1.official", false],
    ["4.4.1.stablex", false],
    ["", false],
  ])("%s → %s", (output, accepted) => {
    expect(isAcceptedGodotVersion(output)).toBe(accepted);
  });
  it("refuses a failed probe", () => {
    expect(isAcceptedGodotVersion(null)).toBe(false);
  });
});

describe("discoverEngineBuildCapabilities", () => {
  it("advertises Godot Web when binary, version and template all check out", async () => {
    const probe = vi.fn(async () => "4.4.1.stable.official.49a5bc7b6");
    const found = await discoverEngineBuildCapabilities(deps({ probeVersion: probe }));
    expect(probe).toHaveBeenCalledWith(GODOT);
    expect(found.godotBin).toBe(GODOT);
    expect(found.issues).toEqual([]);
    expect(found.advertisement).toMatchObject({
      acceptsEngineBuilds: true,
      provisioning: "operator",
      architecture: "arm64",
      ramMb: 16384,
      targets: ["WEB"],
      installedEngines: [{ name: "GODOT", version: "4.4.1" }],
      exportTemplates: [{ engine: "GODOT", name: "web" }],
      runtimeModes: { headless: true, interactive: false },
      capabilities: ["godot:4.4.x:headless", "godot:4.4.x:web"],
    });
  });

  it("refuses a mono build", async () => {
    const found = await discoverEngineBuildCapabilities(
      deps({ probeVersion: async () => "4.4.1.stable.mono.official.49a5bc7b6" }),
    );
    expect(found.advertisement).toBeNull();
    expect(found.godotBin).toBeNull();
    expect(found.issues.map((i) => i.code)).toEqual(["wrong_godot_version"]);
  });

  it("refuses another Godot release", async () => {
    const found = await discoverEngineBuildCapabilities(deps({ probeVersion: async () => "4.3.stable.official" }));
    expect(found.advertisement).toBeNull();
    expect(found.issues[0]?.code).toBe("wrong_godot_version");
  });

  it("refuses when Godot does not start", async () => {
    const found = await discoverEngineBuildCapabilities(deps({ probeVersion: async () => null }));
    expect(found.advertisement).toBeNull();
  });

  it("refuses when the Web export template is missing", async () => {
    const found = await discoverEngineBuildCapabilities(deps({ files: [GODOT] }));
    expect(found.advertisement).toBeNull();
    expect(found.issues[0]?.code).toBe("missing_export_template");
    expect(found.issues[0]?.message).toContain("4.4.1.stable/web_nothreads_release.zip");
  });

  it("refuses when the binary is missing, without probing it", async () => {
    const probe = vi.fn(async () => "4.4.1.stable.official");
    const found = await discoverEngineBuildCapabilities(deps({ files: [godotWebTemplatePath(HOME)], probeVersion: probe }));
    expect(found.advertisement).toBeNull();
    expect(found.issues[0]?.code).toBe("missing_binary");
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses a relative installPath", async () => {
    const found = await discoverEngineBuildCapabilities(
      deps({
        manifestText: manifest({ engines: [{ name: "GODOT", version: "4.4.1", installPath: "godot" }] }),
        files: ["godot", godotWebTemplatePath(HOME)],
      }),
    );
    expect(found.issues[0]?.code).toBe("missing_binary");
  });

  it.each([
    ["no manifest", { manifestText: null }, "no_manifest"],
    ["not JSON", { manifestText: "{" }, "invalid_manifest"],
    ["bad schema", { manifestText: JSON.stringify({ version: 2 }) }, "invalid_manifest"],
    ["disabled", { manifestText: manifest({ acceptsEngineBuilds: false }) }, "disabled"],
    ["no Godot", { manifestText: manifest({ engines: [] }) }, "no_godot"],
    [
      "not headless",
      {
        manifestText: manifest({
          engines: [{ name: "GODOT", version: "4.4.1", installPath: GODOT, headless: false }],
        }),
      },
      "godot_not_headless",
    ],
    ["not macOS", { platform: "linux" as NodeJS.Platform }, "unsupported_platform"],
  ])("refuses: %s", async (_label, overrides, code) => {
    const found = await discoverEngineBuildCapabilities(deps(overrides));
    expect(found.advertisement).toBeNull();
    expect(found.issues.map((i) => i.code)).toEqual([code]);
  });
});

describe("CachedEngineBuildDiscovery", () => {
  it("re-probes only after the TTL and turns a throw into no advertisement", async () => {
    let now = 0;
    const discover = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValue({ advertisement: null, godotBin: null, issues: [] });
    const cache = new CachedEngineBuildDiscovery(discover, 1000, () => now);
    expect(cache.peek()).toBeNull();
    const first = await cache.get();
    expect(first.advertisement).toBeNull();
    expect(first.issues[0]?.code).toBe("probe_failed");
    await cache.get();
    expect(discover).toHaveBeenCalledTimes(1);
    now = 1000;
    await cache.get();
    expect(discover).toHaveBeenCalledTimes(2);
  });
});

describe("engineBuildCapability (heartbeat)", () => {
  it("adds capabilities.engineBuild only when verified", async () => {
    const verified = await discoverEngineBuildCapabilities(deps());
    expect(await engineBuildCapability(true, { get: async () => verified })).toEqual({
      engineBuild: verified.advertisement,
    });
    const refused = await discoverEngineBuildCapabilities(deps({ files: [GODOT] }));
    expect(await engineBuildCapability(true, { get: async () => refused })).toEqual({});
  });

  it("adds nothing when engine builds are switched off", async () => {
    const get = vi.fn();
    expect(await engineBuildCapability(false, { get })).toEqual({});
    expect(get).not.toHaveBeenCalled();
  });
});
