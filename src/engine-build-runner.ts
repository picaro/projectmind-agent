/**
 * Engine build runs (control-plane protocol `engine_build_runs` 1.0), agent side.
 *
 * Claims queued Godot Web builds assigned to this computer, fetches the run's
 * commit from the project's ProjectMind git repository with a short-lived read
 * credential (the same GIT_CONFIG_* credential injection coding jobs use),
 * builds it with the operator-installed headless Godot inside a sandbox (see
 * engine-build-sandbox), streams each stage's output as run logs, uploads and
 * records the export files and completes or fails the run.
 *
 * Off unless the operator sets IMEMORY_ENGINE_BUILDS=1.
 *
 * Reference: `packages/worker-daemon/src/engine-build-runner.ts` and
 * `godot-engine-build.ts` in the imemory repo (cloud worker daemon).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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
import { godotWebTemplatePath, type CachedEngineBuildDiscovery } from "./engine-build-capabilities.js";
import { readBuildFile, sandboxArgv, sandboxEnv } from "./engine-build-sandbox.js";

export const ENGINE_BUILD_TOOLS = {
  claimNextEngineBuildRun: "claimNextEngineBuildRun",
  startEngineBuildRun: "startEngineBuildRun",
  appendEngineBuildRunLog: "appendEngineBuildRunLog",
  createEngineBuildRunUpload: "createEngineBuildRunUpload",
  recordEngineBuildRunArtifact: "recordEngineBuildRunArtifact",
  completeEngineBuildRun: "completeEngineBuildRun",
  failEngineBuildRun: "failEngineBuildRun",
} as const;

export const GODOT_WEB_PRESET = "Web";
export const GODOT_WEB_OUTPUT = "build/web/index.html";
/** Per stdout/stderr per stage. The server keeps 16,000 characters of a chunk and 256 KB of a run. */
const LOG_STREAM_MAX_CHARS = 15_000;
/** The server's ceiling on files per run. */
const MAX_RECORDED_ARTIFACTS = 20;
const MAX_EXPORT_FILE_BYTES = 100 * 1024 * 1024;
const MAX_EXPORT_TOTAL_BYTES = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 3 * 60_000;
const GODOT_STAGE_TIMEOUT_MS = 15 * 60_000;
/** Just inside the server's 30 minute ceiling for a whole run. */
const RUN_TIMEOUT_MS = 28 * 60_000;
/** How often a long stage reports in, which is also how a cancel is noticed. */
const STATUS_CHECK_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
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
  /** `active` is false once the run was canceled or finished elsewhere. */
  log(run: EngineBuildRunRef, stream: LogStream, body: string): Promise<{ active: boolean }>;
  /** Uploads the bytes and returns the storage key to record them under. */
  upload(run: EngineBuildRunRef, file: ExportFile): Promise<string>;
  artifact(run: EngineBuildRunRef, file: ExportFile, storageKey: string): Promise<void>;
  complete(run: EngineBuildRunRef): Promise<void>;
  fail(run: EngineBuildRunRef, errorCode: string, errorMessage: string): Promise<void>;
};

