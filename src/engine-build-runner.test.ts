import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EngineBuildApiError,
  EngineBuildCoordinator,
  collectExportFiles,
  engineBuildsEnabled,
  createMcpEngineBuildApi,
  executeEngineBuildRun,
  findUnsafeSourceEntries,
  processRunner,
  unsafeSourcePathReason,
  validateGodotLayout,
  type CommandResult,
  type EngineBuildApi,
  type EngineBuildRunRef,
  type ExecuteDeps,
  type RunCommand,
} from "./engine-build-runner.js";
import type { EngineBuildDiscovery } from "./engine-build-capabilities.js";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const PROJECT_ID = "99999999-8888-4777-8666-555555555555";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const TOKEN = "pm_git_read_token_abcdefghijklmnop";
const GODOT = "/Applications/Godot.app/Contents/MacOS/Godot";

const PRESETS = `[preset.0]

name="Web"
platform="Web"
runnable=true
export_path="build/web/index.html"

[preset.0.options]
`;

function runRef(overrides: Partial<EngineBuildRunRef> = {}): EngineBuildRunRef {
  return {
    id: RUN_ID,
    projectId: PROJECT_ID,
    engine: "GODOT",
    engineVersion: "4.4.1",
    target: "WEB",
    commitSha: SHA,
    status: "preparing",
    ...overrides,
  };
}

type FakeApi = EngineBuildApi & {
  calls: string[];
  logs: Array<{ stream: string; body: string }>;
  artifacts: Array<{ name: string; byteLength: number; sha256: string; contentType: string | null; storageKey: string }>;
  uploads: string[];
  failures: Array<{ code: string; message: string }>;
};

function fakeApi(overrides: Partial<EngineBuildApi> = {}): FakeApi {
  const api: FakeApi = {
    calls: [],
    logs: [],
    artifacts: [],
    uploads: [],
    failures: [],
    claim: async () => runRef(),
    start: async () => {
      api.calls.push("start");
    },
    gitSource: async () => {
      api.calls.push("gitSource");
      return { cloneUrl: "https://git.projectmind.test/p/game.git", credentials: { username: "x-access-token", token: TOKEN } };
    },
    log: async (_run, stream, body) => {
      api.logs.push({ stream, body });
      return { active: true };
    },
    upload: async (_run, file) => {
      api.uploads.push(file.bytes.toString("utf8"));
      return `runs/${file.name}`;
    },
    artifact: async (_run, { bytes: _bytes, ...file }, storageKey) => {
      api.artifacts.push({ ...file, storageKey });
    },
    complete: async () => {
      api.calls.push("complete");
    },
    fail: async (_run, code, message) => {
      api.calls.push("fail");
      api.failures.push({ code, message });
    },
    ...overrides,
  };
  return api;
}

type Call = { argv: string[]; cwd: string; env: Record<string, string> };

const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false });
const bad = (stderr: string, exitCode = 1): CommandResult => ({ exitCode, stdout: "", stderr, timedOut: false });

type Handlers = {
  git?: (args: string[], cwd: string) => CommandResult | undefined;
  godot?: (stage: string, cwd: string) => CommandResult | undefined;
  tree?: string;
  files?: Record<string, string>;
};

function treeOf(files: Record<string, string>): string {
  return Object.keys(files)
    .map((file) => `100644 blob ${"a".repeat(40)}\t${file}\0`)
    .join("");
}

const PROJECT_FILES = { "project.godot": "config_version=5\n", "export_presets.cfg": PRESETS, "main.gd": "extends Node\n" };

/** Simulates git and Godot on disk so the runner sees real files. */
function fakeRunner(handlers: Handlers = {}): { run: RunCommand; calls: Call[] } {
  const calls: Call[] = [];
  const files = handlers.files ?? PROJECT_FILES;
  const run: RunCommand = async (argv, options) => {
    calls.push({ argv, cwd: options.cwd, env: options.env });
    if (argv[0] === "git") {
      const args = argv.slice(1);
      const custom = handlers.git?.(args, options.cwd);
      if (custom) return custom;
      const sub = args[0] === "-c" ? args[2] : args[0];
      if (sub === "rev-parse") return ok(`${SHA}\n`);
      if (sub === "ls-tree") return ok(handlers.tree ?? treeOf(files));
      if (sub === "checkout") {
        fs.mkdirSync(path.join(options.cwd, ".git"), { recursive: true });
        for (const [file, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(options.cwd, file)), { recursive: true });
          fs.writeFileSync(path.join(options.cwd, file), text);
        }
      }
      return ok();
    }
    const stage = argv[4] ?? "";
    const custom = handlers.godot?.(stage, options.cwd);
    if (custom) return custom;
    if (stage === "--export-release") {
      const web = path.join(options.cwd, "build", "web");
      fs.writeFileSync(path.join(web, "index.html"), '<html><script src="index.js"></script></html>');
      fs.writeFileSync(path.join(web, "index.js"), "// loader");
      fs.writeFileSync(path.join(web, "index.wasm"), Buffer.from([0, 97, 115, 109]));
      fs.writeFileSync(path.join(web, "index.pck"), "pck");
      return ok("savepack: end");
    }
    return ok(`godot ${stage} done`);
  };
  return { run, calls };
}

