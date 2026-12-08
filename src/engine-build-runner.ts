/**
 * Engine build runs (control-plane protocol `engine_build_runs` 1.0), agent side.
 *
 * Claims queued Godot Web builds assigned to this computer, fetches the run's
 * commit from the project's ProjectMind git repository with a short-lived read
 * credential (the same GIT_CONFIG_* credential injection coding jobs use),
 * builds it with the operator-installed headless Godot, streams each stage's
 * output as run logs, records the export files (name, size, sha256, content
 * type) and completes or fails the run.
 *
 * Artifact bytes are not uploaded yet: the control plane has no upload action,
 * so the export stays here until the work dir is removed at the end of the run.
 *
 * Reference: `packages/worker-daemon/src/engine-build-runner.ts` and
 * `godot-engine-build.ts` in the imemory repo (cloud worker daemon).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildChildEnv,
  spawnProcessGroup,
  terminateProcessGroup,
  type SpawnProcess,
} from "./continuous-test-process.js";
import {
  assertPathInsideManagedRoot,
  gitEnvWithCredentials,
  resolveManagedRoot,
  type GitCredentials,
} from "./managed-workspace.js";
import { redactSecrets } from "./redact.js";
import type { CachedEngineBuildDiscovery } from "./engine-build-capabilities.js";

export const ENGINE_BUILD_TOOLS = {
  claimNextEngineBuildRun: "claimNextEngineBuildRun",
  startEngineBuildRun: "startEngineBuildRun",
  appendEngineBuildRunLog: "appendEngineBuildRunLog",
  recordEngineBuildRunArtifact: "recordEngineBuildRunArtifact",
  completeEngineBuildRun: "completeEngineBuildRun",
  failEngineBuildRun: "failEngineBuildRun",
} as const;

export const GODOT_WEB_PRESET = "Web";
export const GODOT_WEB_OUTPUT = "build/web/index.html";
const LOG_CHUNK_MAX_CHARS = 30_000;
const MAX_RECORDED_ARTIFACTS = 40;
const GIT_TIMEOUT_MS = 3 * 60_000;
const GODOT_STAGE_TIMEOUT_MS = 15 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i;

export type McpCall = <T>(name: string, args: Record<string, unknown>) => Promise<T>;

export type EngineBuildRunRef = {
  id: string;
  projectId: string;
  engine: string;
  engineVersion: string | null;
  target: string;
  commitSha: string | null;
  status?: string;
};

export type LogStream = "stdout" | "stderr" | "system";

export type GitSource = { cloneUrl: string; credentials: GitCredentials | null };

export type EngineBuildApi = {
  claim(): Promise<EngineBuildRunRef | null>;
  start(run: EngineBuildRunRef): Promise<void>;
  gitSource(run: EngineBuildRunRef): Promise<GitSource>;
  log(run: EngineBuildRunRef, stream: LogStream, body: string): Promise<void>;
  artifact(run: EngineBuildRunRef, file: ExportFile): Promise<void>;
  complete(run: EngineBuildRunRef): Promise<void>;
  fail(run: EngineBuildRunRef, errorCode: string, errorMessage: string): Promise<void>;
};

/** A control-plane call failed: the run's state is unknown, so stop working on it. */
export class EngineBuildApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineBuildApiError";
  }
}

