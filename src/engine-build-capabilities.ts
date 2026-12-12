/**
 * Engine build capability discovery for this computer.
 *
 * Mirrors the control plane's operator-manifest contract
 * (`packages/improvement-contracts/src/engine-build-worker-discovery.ts` in the
 * imemory repo): an operator installs the engine and drops a manifest; the agent
 * never downloads editors itself. On top of the manifest this agent probes the
 * Godot binary and its Web export templates, and advertises Godot only when
 * both are really usable, so the control plane never routes a build here that
 * would fail on a missing template or a Mono build.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

export const ENGINE_BUILD_OPERATOR_MANIFEST_PATH_DARWIN =
  "/Library/Application Support/ProjectMind/engine-build-capabilities.json";

/** The only Godot release the control plane's templates and presets target. */
export const GODOT_PINNED_VERSION = "4.4.1";
export const GODOT_PINNED_STABLE = `${GODOT_PINNED_VERSION}.stable`;
export const GODOT_WEB_TEMPLATE = "web_nothreads_release.zip";

const engineSchema = z.object({
  name: z.enum(["GODOT", "UNITY", "UNREAL", "CUSTOM"]),
  version: z.string().min(1).max(40),
  installPath: z.string().min(1).max(500),
  editorPath: z.string().min(1).max(500).optional(),
  exportTemplates: z.array(z.string().min(1).max(80)).max(40).optional(),
  headless: z.boolean().optional(),
  interactive: z.boolean().optional(),
});

const manifestSchema = z.object({
  version: z.literal(1),
  provisioning: z.literal("operator"),
  acceptsEngineBuilds: z.boolean().optional(),
  architecture: z.string().min(1).max(40).optional(),
  os: z.string().min(1).max(80).optional(),
  cacheRoot: z.string().min(1).max(500).optional(),
  ramMb: z.number().int().min(512).max(1_048_576).optional(),
  gpu: z.boolean().optional(),
  targets: z.array(z.string().min(1).max(40)).max(20).optional(),
  toolchains: z.array(z.string().min(1).max(80)).max(20).optional(),
  engines: z.array(engineSchema).max(20).optional(),
});

export type EngineBuildOperatorManifest = z.infer<typeof manifestSchema>;

/** The heartbeat block, shaped like `attachEngineBuildToCapabilities` on the control plane. */
export type EngineBuildAdvertisement = {
  acceptsEngineBuilds: boolean;
  provisioning: "operator";
  architecture?: string;
  os?: string;
  cacheKey?: string;
  ramMb?: number;
  gpu?: boolean;
  targets: string[];
  toolchains?: string[];
  installedEngines: { name: string; version: string }[];
  exportTemplates: { engine: string; name: string }[];
  runtimeModes: { headless: boolean; interactive: boolean };
  capabilities: string[];
  licenseCapabilities: string[];
};

export type EngineBuildIssue = { code: string; message: string };

export type EngineBuildDiscovery = {
  /** Null when this computer must not be offered engine builds. */
  advertisement: EngineBuildAdvertisement | null;
  /** Absolute path of the verified headless Godot binary. */
  godotBin: string | null;
  issues: EngineBuildIssue[];
};

export type GodotVersionProbe = (bin: string) => Promise<string | null>;

export type DiscoveryDeps = {
  manifestPath: string;
  readFile: (file: string) => string | null;
  fileExists: (file: string) => boolean;
  probeVersion: GodotVersionProbe;
  homeDir: string;
  platform: NodeJS.Platform;
  arch: string;
};

/** Runs `godot --headless --version`; null when it cannot start or exits non-zero. */
export const probeGodotVersion: GodotVersionProbe = (bin) =>
  new Promise((resolve) => {
    execFile(bin, ["--headless", "--version"], { timeout: 20_000 }, (err, stdout) => {
      if (err) return resolve(null);
      const line = String(stdout).trim().split("\n").pop()?.trim() ?? "";
      resolve(line || null);
    });
  });

export function defaultDiscoveryDeps(): DiscoveryDeps {
  return {
    manifestPath: ENGINE_BUILD_OPERATOR_MANIFEST_PATH_DARWIN,
    readFile: (file) => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
    },
    fileExists: (file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
    probeVersion: probeGodotVersion,
    homeDir: os.homedir(),
    platform: process.platform,
    arch: process.arch,
  };
}

/** Where Godot looks for export templates on macOS for the current user. */
export function godotWebTemplatePath(homeDir: string): string {
  return path.join(
    homeDir,
    "Library",
    "Application Support",
    "Godot",
    "export_templates",
    GODOT_PINNED_STABLE,
    GODOT_WEB_TEMPLATE,
  );
}

/**
 * `4.4.1.stable.official.49a5bc7b6` is accepted; `4.4.1.stable.mono.official…`
 * (C# build, which cannot export to Web) and any other release are refused.
 */
