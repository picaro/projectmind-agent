import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  discoverEngineBuildCapabilities,
  GODOT_PINNED_VERSION,
  godotWebTemplatePath,
} from "./engine-build-capabilities.js";
import {
  collectExportFiles,
  createMcpEngineBuildApi,
  processRunner,
  validateGodotLayout,
  type EngineBuildRunRef,
  type McpCall,
} from "./engine-build-runner.js";
import { sandboxArgv, sandboxEnv } from "./engine-build-sandbox.js";
import { runGit } from "./git-publish.js";

const execFileAsync = promisify(execFile);
const EXPORT_TIMEOUT_MS = 15 * 60_000;
const WEB_OUTPUT = "build/web/index.html";
const BUILD_HOME = ".godot/projectmind-build";

export type LocalEngineBuildProgress = {
  stage: "preparing" | "import" | "export" | "checksum" | "succeeded" | "failed" | "canceled";
  percent: number;
};

function skipSourcePath(relative: string): boolean {
  return (
    !relative ||
    relative === "build" ||
    relative.startsWith("build/") ||
    relative.startsWith(".godot/") ||
    relative.endsWith(".import")
  );
}

async function sourceFingerprint(root: string): Promise<string> {
  const head = await runGit(root, ["rev-parse", "HEAD"]);
  const status = await runGit(root, ["status", "--porcelain=v1", "-z", "-uall"]);
  const hash = createHash("sha256");
  hash.update(head.stdout);
  const parts = status.stdout.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const relative = entry.slice(3);
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") i += 1;
    if (skipSourcePath(relative)) continue;
    hash.update(entry.slice(0, 3));
    hash.update(relative);
    try {
      const { stdout } = await execFileAsync("git", ["hash-object", "--", relative], {
        cwd: root,
        encoding: "utf8",
      });
      hash.update(String(stdout).trim());
    } catch {
      hash.update("missing");
    }
  }
  return hash.digest("hex");
}

async function installSandboxedTemplate(home: string): Promise<void> {
  const source = godotWebTemplatePath(os.homedir());
  const destination = godotWebTemplatePath(home);
  try {
    await fs.access(source);
  } catch {
    throw new Error("User setup required: install Godot 4.4.1 and export templates");
  }
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
}

async function runGodot(argv: string[], root: string, signal: AbortSignal): Promise<void> {
  const home = path.join(root, BUILD_HOME, "home");
  const tmp = path.join(root, BUILD_HOME, "tmp");
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(tmp, { recursive: true });
  await installSandboxedTemplate(home);
  const command = process.platform === "darwin" ? sandboxArgv(argv, root) : argv;
  const env = sandboxEnv(
    Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
    ),
    home,
    tmp,
  );
  const result = await processRunner()(command, {
    cwd: root,
    env,
    timeoutMs: EXPORT_TIMEOUT_MS,
    signal,
  });
  if (signal.aborted) throw new Error("Local export canceled");
  if (result.exitCode !== 0) throw new Error("Local export failed");
}

async function writeManifest(root: string): Promise<{ files: number; sha256: string }> {
  const collected = collectExportFiles(root, path.join(root, "build", "web"));
  if (!("files" in collected)) throw new Error(collected.message);
  const hash = createHash("sha256");
  for (const file of collected.files) hash.update(file.name + file.sha256);
  await fs.writeFile(
    path.join(root, "build", "web", "manifest.json"),
    JSON.stringify(
      {
        engine: "GODOT",
        engineVersion: GODOT_PINNED_VERSION,
        target: "WEB",
        entrypoint: WEB_OUTPUT,
        files: collected.files.map((file) => ({
          path: file.name,
          bytes: file.byteLength,
          sha256: file.sha256,
        })),
      },
      null,
      2,
    ),
  );
  return { files: collected.files.length, sha256: hash.digest("hex") };
}

async function resolveGodotBin(godotBin?: string | null): Promise<string> {
  if (godotBin) return godotBin;
  const discovery = await discoverEngineBuildCapabilities();
  if (!discovery.godotBin) throw new Error("User setup required: install Godot 4.4.1 and export templates");
  return discovery.godotBin;
}