async function apiCall<T>(call: McpCall, name: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await call<T>(name, args);
  } catch (err) {
    throw new EngineBuildApiError(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

type ClaimResponse = {
  enabled?: boolean;
  schemaReady?: boolean;
  run?: EngineBuildRunRef | null;
};

type ProjectListResponse = {
  projects?: Array<{ id?: string; slug?: string }>;
  nextCursor?: string | null;
};

type GitCredentialsResponse = {
  projectId?: string;
  cloneUrl?: string | null;
  username?: string;
  token?: string;
};

/** The project's slug, which the git-credential tool takes instead of an id. */
async function projectSlugFor(call: McpCall, projectId: string): Promise<string | null> {
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const res = await apiCall<ProjectListResponse>(call, "listProjects", {
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });
    const match = res.projects?.find((p) => p.id === projectId);
    if (match?.slug) return match.slug;
    if (!res.nextCursor) return null;
    cursor = res.nextCursor;
  }
  return null;
}

/** Agent-key protocol over MCP. `workerId` is this agent's `project_agents.id`. */
export function createMcpEngineBuildApi(input: {
  call: McpCall;
  agentKey: string;
  workerId: () => string | null;
}): EngineBuildApi {
  const { call, agentKey } = input;
  const worker = () => {
    const id = input.workerId();
    if (!id) throw new EngineBuildApiError("No agent id yet (heartbeat has not returned one)");
    return { workerKind: "local" as const, workerId: id };
  };
  const ref = (run: EngineBuildRunRef) => ({ agentKey, projectId: run.projectId, runId: run.id });
  return {
    async claim() {
      const res = await apiCall<ClaimResponse>(call, ENGINE_BUILD_TOOLS.claimNextEngineBuildRun, {
        agentKey,
        ...worker(),
      });
      if (res.enabled === false || res.schemaReady === false) return null;
      const run = res.run ?? null;
      // A run canceled before we claimed it comes back already finished.
      if (!run || (run.status && run.status !== "preparing")) return null;
      return run;
    },
    async start(run) {
      await apiCall(call, ENGINE_BUILD_TOOLS.startEngineBuildRun, { ...ref(run), ...worker() });
    },
    async gitSource(run) {
      const slug = await projectSlugFor(call, run.projectId);
      const res = await apiCall<GitCredentialsResponse>(call, "getProjectGitCredentials", {
        scope: "read",
        ...(slug ? { projectSlug: slug } : {}),
      });
      if (res.projectId && res.projectId !== run.projectId) {
        throw new Error("The API key cannot read this project's repository");
      }
      if (!res.cloneUrl) throw new Error("The project has no ProjectMind git repository");
      return {
        cloneUrl: res.cloneUrl,
        credentials: res.token ? { username: res.username ?? "x-access-token", token: res.token } : null,
      };
    },
    async log(run, stream, body) {
      await apiCall(call, ENGINE_BUILD_TOOLS.appendEngineBuildRunLog, { ...ref(run), stream, body });
    },
    async artifact(run, file) {
      await apiCall(call, ENGINE_BUILD_TOOLS.recordEngineBuildRunArtifact, {
        ...ref(run),
        name: file.name,
        contentType: file.contentType,
        byteLength: file.byteLength,
        sha256: file.sha256,
        storageKey: null,
      });
    },
    async complete(run) {
      await apiCall(call, ENGINE_BUILD_TOOLS.completeEngineBuildRun, { ...ref(run), ...worker() });
    },
    async fail(run, errorCode, errorMessage) {
      await apiCall(call, ENGINE_BUILD_TOOLS.failEngineBuildRun, {
        ...ref(run),
        ...worker(),
        errorCode: errorCode.slice(0, 80),
        errorMessage: errorMessage.slice(0, 4000) || "Build failed.",
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export type CommandResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };

export type RunCommand = (
  argv: string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs: number },
) => Promise<CommandResult>;

/** Process-group spawn so a hung Godot (and anything it started) dies on timeout. */
export function processRunner(spawn: SpawnProcess = spawnProcessGroup): RunCommand {
  return async (argv, options) => {
    const proc = spawn(argv, { cwd: options.cwd, env: options.env });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessGroup(proc, 5_000);
    }, options.timeoutMs);
    try {
      const exit = await proc.exited;
      return {
        exitCode: exit.code ?? (exit.signal ? 128 : 127),
        stdout: proc.stdoutTail(),
        stderr: proc.stderrTail(),
        timedOut,
      };
    } finally {
      clearTimeout(timer);
      if (!proc.hasExited()) proc.killGroup("SIGKILL");
    }
  };
}

// ---------------------------------------------------------------------------
// Source safety
// ---------------------------------------------------------------------------

/** Why a repository path is refused, or null when it is a plain path inside the tree. */
export function unsafeSourcePathReason(file: string): string | null {
  if (!file) return "empty path";
  if (file.includes("\\")) return "backslash in path";
  if (file.startsWith("/") || /^[A-Za-z]:/.test(file)) return "absolute path";
  const parts = file.split("/");
  if (parts.some((part) => part === "..")) return "parent directory segment";
  if (parts.some((part) => part.toLowerCase() === ".git")) return ".git segment";
  return null;
}

/**
 * Scan `git ls-tree -r -z --full-tree` output. Symlinks are refused outright: a
 * committed `build/web -> /somewhere` would make Godot export outside the work dir.
 */
export function findUnsafeSourceEntries(lsTreeZ: string): string[] {
  const problems: string[] = [];
  for (const record of lsTreeZ.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    const reason = unsafeSourcePathReason(file);
    if (reason) problems.push(`${file}: ${reason}`);
    else if (mode === "120000") problems.push(`${file}: symbolic link`);
    else if (mode === "160000") problems.push(`${file}: submodule`);
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Godot Web pipeline
// ---------------------------------------------------------------------------

export type GodotStage =
  | "validate_layout"
  | "headless_import"
  | "headless_smoke"
  | "web_export"
  | "web_smoke";

export type StageResult = {
  stage: GodotStage;
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Short human cause when the stage failed. */
  problem: string | null;
};

const SCRIPT_ERROR = /SCRIPT ERROR|Parse Error:|Failed to load script|Failed loading resource/;
const MISSING_TEMPLATE = /No export template found|export template.*(?:not found|missing)/i;

function firstMatchingLine(text: string, pattern: RegExp): string | null {
  return text.split("\n").find((line) => pattern.test(line))?.trim().slice(0, 350) ?? null;
}

/** project.godot at the root, and a Web preset Godot can export with. */
export function validateGodotLayout(dir: string): string | null {
  if (!fs.existsSync(path.join(dir, "project.godot"))) return "project.godot is missing at the repository root.";
  let presets: string;
  try {
    presets = fs.readFileSync(path.join(dir, "export_presets.cfg"), "utf8");
  } catch {
    return "export_presets.cfg is missing; add a Web export preset.";
  }
  const hasWeb = presets
    .split(/^\[preset\.\d+\]\s*$/m)
    .some((section) => /^name="Web"\s*$/m.test(section) && /^platform="Web"\s*$/m.test(section));
  return hasWeb ? null : `export_presets.cfg has no preset named "${GODOT_WEB_PRESET}" for the Web platform.`;
}

/** index.html plus the loader, .wasm and .pck a Godot Web export always has. */
export function smokeCheckWebExport(webDir: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(webDir);
  } catch {
    return "build/web was not created.";
  }
  if (!names.includes("index.html")) return "build/web/index.html is missing.";
  const html = fs.readFileSync(path.join(webDir, "index.html"), "utf8");
  if (!/<html/i.test(html)) return "build/web/index.html does not look like HTML.";
  const hasLoader = names.includes("index.js");
  const hasWasm = names.some((n) => /\.wasm$/i.test(n));
  const hasPck = names.some((n) => /\.pck$/i.test(n));
  if (!hasLoader || !hasWasm || !hasPck) {
    return "The Web export is missing the Godot loader (index.js), .wasm or .pck.";
  }
  return null;
}

export async function runGodotWebPipeline(input: {
  dir: string;
  godotBin: string;
  run: RunCommand;
  env: Record<string, string>;
  /** Called after each stage, so its output reaches the run log right away. */
  onStage: (result: StageResult) => Promise<void>;
  timeoutMs?: number;
}): Promise<{ ok: true } | { ok: false; failed: StageResult }> {
  const { dir, godotBin } = input;
  const timeoutMs = input.timeoutMs ?? GODOT_STAGE_TIMEOUT_MS;
  const finish = async (result: StageResult) => {
    await input.onStage(result);
    return result;
  };

  const layoutProblem = validateGodotLayout(dir);
  const layout = await finish({
    stage: "validate_layout",
    ok: !layoutProblem,
    exitCode: layoutProblem ? 1 : 0,
    stdout: layoutProblem ? "" : "layout ok",
    stderr: layoutProblem ?? "",
    problem: layoutProblem,
  });
  if (!layout.ok) return { ok: false, failed: layout };

  const godotStage = async (stage: GodotStage, args: string[]): Promise<StageResult> => {
    const res = await input.run([godotBin, "--headless", "--path", dir, ...args], {
      cwd: dir,
      env: input.env,
      timeoutMs,
    });
    const output = `${res.stdout}\n${res.stderr}`;
    let problem: string | null = null;
    if (res.timedOut) problem = `timed out after ${Math.round(timeoutMs / 1000)}s`;
    else if (res.exitCode !== 0) problem = `exited ${res.exitCode}`;
    const scriptError = firstMatchingLine(output, SCRIPT_ERROR);
    const templateError = firstMatchingLine(output, MISSING_TEMPLATE);
    if (templateError) problem = `${templateError} (install the Godot ${GODOT_WEB_PRESET} export templates)`;
    else if (scriptError) problem = problem ? `${problem}: ${scriptError}` : scriptError;
    return finish({ stage, ok: !problem, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr, problem });
  };

  const imported = await godotStage("headless_import", ["--import"]);
  if (!imported.ok) return { ok: false, failed: imported };
  const smoke = await godotStage("headless_smoke", ["--quit-after", "1"]);
  if (!smoke.ok) return { ok: false, failed: smoke };

  // Godot does not create the export destination directory.
  fs.mkdirSync(path.join(dir, path.dirname(GODOT_WEB_OUTPUT)), { recursive: true });
  const exported = await godotStage("web_export", ["--export-release", GODOT_WEB_PRESET, GODOT_WEB_OUTPUT]);
  if (!exported.ok) return { ok: false, failed: exported };

  const smokeProblem = smokeCheckWebExport(path.join(dir, path.dirname(GODOT_WEB_OUTPUT)));
  const webSmoke = await finish({
    stage: "web_smoke",
    ok: !smokeProblem,
    exitCode: smokeProblem ? 1 : 0,
    stdout: smokeProblem ? "" : "web export ok",
    stderr: smokeProblem ?? "",
    problem: smokeProblem,
  });
  return webSmoke.ok ? { ok: true } : { ok: false, failed: webSmoke };
}

// ---------------------------------------------------------------------------
// Export files
// ---------------------------------------------------------------------------

export type ExportFile = { name: string; byteLength: number; sha256: string; contentType: string | null };

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".wasm": "application/wasm",
  ".pck": "application/octet-stream",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

/** Regular files under `webDir` only; symlinks are skipped so nothing outside is hashed. */
export function listExportFiles(webDir: string): ExportFile[] {
  const out: ExportFile[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const bytes = fs.readFileSync(full);
      out.push({
        name: path.relative(webDir, full).split(path.sep).join("/"),
        byteLength: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        contentType: CONTENT_TYPES[path.extname(entry.name).toLowerCase()] ?? null,
      });
    }
  };
  walk(webDir);
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

export type ExecuteDeps = {
  api: EngineBuildApi;
  godotBin: string | null;
  workRoot: string;
  run: RunCommand;
  agentEnv: NodeJS.ProcessEnv;
  log: (message: string) => void;
};

export type RunOutcome = { status: "succeeded" | "failed"; errorCode: string | null };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tail(text: string, lines = 5): string {
  return text.trim().split("\n").slice(-lines).join(" ").slice(0, 600);
}

function toStringEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === "string") out[key] = value;
  return out;
}

/**
 * Build one claimed run end to end. Build problems are reported with `fail`;
 * throws only an EngineBuildApiError (control plane unreachable or refused).
 * The work dir is always removed.
 */
export async function executeEngineBuildRun(
  runRef: EngineBuildRunRef,
  deps: ExecuteDeps,
): Promise<RunOutcome> {
  const { api } = deps;
  const secrets: string[] = [];
  const redact = (text: string) => redactSecrets(text, secrets);
  const log = async (stream: LogStream, text: string) => {
    const clean = redact(text).trim();
    for (let i = 0; i < clean.length; i += LOG_CHUNK_MAX_CHARS) {
      await api.log(runRef, stream, clean.slice(i, i + LOG_CHUNK_MAX_CHARS));
    }
  };
  const fail = async (code: string, message: string): Promise<RunOutcome> => {
    const clean = redact(message);
    deps.log(`[engine-build ${runRef.id.slice(0, 8)}] failed (${code}): ${clean}`);
    await log("system", clean).catch(() => undefined);
    await api.fail(runRef, code, clean);
    return { status: "failed", errorCode: code };
  };

  if (runRef.engine !== "GODOT" || runRef.target !== "WEB") {
    return fail("unsupported", `This agent builds Godot Web only, not ${runRef.engine} ${runRef.target}.`);
  }
  if (!UUID.test(runRef.id)) return fail("worker_error", "The run id is not a UUID.");
  if (!deps.godotBin) {
    return fail("engine_unavailable", "Godot 4.4.1 with Web export templates is no longer available on this computer.");
  }
  const contained = assertPathInsideManagedRoot(
    path.join(deps.workRoot, ".pm-engine-builds", runRef.id),
    deps.workRoot,
  );
  if (!contained.ok) return fail("worker_error", `Work dir refused: ${contained.reason}`);
  const dir = contained.path;

  await api.start(runRef);
  const childEnv = buildChildEnv({ agentEnv: deps.agentEnv, tmpDir: path.join(dir, ".tmp") });
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, ".tmp"), { recursive: true });

    const sourceProblem = await fetchSource(runRef, dir, childEnv, deps, secrets, log);
    if (sourceProblem) return fail(sourceProblem.code, sourceProblem.message);

    await log("system", `Building commit ${runRef.commitSha!.slice(0, 12)} with Godot (${GODOT_WEB_PRESET} preset).`);
    const result = await runGodotWebPipeline({
      dir,
      godotBin: deps.godotBin,
      run: deps.run,
      env: childEnv,
      onStage: async (stage) => {
        await log("system", `Stage ${stage.stage}: ${stage.ok ? "ok" : "failed"} (exit ${stage.exitCode})`);
        await log("stdout", stage.stdout);
        await log("stderr", stage.stderr);
      },
    });
    if (!result.ok) {
      return fail(`stage_${result.failed.stage}`, `Godot ${result.failed.stage} failed: ${result.failed.problem}`);
    }

    const files = listExportFiles(path.join(dir, path.dirname(GODOT_WEB_OUTPUT)));
    if (files.length === 0) return fail("no_artifacts", "The Godot export produced no files.");
    // index.html first: the control plane publishes the preview from it.
    const ordered = [...files.filter((f) => f.name === "index.html"), ...files.filter((f) => f.name !== "index.html")];
    for (const file of ordered.slice(0, MAX_RECORDED_ARTIFACTS)) await api.artifact(runRef, file);
    await log("system", `Recorded ${Math.min(files.length, MAX_RECORDED_ARTIFACTS)} export file(s).`);
    await api.complete(runRef);
    deps.log(`[engine-build ${runRef.id.slice(0, 8)}] succeeded (${files.length} files)`);
    return { status: "succeeded", errorCode: null };
  } catch (err) {
    if (err instanceof EngineBuildApiError) throw err;
    return fail("worker_error", `The build agent hit an error: ${errorText(err)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Check out exactly `commitSha` into `dir`. Fetches the commit directly, then
 * falls back to fetching all branches (some servers refuse fetch-by-SHA).
 */
async function fetchSource(
  runRef: EngineBuildRunRef,
  dir: string,
  childEnv: Record<string, string>,
  deps: ExecuteDeps,
  secrets: string[],
  log: (stream: LogStream, text: string) => Promise<void>,
): Promise<{ code: string; message: string } | null> {
  const sha = runRef.commitSha?.trim() ?? "";
  if (!COMMIT_SHA.test(sha)) {
    return { code: "source_unavailable", message: "The run has no valid commit to build." };
  }
  let source: GitSource;
  try {
    source = await deps.api.gitSource(runRef);
  } catch (err) {
    return { code: "source_unavailable", message: `Could not get repository access: ${errorText(err)}` };
  }
  if (source.credentials?.token) secrets.push(source.credentials.token);
  if (!/^https:\/\//i.test(source.cloneUrl)) {
    return { code: "source_unavailable", message: "The repository clone URL is not HTTPS." };
  }
  const env = toStringEnv(gitEnvWithCredentials(source.credentials, childEnv));
  const git = (args: string[]) => deps.run(["git", ...args], { cwd: dir, env, timeoutMs: GIT_TIMEOUT_MS });

  await log("system", `Fetching commit ${sha.slice(0, 12)} from the project repository.`);
  const init = await git(["init", "-q"]);
  if (init.exitCode !== 0) return { code: "worker_error", message: `git init failed: ${tail(init.stderr)}` };
  // The URL is argv, not config: nothing about the remote is left in .git/config.
  let fetched = await git(["fetch", "--quiet", "--no-tags", "--depth", "1", source.cloneUrl, sha]);
  if (fetched.exitCode !== 0) {
    fetched = await git(["fetch", "--quiet", "--no-tags", source.cloneUrl, "+refs/heads/*:refs/remotes/origin/*"]);
  }
  if (fetched.exitCode !== 0) {
    return { code: "source_unavailable", message: `git fetch failed: ${tail(fetched.stderr || fetched.stdout)}` };
  }
  const resolved = await git(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
  const commit = resolved.stdout.trim();
  if (resolved.exitCode !== 0 || !commit) {
    return { code: "source_unavailable", message: `Commit ${sha.slice(0, 12)} is not in the repository.` };
  }
  const tree = await git(["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (tree.exitCode !== 0) return { code: "source_unavailable", message: `git ls-tree failed: ${tail(tree.stderr)}` };
  const unsafe = findUnsafeSourceEntries(tree.stdout);
  if (unsafe.length > 0) {
    return { code: "unsafe_source", message: `Refused to build: ${unsafe.slice(0, 5).join("; ")}` };
  }
  const checkout = await git(["-c", "core.symlinks=false", "checkout", "-q", "--detach", commit]);
  if (checkout.exitCode !== 0) {
    return { code: "source_unavailable", message: `git checkout failed: ${tail(checkout.stderr)}` };
  }
  // The export must not pick up git metadata, and nothing below needs it.
  fs.rmSync(path.join(dir, ".git"), { recursive: true, force: true });
  return null;
}

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

export function engineBuildsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.IMEMORY_ENGINE_BUILDS?.trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off";
}

/**
 * Claims at most one build at a time, and only when the caller says the agent
 * is idle; claims are throttled to `claimIntervalMs` so an empty queue costs
 * one call per interval, not one per main-loop tick.
 */
export class EngineBuildCoordinator {
  private running = false;
  private lastClaimAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly options: {
      api: EngineBuildApi;
      discovery: Pick<CachedEngineBuildDiscovery, "get">;
      hasWorkerId: () => boolean;
      enabled: boolean;
      claimIntervalMs: number;
      workRoot?: string;
      run?: RunCommand;
      agentEnv?: NodeJS.ProcessEnv;
      now?: () => number;
      log?: (message: string) => void;
    },
  ) {}

  get enabled(): boolean {
    return this.options.enabled;
  }

  isRunning(): boolean {
    return this.running;
  }

  /** Returns null when nothing was claimed; never throws. */
  async maybeClaimAndRun(): Promise<RunOutcome | null> {
    if (!this.options.enabled || this.running || !this.options.hasWorkerId()) return null;
    const now = (this.options.now ?? Date.now)();
    if (now - this.lastClaimAt < this.options.claimIntervalMs) return null;
    this.running = true;
    const log = this.options.log ?? ((message: string) => console.log(message));
    try {
      const discovered = await this.options.discovery.get();
      // Never claim what this computer did not advertise.
      if (!discovered.advertisement || !discovered.godotBin) return null;
      this.lastClaimAt = now;
      const run = await this.options.api.claim();
      if (!run) return null;
      log(`Engine build ${run.id} claimed (${run.engine} ${run.target} @ ${run.commitSha?.slice(0, 12) ?? "?"})`);
      return await executeEngineBuildRun(run, {
        api: this.options.api,
        godotBin: discovered.godotBin,
        workRoot: this.options.workRoot ?? resolveManagedRoot(),
        run: this.options.run ?? processRunner(),
        agentEnv: this.options.agentEnv ?? process.env,
        log,
      });
    } catch (err) {
      log(`Engine build loop error: ${errorText(err)}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