export function isAcceptedGodotVersion(output: string | null): boolean {
  if (!output) return false;
  const line = output.trim();
  if (!line.startsWith(GODOT_PINNED_STABLE)) return false;
  // Exactly the pinned patch: "4.4.1.stable" must not continue as e.g. "4.4.10".
  const rest = line.slice(GODOT_PINNED_STABLE.length);
  if (rest && !rest.startsWith(".")) return false;
  return !/mono/i.test(line);
}

function cacheFingerprint(cacheRoot: string | undefined): string | undefined {
  const trimmed = cacheRoot?.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= 64 ? trimmed : `${trimmed.slice(0, 24)}…${trimmed.slice(-16)}`;
}

export async function discoverEngineBuildCapabilities(
  deps: DiscoveryDeps = defaultDiscoveryDeps(),
): Promise<EngineBuildDiscovery> {
  const issues: EngineBuildIssue[] = [];
  const none = (): EngineBuildDiscovery => ({ advertisement: null, godotBin: null, issues });

  if (deps.platform !== "darwin") {
    issues.push({ code: "unsupported_platform", message: "Engine builds run on macOS agents only." });
    return none();
  }
  const text = deps.readFile(deps.manifestPath);
  if (text === null) {
    issues.push({ code: "no_manifest", message: `No operator manifest at ${deps.manifestPath}.` });
    return none();
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    issues.push({ code: "invalid_manifest", message: `${deps.manifestPath} is not valid JSON.` });
    return none();
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    issues.push({
      code: "invalid_manifest",
      message: `${deps.manifestPath} failed schema validation. ProjectMind will not download editors automatically.`,
    });
    return none();
  }
  const manifest = parsed.data;
  if (manifest.acceptsEngineBuilds === false) {
    issues.push({ code: "disabled", message: "The operator manifest sets acceptsEngineBuilds: false." });
    return none();
  }
  const godot = (manifest.engines ?? []).find((engine) => engine.name === "GODOT");
  if (!godot) {
    issues.push({ code: "no_godot", message: "The operator manifest lists no GODOT engine." });
    return none();
  }
  if (godot.headless === false) {
    issues.push({ code: "godot_not_headless", message: "The manifest marks Godot as not headless." });
    return none();
  }
  const bin = godot.installPath.trim();
  if (!path.isAbsolute(bin) || !deps.fileExists(bin)) {
    issues.push({ code: "missing_binary", message: `Godot not found at ${bin}.` });
    return none();
  }
  const version = await deps.probeVersion(bin);
  if (!isAcceptedGodotVersion(version)) {
    issues.push({
      code: "wrong_godot_version",
      message: `Godot at ${bin} reports "${version ?? "no version"}"; need ${GODOT_PINNED_STABLE} (standard, not mono).`,
    });
    return none();
  }
  const template = godotWebTemplatePath(deps.homeDir);
  if (!deps.fileExists(template)) {
    issues.push({ code: "missing_export_template", message: `Godot Web export template missing: ${template}.` });
    return none();
  }

  return {
    godotBin: bin,
    issues,
    advertisement: {
      acceptsEngineBuilds: true,
      provisioning: "operator",
      architecture: manifest.architecture?.trim() || deps.arch,
      os: manifest.os?.trim() || "macos",
      cacheKey: cacheFingerprint(manifest.cacheRoot),
      ramMb: manifest.ramMb,
      gpu: manifest.gpu,
      // Only what was verified: this agent builds Godot Web and nothing else.
      targets: ["WEB"],
      toolchains: manifest.toolchains?.map((t) => t.trim().toLowerCase()),
      installedEngines: [{ name: "GODOT", version: GODOT_PINNED_VERSION }],
      exportTemplates: [{ engine: "GODOT", name: "web" }],
      runtimeModes: { headless: true, interactive: false },
      capabilities: ["godot:4.4.x:headless", "godot:4.4.x:web"],
      licenseCapabilities: [],
    },
  };
}

/** `godot --version` is slow-ish; re-probe at most every few minutes. */
export class CachedEngineBuildDiscovery {
  private last: { at: number; value: EngineBuildDiscovery } | null = null;
  private inFlight: Promise<EngineBuildDiscovery> | null = null;

  constructor(
    private readonly discover: () => Promise<EngineBuildDiscovery> = () => discoverEngineBuildCapabilities(),
    private readonly ttlMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Latest result without probing; null before the first probe finishes. */
  peek(): EngineBuildDiscovery | null {
    return this.last?.value ?? null;
  }

  async get(): Promise<EngineBuildDiscovery> {
    if (this.last && this.now() - this.last.at < this.ttlMs) return this.last.value;
    if (!this.inFlight) {
      this.inFlight = this.discover()
        .catch((err): EngineBuildDiscovery => ({
          advertisement: null,
          godotBin: null,
          issues: [{ code: "probe_failed", message: err instanceof Error ? err.message : String(err) }],
        }))
        .then((value) => {
          this.last = { at: this.now(), value };
          return value;
        })
        .finally(() => {
          this.inFlight = null;
        });
    }
    return this.inFlight;
  }
}