/** A control-plane call failed. */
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
  fetch?: typeof fetch;
}): EngineBuildApi {
  const { call, agentKey } = input;
  const doFetch = input.fetch ?? fetch;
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
      const res = await apiCall<{ run?: { status?: string } } | undefined>(
        call,
        ENGINE_BUILD_TOOLS.appendEngineBuildRunLog,
        { ...ref(run), stream, body },
      );
      const status = res?.run?.status;
      return { active: !status || status === "preparing" || status === "running" };
    },
    async upload(run, file) {
      const target = await apiCall<{ storageKey?: string; signedUrl?: string }>(
        call,
        ENGINE_BUILD_TOOLS.createEngineBuildRunUpload,
        { ...ref(run), name: file.name, byteLength: file.byteLength },
      );
      if (!target.storageKey || !/^https:\/\//i.test(target.signedUrl ?? "")) {
        throw new EngineBuildApiError(`No HTTPS upload URL for ${file.name}`);
      }
      const response = await doFetch(target.signedUrl!, {
        method: "PUT",
        headers: { "content-type": file.contentType ?? "application/octet-stream", "x-upsert": "true" },
        body: new Uint8Array(file.bytes),
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
      });
      // The signed URL is a credential: keep it out of the message.
      if (!response.ok) throw new EngineBuildApiError(`Uploading ${file.name} failed: HTTP ${response.status}`);
      return target.storageKey;
    },
    async artifact(run, file, storageKey) {
      await apiCall(call, ENGINE_BUILD_TOOLS.recordEngineBuildRunArtifact, {
        ...ref(run),
        name: file.name,
        contentType: file.contentType,
        byteLength: file.byteLength,
        sha256: file.sha256,
        storageKey,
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
  options: { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal },
) => Promise<CommandResult>;

/** Process-group spawn so a hung Godot (and anything it started) dies on timeout or abort. */
export function processRunner(spawn: SpawnProcess = spawnProcessGroup): RunCommand {
  return async (argv, options) => {
    const proc = spawn(argv, { cwd: options.cwd, env: options.env });
    let timedOut = false;
    let gaveUp!: (exit: null) => void;
    // Resolves even if something keeps the output pipes open after the kill.
    const killed = new Promise<null>((resolve) => (gaveUp = resolve));
    const kill = () => void terminateProcessGroup(proc, 5_000).then(() => gaveUp(null));
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", kill, { once: true });
    if (options.signal?.aborted) kill();
    try {
      const exit = await Promise.race([proc.exited, killed]);
      return {
        exitCode: exit?.code ?? (!exit || exit.signal ? 128 : 127),
        stdout: proc.stdoutTail(),
        stderr: proc.stderrTail(),
        timedOut,
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      // Also after a normal exit: nothing the build left in the group survives it.
      proc.killGroup("SIGKILL");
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
export function smokeCheckWebExport(root: string, webDir: string): string | null {
  let names: string[];
  try {
    names = fs.readdirSync(webDir);
  } catch {
    return "build/web was not created.";
  }
  if (!names.includes("index.html")) return "build/web/index.html is missing.";
  const html = readBuildFile(root, path.join(webDir, "index.html"), MAX_EXPORT_FILE_BYTES)?.toString("utf8");
  if (!html || !/<html/i.test(html)) return "build/web/index.html does not look like HTML.";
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

  const smokeProblem = smokeCheckWebExport(dir, path.join(dir, path.dirname(GODOT_WEB_OUTPUT)));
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

export type ExportFile = {
  name: string;
  byteLength: number;
  sha256: string;
  contentType: string | null;
  /** Read once, so what is uploaded is what was hashed. */
  bytes: Buffer;
};

export type ExportCollection = { files: ExportFile[] } | { code: string; message: string };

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

/**
 * The files of the export under `webDir`, index.html first. The build could have
 * written anything there, so only plain files inside `root` are read.
 */
export function collectExportFiles(root: string, webDir: string): ExportCollection {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length > MAX_RECORDED_ARTIFACTS) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) found.push(full);
    }
  };
  walk(webDir);
  if (found.length === 0) return { code: "no_artifacts", message: "The Godot export produced no files." };
  if (found.length > MAX_RECORDED_ARTIFACTS) {
    return {
      code: "too_many_artifacts",
      message: `The Godot export has more than the ${MAX_RECORDED_ARTIFACTS} files a build can keep.`,
    };
  }
  const files: ExportFile[] = [];
  let total = 0;
  for (const full of found) {
    const name = path.relative(webDir, full).split(path.sep).join("/");
    const bytes = readBuildFile(root, full, Math.min(MAX_EXPORT_FILE_BYTES, MAX_EXPORT_TOTAL_BYTES - total));
    if (!bytes) {
      return { code: "unsafe_export", message: `Export file ${name} is not a plain file of an acceptable size.` };
    }
    total += bytes.byteLength;
    files.push({
      name,
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      contentType: CONTENT_TYPES[path.extname(full).toLowerCase()] ?? null,
      bytes,
    });
  }
  const rank = (file: ExportFile) => (file.name === "index.html" ? 0 : 1);
  return { files: files.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)) };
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
  /** Aborted when the agent is shutting down. */
  signal?: AbortSignal;
  /** Wraps every Godot command; the real sandbox unless a test replaces it. */
  sandbox?: (argv: string[], workDir: string) => string[];
  /** The installed Web export template, copied into the sandboxed home. */
  templatePath?: string;
  runTimeoutMs?: number;
  statusCheckMs?: number;
  retryDelayMs?: number;
};

export type RunOutcome = { status: "succeeded" | "failed" | "canceled"; errorCode: string | null };

type StopReason = "canceled" | "deadline" | "shutdown";

/** Thrown between steps once the run has to stop. */
class BuildStopped extends Error {}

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
 * Build one claimed run end to end. Never throws: every problem is reported
 * with `fail`, and if the control plane stays unreachable it fails the run
 * itself at this agent's next claim. The work dir is always removed.
 */
export async function executeEngineBuildRun(
  runRef: EngineBuildRunRef,
  deps: ExecuteDeps,
): Promise<RunOutcome> {
  const { api } = deps;
  const secrets: string[] = [];
  const redact = (text: string) => redactSecrets(text, secrets);
  const say = (message: string) => deps.log(`[engine-build ${runRef.id.slice(0, 8)}] ${message}`);
  const abort = new AbortController();
  const stop = (reason: StopReason) => {
    if (!abort.signal.aborted) abort.abort(reason);
  };
  const check = () => {
    if (abort.signal.aborted) throw new BuildStopped();
  };
  /** A lost log line never fails a build. */
  const log = async (stream: LogStream, text: string) => {
    const clean = redact(text).trim();
    if (!clean) return;
    const body =
      clean.length > LOG_STREAM_MAX_CHARS
        ? `[earlier output omitted]\n${clean.slice(-LOG_STREAM_MAX_CHARS)}`
        : clean;
    try {
      if (!(await api.log(runRef, stream, body)).active) stop("canceled");
    } catch (err) {
      say(`log not sent: ${redact(errorText(err))}`);
    }
  };
  /** Completing and failing are retried: losing either leaves the run "running". */
  const settle = async (call: () => Promise<void>): Promise<boolean> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await call();
        return true;
      } catch (err) {
        say(redact(errorText(err)));
        if (attempt >= 3) return false;
        await new Promise((resolve) => setTimeout(resolve, attempt * (deps.retryDelayMs ?? 2_000)));
      }
    }
  };
  const fail = async (code: string, message: string): Promise<RunOutcome> => {
    const clean = redact(message);
    say(`failed (${code}): ${clean}`);
    await log("system", clean);
    await settle(() => api.fail(runRef, code, clean));
    return { status: "failed", errorCode: code };
  };

  if (runRef.engine !== "GODOT" || runRef.target !== "WEB") {
    return fail("unsupported", `This agent builds Godot Web only, not ${runRef.engine} ${runRef.target}.`);
  }
  if (!UUID.test(runRef.id)) return fail("worker_error", "The run id is not a UUID.");
  const { godotBin } = deps;
  if (!godotBin) {
    return fail("engine_unavailable", "Godot 4.4.1 with Web export templates is no longer available on this computer.");
  }
  const contained = assertPathInsideManagedRoot(
    path.join(deps.workRoot, ".pm-engine-builds", runRef.id),
    deps.workRoot,
  );
  if (!contained.ok) return fail("worker_error", `Work dir refused: ${contained.reason}`);
  const workDir = contained.path;

  const onShutdown = () => stop("shutdown");
  deps.signal?.addEventListener("abort", onShutdown, { once: true });
  if (deps.signal?.aborted) onShutdown();
  const deadline = setTimeout(() => stop("deadline"), deps.runTimeoutMs ?? RUN_TIMEOUT_MS);
  let doing = "fetching the source";
  const status = setInterval(
    () => void log("system", `Still working: ${doing}.`),
    deps.statusCheckMs ?? STATUS_CHECK_MS,
  );
  const run: RunCommand = async (argv, options) => {
    check();
    const result = await deps.run(argv, { ...options, signal: abort.signal });
    check();
    return result;
  };

  try {
    check();
    await api.start(runRef);
    fs.rmSync(workDir, { recursive: true, force: true });
    for (const name of ["src", "home", "tmp"]) fs.mkdirSync(path.join(workDir, name), { recursive: true });
    const root = fs.realpathSync(workDir);
    const [dir, home, tmp] = ["src", "home", "tmp"].map((name) => path.join(root, name)) as [string, string, string];
    const childEnv = buildChildEnv({ agentEnv: deps.agentEnv, tmpDir: tmp });

    const sourceProblem = await fetchSource(runRef, dir, childEnv, { ...deps, run }, secrets, log);
    if (sourceProblem) {
      check();
      return await fail(sourceProblem.code, sourceProblem.message);
    }

    const template = deps.templatePath ?? godotWebTemplatePath(deps.agentEnv.HOME ?? os.homedir());
    try {
      const copy = godotWebTemplatePath(home);
      fs.mkdirSync(path.dirname(copy), { recursive: true });
      fs.copyFileSync(template, copy, fs.constants.COPYFILE_FICLONE);
    } catch (err) {
      return await fail("engine_unavailable", `Could not copy the Web export template: ${errorText(err)}`);
    }

    await log("system", `Building commit ${runRef.commitSha!.slice(0, 12)} with Godot (${GODOT_WEB_PRESET} preset).`);
    const sandbox = deps.sandbox ?? sandboxArgv;
    doing = "building with Godot";
    const result = await runGodotWebPipeline({
      dir,
      godotBin,
      run: (argv, options) => run(sandbox(argv, root), options),
      env: sandboxEnv(childEnv, home, tmp),
      onStage: async (stage) => {
        await log("system", `Stage ${stage.stage}: ${stage.ok ? "ok" : "failed"} (exit ${stage.exitCode})`);
        await log("stdout", stage.stdout);
        await log("stderr", stage.stderr);
        check();
      },
    });
    if (!result.ok) {
      return await fail(`stage_${result.failed.stage}`, `Godot ${result.failed.stage} failed: ${result.failed.problem}`);
    }

    const exported = collectExportFiles(dir, path.join(dir, path.dirname(GODOT_WEB_OUTPUT)));
    if (!("files" in exported)) return await fail(exported.code, exported.message);
    doing = "uploading the export";
    for (const file of exported.files) {
      check();
      try {
        await api.artifact(runRef, file, await api.upload(runRef, file));
      } catch (err) {
        check();
        return await fail("upload_failed", `Could not upload ${file.name}: ${errorText(err)}`);
      }
    }
    await log("system", `Uploaded ${exported.files.length} export file(s).`);
    check();
    if (!(await settle(() => api.complete(runRef)))) {
      return await fail("worker_error", "The finished build could not be recorded.");
    }
    say(`succeeded (${exported.files.length} files)`);
    return { status: "succeeded", errorCode: null };
  } catch (err) {
    if (!abort.signal.aborted) return await fail("worker_error", `The build agent hit an error: ${errorText(err)}`);
    const reason = abort.signal.reason as StopReason;
    if (reason === "canceled") {
      say("canceled");
      return { status: "canceled", errorCode: null };
    }
    return reason === "deadline"
      ? await fail("timed_out", "The build ran past its time limit.")
      : await fail("agent_shutdown", "The agent was stopped while building. Retry the run.");
  } finally {
    clearTimeout(deadline);
    clearInterval(status);
    deps.signal?.removeEventListener("abort", onShutdown);
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch (err) {
      say(`work dir not removed: ${errorText(err)}`);
    }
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

/** Opt-in: a build runs project code on this computer. */
export function engineBuildsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.IMEMORY_ENGINE_BUILDS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "on";
}