/** Member-owned local export. Native approval is required; artifacts stay on disk. */
export async function runLocalGodotWebExport(input: {
  root: string;
  authorize: () => Promise<void>;
  approve: () => Promise<boolean>;
  progress?: (event: LocalEngineBuildProgress) => Promise<void> | void;
  signal: AbortSignal;
  godotBin?: string | null;
}): Promise<{ files: number; sha256: string }> {
  await input.authorize();
  if (!(await input.approve())) throw new Error("Native approval required");
  await input.authorize();
  const layout = validateGodotLayout(input.root);
  if (layout) throw new Error(layout);
  await input.progress?.({ stage: "preparing", percent: 5 });
  const godotBin = await resolveGodotBin(input.godotBin);
  const before = await sourceFingerprint(input.root);
  const outputDir = path.join(input.root, "build", "web");
  await fs.mkdir(outputDir, { recursive: true });
  const outputStat = await fs.lstat(outputDir);
  if (outputStat.isSymbolicLink()) throw new Error("Local export failed");
  await input.progress?.({ stage: "import", percent: 20 });
  await runGodot([godotBin, "--headless", "--path", input.root, "--import"], input.root, input.signal);
  await input.progress?.({ stage: "export", percent: 60 });
  await runGodot(
    [godotBin, "--headless", "--path", input.root, "--export-release", "Web", WEB_OUTPUT],
    input.root,
    input.signal,
  );
  await input.progress?.({ stage: "checksum", percent: 85 });
  const after = await sourceFingerprint(input.root);
  if (after !== before) throw new Error("Source changed during export; retry from a stable revision");
  const manifest = await writeManifest(input.root);
  await input.progress?.({ stage: "succeeded", percent: 100 });
  return manifest;
}

function assertLocalGodotRun(run: EngineBuildRunRef, projectId: string): void {
  if (run.projectId !== projectId) throw new Error("Studio session is bound to a different project");
  if (run.engine.toUpperCase() !== "GODOT") throw new Error("Unsupported local export target");
  if (run.target.toUpperCase() !== "WEB") throw new Error("Unsupported local export target");
  if (run.engineVersion && !run.engineVersion.startsWith("4.4"))
    throw new Error("Local exports support verified Godot 4.4.x only");
}

/** Claim an already assigned local engine-build run and export the paired project. */
export async function runClaimedLocalEngineBuild(input: {
  call: McpCall;
  agentKey: string;
  workerId: string | null;
  projectId: string;
  root: string;
  authorize: () => Promise<void>;
  approve: () => Promise<boolean>;
  signal: AbortSignal;
}): Promise<"idle" | "succeeded" | "failed"> {
  if (!input.workerId) return "idle";
  const api = createMcpEngineBuildApi({
    call: input.call,
    agentKey: input.agentKey,
    workerId: () => input.workerId,
  });
  const run = await api.claim();
  if (!run) return "idle";
  try {
    assertLocalGodotRun(run, input.projectId);
  } catch (error) {
    await api.fail(run, "wrong_project", error instanceof Error ? error.message : "Local export refused");
    return "failed";
  }
  await api.start(run);
  const cancel = new AbortController();
  const signal = AbortSignal.any([input.signal, cancel.signal]);
  try {
    await runLocalGodotWebExport({
      root: input.root,
      authorize: input.authorize,
      approve: input.approve,
      progress: async (event) => {
        const status = await api.log(run, "system", `${event.stage} ${event.percent}%`);
        if (!status.active) {
          cancel.abort();
          throw new Error("Local export canceled");
        }
      },
      signal,
    });
    const collected = collectExportFiles(input.root, path.join(input.root, "build", "web"));
    if (!("files" in collected)) throw new Error(collected.message);
    for (const file of collected.files) {
      await api.artifact(run, file, await api.upload(run, file));
    }
    await api.complete(run);
    return "succeeded";
  } catch (error) {
    await api.fail(
      run,
      signal.aborted ? "canceled" : "local_export_failed",
      error instanceof Error ? error.message : "Local export failed",
    );
    return "failed";
  }
}