let workRoot: string;
let workDir: string;

let template: string;
let srcDir: string;

beforeEach(() => {
  workRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pm-engine-build-test-")));
  workDir = path.join(workRoot, ".pm-engine-builds", RUN_ID);
  srcDir = path.join(workDir, "src");
  template = path.join(workRoot, "web_nothreads_release.zip");
  fs.writeFileSync(template, "template");
});

afterEach(() => {
  fs.rmSync(workRoot, { recursive: true, force: true });
});

function deps(api: EngineBuildApi, run: RunCommand, overrides: Partial<ExecuteDeps> = {}): ExecuteDeps {
  return {
    api,
    godotBin: GODOT,
    workRoot,
    run,
    agentEnv: { PATH: "/usr/bin:/bin", HOME: "/Users/builder", IMEMORY_API_KEY: "pm_agent_secret_key_value" },
    log: () => {},
    sandbox: (argv) => argv,
    templatePath: template,
    retryDelayMs: 1,
    ...overrides,
  };
}

describe("executeEngineBuildRun", () => {
  it("builds the commit, streams stage logs, records the export and completes", async () => {
    const api = fakeApi();
    const { run, calls } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));

    expect(outcome).toEqual({ status: "succeeded", errorCode: null });
    expect(api.calls).toEqual(["start", "gitSource", "complete"]);
    expect(api.failures).toEqual([]);

    // Exact commit, fetched by URL argv with the credential only in env.
    const fetch = calls.find((c) => c.argv[1] === "fetch")!;
    expect(fetch.argv).toEqual(["git", "fetch", "--quiet", "--no-tags", "--depth", "1", "https://git.projectmind.test/p/game.git", SHA]);
    expect(fetch.argv.join(" ")).not.toContain(TOKEN);
    expect(fetch.env.IMEMORY_GH_TOKEN).toBe(TOKEN);
    expect(fetch.env.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(calls.find((c) => c.argv.includes("checkout"))!.argv).toContain(SHA);

    // Godot stages in order, headless, Web preset; never the agent's API key.
    const godot = calls.filter((c) => c.argv[0] === GODOT);
    expect(godot.map((c) => c.argv.slice(4))).toEqual([
      ["--import"],
      ["--quit-after", "1"],
      ["--export-release", "Web", "build/web/index.html"],
    ]);
    for (const c of godot) {
      expect(c.argv.slice(1, 4)).toEqual(["--headless", "--path", srcDir]);
      expect(c.env.HOME).toBe(path.join(workDir, "home"));
      expect(c.env.IMEMORY_API_KEY).toBeUndefined();
      expect(c.env.IMEMORY_GH_TOKEN).toBeUndefined();
    }

    const stageLines = api.logs.filter((l) => l.stream === "system" && l.body.startsWith("Stage ")).map((l) => l.body);
    expect(stageLines).toEqual([
      "Stage validate_layout: ok (exit 0)",
      "Stage headless_import: ok (exit 0)",
      "Stage headless_smoke: ok (exit 0)",
      "Stage web_export: ok (exit 0)",
      "Stage web_smoke: ok (exit 0)",
    ]);
    expect(api.logs).toContainEqual({ stream: "stdout", body: "savepack: end" });

    expect(api.artifacts.map((a) => a.name)).toEqual(["index.html", "index.js", "index.pck", "index.wasm"]);
    const html = '<html><script src="index.js"></script></html>';
    expect(api.artifacts[0]).toEqual({
      name: "index.html",
      contentType: "text/html",
      byteLength: Buffer.byteLength(html),
      sha256: createHash("sha256").update(html).digest("hex"),
      storageKey: "runs/index.html",
    });
    expect(api.uploads[0]).toBe(html);
    expect(api.artifacts.find((a) => a.name === "index.wasm")?.contentType).toBe("application/wasm");
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("fails with the stage code when the Web export fails, and cleans up", async () => {
    const api = fakeApi();
    const { run } = fakeRunner({
      godot: (stage) =>
        stage === "--export-release"
          ? bad('ERROR: Cannot export project with preset "Web" due to configuration errors:\nNo export template found at the expected path')
          : undefined,
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome).toEqual({ status: "failed", errorCode: "stage_web_export" });
    expect(api.calls).not.toContain("complete");
    expect(api.failures[0]?.message).toContain("No export template found");
    expect(api.logs).toContainEqual({ stream: "system", body: "Stage web_export: failed (exit 1)" });
    expect(api.artifacts).toEqual([]);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("fails headless_import on a script error even when Godot exits 0", async () => {
    const api = fakeApi();
    const { run } = fakeRunner({
      godot: (stage) =>
        stage === "--import"
          ? { exitCode: 0, stdout: "", stderr: "SCRIPT ERROR: Parse Error: Unexpected identifier\n   at: res://main.gd:3", timedOut: false }
          : undefined,
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("stage_headless_import");
    expect(api.failures[0]?.message).toContain("Parse Error");
  });

  it("reports a timed-out stage", async () => {
    const api = fakeApi();
    const { run } = fakeRunner({
      godot: (stage) => (stage === "--quit-after" ? { exitCode: 128, stdout: "", stderr: "", timedOut: true } : undefined),
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("stage_headless_smoke");
    expect(api.failures[0]?.message).toMatch(/timed out/);
  });

  it("fails validate_layout without running Godot when the Web preset is missing", async () => {
    const api = fakeApi();
    const { run, calls } = fakeRunner({
      files: { "project.godot": "config_version=5\n", "export_presets.cfg": '[preset.0]\nname="Desktop"\nplatform="macOS"\n' },
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("stage_validate_layout");
    expect(calls.some((c) => c.argv[0] === GODOT)).toBe(false);
  });

  it("fails web_smoke when the export is incomplete", async () => {
    const api = fakeApi();
    const { run } = fakeRunner({
      godot: (stage, cwd) => {
        if (stage !== "--export-release") return undefined;
        fs.writeFileSync(path.join(cwd, "build", "web", "index.html"), "<html></html>");
        return ok();
      },
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("stage_web_smoke");
  });

  it.each([
    ["UNITY", "WEB"],
    ["GODOT", "ANDROID"],
  ])("refuses %s %s without starting the run", async (engine, target) => {
    const api = fakeApi();
    const { run, calls } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef({ engine, target }), deps(api, run));
    expect(outcome).toEqual({ status: "failed", errorCode: "unsupported" });
    expect(api.calls).toEqual(["fail"]);
    expect(calls).toEqual([]);
  });

  it("fails engine_unavailable when Godot is no longer verified", async () => {
    const api = fakeApi();
    const { run } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run, { godotBin: null }));
    expect(outcome.errorCode).toBe("engine_unavailable");
    expect(api.calls).toEqual(["fail"]);
  });

  it("refuses a non-UUID run id instead of using it in a path", async () => {
    const api = fakeApi();
    const { run, calls } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef({ id: "../../etc" }), deps(api, run));
    expect(outcome.errorCode).toBe("worker_error");
    expect(calls).toEqual([]);
  });

  it("fails source_unavailable when repository access cannot be minted, and cleans up", async () => {
    const api = fakeApi({
      gitSource: async () => {
        throw new Error("Forbidden: project.edit required");
      },
    });
    const { run, calls } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("source_unavailable");
    expect(api.failures[0]?.message).toContain("project.edit");
    expect(calls).toEqual([]);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("fails source_unavailable when the commit cannot be fetched, redacting the token", async () => {
    const api = fakeApi();
    const { run, calls } = fakeRunner({
      git: (args) => (args[0] === "fetch" ? bad(`fatal: could not read from https://x:${TOKEN}@git.projectmind.test (${TOKEN})`, 128) : undefined),
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("source_unavailable");
    // Fetch by SHA, then all branches.
    expect(calls.filter((c) => c.argv[1] === "fetch")).toHaveLength(2);
    expect(JSON.stringify(api.failures)).not.toContain(TOKEN);
    expect(JSON.stringify(api.logs)).not.toContain(TOKEN);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("falls back to fetching branches when the server refuses fetch-by-SHA", async () => {
    const api = fakeApi();
    let fetches = 0;
    const { run } = fakeRunner({
      git: (args) => {
        if (args[0] !== "fetch") return undefined;
        fetches += 1;
        return fetches === 1 ? bad("error: Server does not allow request for unadvertised object") : ok();
      },
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.status).toBe("succeeded");
  });

  it.each([null, "not-a-sha", "--upload-pack=evil"])("fails source_unavailable for commitSha %s", async (commitSha) => {
    const api = fakeApi();
    const { run, calls } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef({ commitSha }), deps(api, run));
    expect(outcome.errorCode).toBe("source_unavailable");
    expect(calls).toEqual([]);
  });

  it("refuses a non-HTTPS clone URL", async () => {
    const api = fakeApi({
      gitSource: async () => ({ cloneUrl: "file:///etc", credentials: null }),
    });
    const { run, calls } = fakeRunner();
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("source_unavailable");
    expect(calls).toEqual([]);
  });

  it.each([
    ["a symlink", `120000 blob ${"b".repeat(40)}\tbuild/web\0`],
    ["a parent segment", `100644 blob ${"b".repeat(40)}\t../outside.gd\0`],
    ["a .git path", `100644 blob ${"b".repeat(40)}\tsub/.GIT/config\0`],
  ])("refuses a tree with %s before checking it out", async (_label, entry) => {
    const api = fakeApi();
    const { run, calls } = fakeRunner({ tree: treeOf(PROJECT_FILES) + entry });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("unsafe_source");
    expect(calls.some((c) => c.argv.includes("checkout"))).toBe(false);
    expect(calls.some((c) => c.argv[0] === GODOT)).toBe(false);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("fails worker_error and cleans up when a command throws", async () => {
    const api = fakeApi();
    const { run: inner } = fakeRunner();
    const run: RunCommand = async (argv, options) => {
      if (argv[0] === GODOT) throw new Error("spawn EACCES");
      return inner(argv, options);
    };
    const outcome = await executeEngineBuildRun(runRef(), deps(api, run));
    expect(outcome.errorCode).toBe("worker_error");
    expect(api.failures[0]?.message).toContain("EACCES");
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("retries completing, then fails the run rather than leaving it running", async () => {
    const complete = vi.fn(async () => {
      throw new EngineBuildApiError("completeEngineBuildRun: network down");
    });
    const api = fakeApi({ complete });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, fakeRunner().run));
    expect(complete).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({ status: "failed", errorCode: "worker_error" });
    expect(api.calls).toContain("fail");
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("succeeds when log lines are lost", async () => {
    const api = fakeApi({
      log: async () => {
        throw new EngineBuildApiError("appendEngineBuildRunLog: log ceiling");
      },
    });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, fakeRunner().run));
    expect(outcome.status).toBe("succeeded");
  });

  it("does not throw when the run cannot even be failed", async () => {
    const offline = async (): Promise<never> => {
      throw new EngineBuildApiError("offline");
    };
    const api = fakeApi({ start: offline, fail: offline, log: offline });
    const outcome = await executeEngineBuildRun(runRef(), deps(api, fakeRunner().run));
    expect(outcome.status).toBe("failed");
  });

  it("keeps the end of long stage output, within what the server stores", async () => {
    const api = fakeApi();
    const { run } = fakeRunner({ godot: (stage) => (stage === "--import" ? ok(`${"x".repeat(65_000)}THE END`) : undefined) });
    await executeEngineBuildRun(runRef(), deps(api, run));
    const chunk = api.logs.find((l) => l.stream === "stdout" && l.body.startsWith("[earlier output omitted]"))!;
    expect(chunk.body.length).toBeLessThanOrEqual(16_000);
    expect(chunk.body.endsWith("THE END")).toBe(true);
  });

  it.each([
    ["canceled", { status: "canceled", errorCode: null }, []],
    ["deadline", { status: "failed", errorCode: "timed_out" }, ["timed_out"]],
    ["shutdown", { status: "failed", errorCode: "agent_shutdown" }, ["agent_shutdown"]],
  ])("stops the running Godot step on %s", async (reason, expected, failures) => {
    const shutdown = new AbortController();
    let canceled = false;
    const api = fakeApi();
    const logLine = api.log;
    api.log = async (run, stream, body) => {
      await logLine(run, stream, body);
      return { active: !canceled };
    };
    const { run: inner } = fakeRunner();
    let stages = 0;
    const run: RunCommand = async (argv, options) => {
      if (argv[0] !== GODOT) return inner(argv, options);
      stages += 1;
      if (reason === "canceled") canceled = true;
      if (reason === "shutdown") shutdown.abort();
      await new Promise<void>((resolve) => {
        if (options.signal!.aborted) return resolve();
        options.signal!.addEventListener("abort", () => resolve());
      });
      return ok();
    };
    const outcome = await executeEngineBuildRun(
      runRef(),
      deps(api, run, {
        signal: shutdown.signal,
        statusCheckMs: 5,
        ...(reason === "deadline" ? { runTimeoutMs: 100 } : {}),
      }),
    );
    expect(outcome).toEqual(expected);
    expect(api.failures.map((f) => f.code)).toEqual(failures);
    expect(stages).toBe(1);
    expect(api.artifacts).toEqual([]);
    expect(fs.existsSync(workDir)).toBe(false);
  });

  it("runs every Godot command through the macOS sandbox by default", async () => {
    const engine = path.join(workRoot, "Godot");
    fs.writeFileSync(engine, "");
    const { run, calls } = fakeRunner();
    await executeEngineBuildRun(runRef(), deps(fakeApi(), run, { godotBin: engine, sandbox: undefined }));
    const builds = calls.filter((c) => c.argv[0] !== "git");
    expect(builds[0]!.argv[0]).toBe("/usr/bin/sandbox-exec");
    expect(builds[0]!.argv).toContain(`WORK=${workDir}`);
    expect(builds[0]!.argv).toContain(engine);
  });

  it("fails when the export template cannot be copied", async () => {
    const api = fakeApi();
    const outcome = await executeEngineBuildRun(
      runRef(),
      deps(api, fakeRunner().run, { templatePath: path.join(workRoot, "missing.zip") }),
    );
    expect(outcome.errorCode).toBe("engine_unavailable");
  });
});

describe("source path safety", () => {
  it.each([
    ["scenes/main.tscn", null],
    ["a/b/c.gd", null],
    ["/etc/passwd", "absolute path"],
    ["C:/x", "absolute path"],
    ["a/../../b", "parent directory segment"],
    ["..", "parent directory segment"],
    [".git/hooks/post-checkout", ".git segment"],
    ["a\\b", "backslash in path"],
    ["", "empty path"],
  ])("%s → %s", (file, reason) => {
    expect(unsafeSourcePathReason(file)).toBe(reason);
  });

  it("flags symlinks and submodules in ls-tree output", () => {
    const out = [
      `100644 blob ${"a".repeat(40)}\tproject.godot`,
      `100755 blob ${"a".repeat(40)}\ttools/run.sh`,
      `120000 blob ${"a".repeat(40)}\tlink`,
      `160000 commit ${"a".repeat(40)}\tvendor/lib`,
      `100644 blob ${"a".repeat(40)}\tname with\ttab.txt`,
    ].join("\0");
    expect(findUnsafeSourceEntries(out)).toEqual(["link: symbolic link", "vendor/lib: submodule"]);
  });
});

describe("validateGodotLayout", () => {
  it("needs project.godot and a Web preset", () => {
    const dir = path.join(workRoot, "layout");
    fs.mkdirSync(dir);
    expect(validateGodotLayout(dir)).toMatch(/project\.godot/);
    fs.writeFileSync(path.join(dir, "project.godot"), "");
    expect(validateGodotLayout(dir)).toMatch(/export_presets\.cfg is missing/);
    fs.writeFileSync(path.join(dir, "export_presets.cfg"), '[preset.0]\nname="Web"\nplatform="Android"\n[preset.1]\nname="Other"\nplatform="Web"\n');
    expect(validateGodotLayout(dir)).toMatch(/no preset named "Web"/);
    fs.writeFileSync(path.join(dir, "export_presets.cfg"), PRESETS);
    expect(validateGodotLayout(dir)).toBeNull();
  });
});

describe("collectExportFiles", () => {
  function webDir() {
    const web = path.join(workRoot, "out", "web");
    fs.mkdirSync(path.join(web, "assets"), { recursive: true });
    fs.writeFileSync(path.join(web, "index.html"), "<html>");
    fs.writeFileSync(path.join(web, "assets", "icon.png"), "png");
    fs.writeFileSync(path.join(workRoot, "secret.txt"), "secret");
    return web;
  }

  it("reads regular files, index.html first, and skips symlinks", () => {
    const web = webDir();
    fs.symlinkSync(path.join(workRoot, "secret.txt"), path.join(web, "leak.txt"));
    const found = collectExportFiles(path.dirname(web), web);
    expect("files" in found && found.files.map((f) => [f.name, f.contentType])).toEqual([
      ["index.html", "text/html"],
      ["assets/icon.png", "image/png"],
    ]);
  });

  it("refuses a hard link to a file outside the export", () => {
    const web = webDir();
    fs.linkSync(path.join(workRoot, "secret.txt"), path.join(web, "leak.txt"));
    expect(collectExportFiles(path.dirname(web), web)).toMatchObject({ code: "unsafe_export" });
  });

  it("refuses an export folder that is a link to somewhere else", () => {
    const web = webDir();
    const out = path.join(workRoot, "linked");
    fs.mkdirSync(out);
    fs.symlinkSync(web, path.join(out, "web"));
    expect(collectExportFiles(out, path.join(out, "web"))).toMatchObject({ code: "unsafe_export" });
  });

  it("refuses more files than the server keeps", () => {
    const web = webDir();
    for (let i = 0; i < 19; i += 1) fs.writeFileSync(path.join(web, `extra-${i}.json`), "{}");
    expect(collectExportFiles(path.dirname(web), web)).toMatchObject({ code: "too_many_artifacts" });
  });
});

describe("createMcpEngineBuildApi", () => {
  function mcp(responses: Record<string, unknown>) {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const call = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const res = responses[name];
      if (res instanceof Error) throw res;
      return res;
    }) as unknown as <T>(name: string, args: Record<string, unknown>) => Promise<T>;
    return { call, calls };
  }

  it("claims as a local worker with this agent's id", async () => {
    const { call, calls } = mcp({ claimNextEngineBuildRun: { enabled: true, schemaReady: true, run: runRef() } });
    const api = createMcpEngineBuildApi({ call, agentKey: "mac:abc", workerId: () => "agent-row-1" });
    expect(await api.claim()).toMatchObject({ id: RUN_ID });
    expect(calls[0]).toEqual({
      name: "claimNextEngineBuildRun",
      args: { agentKey: "mac:abc", workerKind: "local", workerId: "agent-row-1" },
    });
  });

  it.each([
    [{ enabled: false }],
    [{ enabled: true, schemaReady: false }],
    [{ enabled: true, schemaReady: true, run: null, reason: "no_queued_run" }],
    [{ enabled: true, schemaReady: true, run: runRef({ status: "canceled" }) }],
  ])("claims nothing for %j", async (response) => {
    const { call } = mcp({ claimNextEngineBuildRun: response });
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    expect(await api.claim()).toBeNull();
  });

  it("refuses to claim before the heartbeat returned an agent id", async () => {
    const { call } = mcp({});
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => null });
    await expect(api.claim()).rejects.toBeInstanceOf(EngineBuildApiError);
  });

  it("reports a run that is no longer active", async () => {
    const { call } = mcp({ appendEngineBuildRunLog: { run: { status: "canceled" } } });
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    expect(await api.log(runRef(), "system", "x")).toEqual({ active: false });
  });

  const exportFile = {
    name: "index.html",
    byteLength: 3,
    sha256: "ab",
    contentType: "text/html",
    bytes: Buffer.from("abc"),
  };

  it("uploads to the signed URL and keeps the URL out of errors", async () => {
    const { call, calls } = mcp({
      createEngineBuildRunUpload: { storageKey: "runs/index.html", signedUrl: "https://storage.test/put?token=s3cret" },
    });
    const put = vi.fn(async () => new Response(null, { status: 200 }));
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w", fetch: put as typeof fetch });
    expect(await api.upload(runRef(), exportFile)).toBe("runs/index.html");
    expect(calls[0]!.args).toMatchObject({ name: "index.html", byteLength: 3 });
    expect(put).toHaveBeenCalledWith("https://storage.test/put?token=s3cret", expect.objectContaining({ method: "PUT" }));

    put.mockResolvedValue(new Response("denied", { status: 403 }));
    await expect(api.upload(runRef(), exportFile)).rejects.toThrow("Uploading index.html failed: HTTP 403");
  });

  it("refuses a plain HTTP upload URL", async () => {
    const { call } = mcp({ createEngineBuildRunUpload: { storageKey: "k", signedUrl: "http://storage.test/put" } });
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    await expect(api.upload(runRef(), exportFile)).rejects.toThrow(/No HTTPS upload URL/);
  });

  it("sends the worker on start/complete/fail and the run ref on log/artifact", async () => {
    const { call, calls } = mcp({});
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    const run = runRef();
    await api.start(run);
    await api.log(run, "stdout", "hello");
    await api.artifact(run, exportFile, "runs/index.html");
    await api.complete(run);
    await api.fail(run, "stage_web_export", "x".repeat(5000));
    const base = { agentKey: "k", projectId: PROJECT_ID, runId: RUN_ID };
    expect(calls.map((c) => c.name)).toEqual([
      "startEngineBuildRun",
      "appendEngineBuildRunLog",
      "recordEngineBuildRunArtifact",
      "completeEngineBuildRun",
      "failEngineBuildRun",
    ]);
    expect(calls[0]!.args).toEqual({ ...base, workerKind: "local", workerId: "w" });
    expect(calls[1]!.args).toEqual({ ...base, stream: "stdout", body: "hello" });
    expect(calls[2]!.args).toEqual({ ...base, name: "index.html", contentType: "text/html", byteLength: 3, sha256: "ab", storageKey: "runs/index.html" });
    expect((calls[4]!.args.errorMessage as string).length).toBe(4000);
  });

  it("wraps tool failures as EngineBuildApiError", async () => {
    const { call } = mcp({ startEngineBuildRun: new Error("wrong_worker") });
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    await expect(api.start(runRef())).rejects.toThrow(/startEngineBuildRun: wrong_worker/);
  });

  it("mints a read credential for the run's project by slug", async () => {
    const { call, calls } = mcp({
      listProjects: { projects: [{ id: "other", slug: "other" }, { id: PROJECT_ID, slug: "my-game" }] },
      getProjectGitCredentials: { projectId: PROJECT_ID, cloneUrl: "https://git.x/my-game.git", username: "u", token: TOKEN },
    });
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    expect(await api.gitSource(runRef())).toEqual({
      cloneUrl: "https://git.x/my-game.git",
      credentials: { username: "u", token: TOKEN },
    });
    expect(calls[1]).toEqual({ name: "getProjectGitCredentials", args: { scope: "read", projectSlug: "my-game" } });
  });

  it("refuses a credential for a different project", async () => {
    const { call } = mcp({
      listProjects: { projects: [] },
      getProjectGitCredentials: { projectId: "someone-else", cloneUrl: "https://git.x/a.git", token: TOKEN },
    });
    const api = createMcpEngineBuildApi({ call, agentKey: "k", workerId: () => "w" });
    await expect(api.gitSource(runRef())).rejects.toThrow(/cannot read this project/);
  });
});

describe("EngineBuildCoordinator", () => {
  const verified: EngineBuildDiscovery = {
    advertisement: {
      acceptsEngineBuilds: true,
      provisioning: "operator",
      targets: ["WEB"],
      installedEngines: [{ name: "GODOT", version: "4.4.1" }],
      exportTemplates: [{ engine: "GODOT", name: "web" }],
      runtimeModes: { headless: true, interactive: false },
      capabilities: ["godot:4.4.x:web"],
      licenseCapabilities: [],
    },
    godotBin: GODOT,
    issues: [],
  };
  const refused: EngineBuildDiscovery = { advertisement: null, godotBin: null, issues: [] };

  function coordinator(api: EngineBuildApi, discovery: EngineBuildDiscovery, extra: { now?: () => number; hasWorkerId?: () => boolean; enabled?: boolean } = {}) {
    const { run } = fakeRunner();
    return new EngineBuildCoordinator({
      api,
      discovery: { get: async () => discovery },
      hasWorkerId: extra.hasWorkerId ?? (() => true),
      enabled: extra.enabled ?? true,
      claimIntervalMs: 30_000,
      workRoot,
      run,
      agentEnv: { PATH: "/usr/bin" },
      sandbox: (argv) => argv,
      templatePath: template,
      now: extra.now,
      log: () => {},
    });
  }

  it("never claims when Godot is not verified", async () => {
    const claim = vi.fn(async () => runRef());
    expect(await coordinator(fakeApi({ claim }), refused).maybeClaimAndRun()).toBeNull();
    expect(claim).not.toHaveBeenCalled();
  });

  it("never claims when disabled or before the agent id is known", async () => {
    const claim = vi.fn(async () => runRef());
    expect(await coordinator(fakeApi({ claim }), verified, { enabled: false }).maybeClaimAndRun()).toBeNull();
    expect(await coordinator(fakeApi({ claim }), verified, { hasWorkerId: () => false }).maybeClaimAndRun()).toBeNull();
    expect(claim).not.toHaveBeenCalled();
  });

  it("runs a claimed build and throttles claims on an empty queue", async () => {
    let now = 0;
    const claim = vi.fn().mockResolvedValueOnce(runRef()).mockResolvedValue(null);
    const c = coordinator(fakeApi({ claim }), verified, { now: () => now });
    expect(await c.maybeClaimAndRun()).toEqual({ status: "succeeded", errorCode: null });
    now = 1_000;
    expect(await c.maybeClaimAndRun()).toBeNull();
    expect(claim).toHaveBeenCalledTimes(1);
    now = 30_000;
    expect(await c.maybeClaimAndRun()).toBeNull();
    expect(claim).toHaveBeenCalledTimes(2);
  });

  it("runs one build at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const claim = vi.fn(async () => {
      await gate;
      return null;
    });
    const c = coordinator(fakeApi({ claim }), verified);
    const first = c.maybeClaimAndRun();
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));
    expect(c.isRunning()).toBe(true);
    expect(await c.maybeClaimAndRun()).toBeNull();
    release();
    await first;
    expect(c.isRunning()).toBe(false);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("is off unless the operator turns it on", () => {
    expect(engineBuildsEnabled({})).toBe(false);
    expect(engineBuildsEnabled({ IMEMORY_ENGINE_BUILDS: "0" })).toBe(false);
    expect(engineBuildsEnabled({ IMEMORY_ENGINE_BUILDS: "1" })).toBe(true);
    expect(engineBuildsEnabled({ IMEMORY_ENGINE_BUILDS: " TRUE " })).toBe(true);
  });

  it("fails the build in progress on shutdown and claims no more", async () => {
    const api = fakeApi();
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const { run: inner } = fakeRunner();
    const c = new EngineBuildCoordinator({
      api,
      discovery: { get: async () => verified },
      hasWorkerId: () => true,
      enabled: true,
      claimIntervalMs: 0,
      workRoot,
      agentEnv: { PATH: "/usr/bin" },
      sandbox: (argv) => argv,
      templatePath: template,
      log: () => {},
      run: async (argv, options) => {
        if (argv[0] !== GODOT) return inner(argv, options);
        started();
        await new Promise<void>((resolve) => options.signal!.addEventListener("abort", () => resolve()));
        return ok();
      },
    });
    const build = c.maybeClaimAndRun();
    await running;
    await c.shutdown();
    expect(await build).toEqual({ status: "failed", errorCode: "agent_shutdown" });
    expect(api.failures.map((f) => f.code)).toEqual(["agent_shutdown"]);
    expect(await c.maybeClaimAndRun()).toBeNull();
  });

  it("swallows control-plane errors", async () => {
    const claim = vi.fn(async () => {
      throw new EngineBuildApiError("claimNextEngineBuildRun: offline");
    });
    expect(await coordinator(fakeApi({ claim }), verified).maybeClaimAndRun()).toBeNull();
  });
});

describe("processRunner", () => {
  it("returns exit code and output of a real process", async () => {
    const res = await processRunner()(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"], {
      cwd: workRoot,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 10_000,
    });
    expect(res).toMatchObject({ exitCode: 3, timedOut: false });
    expect(res.stdout.trim()).toBe("out");
    expect(res.stderr.trim()).toBe("err");
  });

  it("kills a process when the run is aborted", async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 100);
    const started = Date.now();
    const res = await processRunner()(["/bin/sleep", "30"], {
      cwd: workRoot,
      env: { PATH: "/usr/bin:/bin" },
      timeoutMs: 20_000,
      signal: abort.signal,
    });
    expect(res.exitCode).not.toBe(0);
    expect(res.timedOut).toBe(false);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("kills a process that outlives its timeout", async () => {
    const started = Date.now();
    const res = await processRunner()(["/bin/sleep", "30"], { cwd: workRoot, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 200 });
    expect(res.timedOut).toBe(true);
    expect(res.exitCode).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