/**
 * Claims at most one build at a time, and only when the caller says the agent
 * is idle; claims are throttled to `claimIntervalMs` so an empty queue costs
 * one call per interval, not one per main-loop tick.
 */
export class EngineBuildCoordinator {
  private running = false;
  private current: Promise<RunOutcome | null> | null = null;
  private readonly stopping = new AbortController();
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
      sandbox?: ExecuteDeps["sandbox"];
      templatePath?: string;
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
  maybeClaimAndRun(): Promise<RunOutcome | null> {
    if (!this.options.enabled || this.running || this.stopping.signal.aborted || !this.options.hasWorkerId()) {
      return Promise.resolve(null);
    }
    const now = (this.options.now ?? Date.now)();
    if (now - this.lastClaimAt < this.options.claimIntervalMs) return Promise.resolve(null);
    this.running = true;
    this.current = this.claimAndRun(now);
    return this.current;
  }

  /** Stops the build in progress and reports it failed, waiting at most `timeoutMs`. */
  async shutdown(timeoutMs = 15_000): Promise<void> {
    this.stopping.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.current, new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
    clearTimeout(timer);
  }

  private async claimAndRun(now: number): Promise<RunOutcome | null> {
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
        signal: this.stopping.signal,
        sandbox: this.options.sandbox,
        templatePath: this.options.templatePath,
      });
    } catch (err) {
      log(`Engine build loop error: ${errorText(err)}`);
      return null;
    } finally {
      this.running = false;
    }
  }
}
