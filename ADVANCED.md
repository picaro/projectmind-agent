# ProjectMind desktop agent (v0.5.8) - Advanced Documentation

Long-running **macOS / Windows / Ubuntu** CLI that:

1. Heartbeats computer name + platform via `reportAgentHeartbeat` (Agents page), including local LLM usage counters
2. Polls/claims **agent jobs** and implements tasks in an allowlisted local directory using:
   - **Auto** (`auto`, default) — when the claim includes a ProjectMind `modelGateway` grant, `llm_api` first (server Azure/Google/etc.); else `CURSOR_API_KEY` → Cursor SDK; else Cursor CLI; else Codex CLI; else Antigravity CLI; else Claude CLI; else Copilot CLI; else Muse CLI (falls through on startup failures)
   - **Cursor SDK** (`cursor_sdk`) — `@cursor/sdk` local agent
   - **Cursor CLI** (`cursor_cli`) — `agent` / Cursor Agent CLI (`-p --force --trust`)
   - **Codex CLI** (`codex_cli`) — `codex exec --json --sandbox workspace-write`
   - **Antigravity CLI** (`antigravity_cli`) — `agy -p … --dangerously-skip-permissions --mode accept-edits`
   - **Claude CLI** (`claude_cli`) — `claude -p … --output-format stream-json --dangerously-skip-permissions`
   - **Copilot CLI** (`copilot_cli`) — `copilot -p … --no-ask-user --allow-all`
   - **Muse CLI** (`muse_cli`) — `muse exec --json --disable-approval` (OS sandbox stays on; `IMEMORY_MUSE_YOLO=1` to drop it)
   - **OpenRouter** (`openrouter`) — OpenRouter API with the cwd-scoped tool loop (explicit selection only; uses gateway when the claim grants it)
   - **TokenRouter** (`tokenrouter`) — TokenRouter API with the cwd-scoped tool loop (explicit selection only; uses gateway when the claim grants it)
   - **LLM API** (`llm_api`) — ProjectMind LLM gateway with cwd-scoped tools (requires claim-time `modelGateway`; no local provider key)

Jobs are created from the web **Agents** page (**Run task**) or from a project's **Tasks** page (**Execute** when a desktop agent is online). The agent never auto-runs todos.

## Download (commercial / end users)

Unsigned zip executables (no Node.js required) plus a **Node.js** cross-platform zip are published under `/downloads/agent/` and linked from **Agents → Connected Agents**. The Agents UI detects your OS and proposes the matching download first.

Build them locally:

```bash
npm run build:release
# → public/downloads/agent/projectmind-agent-macos-arm64.zip
# → public/downloads/agent/projectmind-agent-macos-x64.zip
# → public/downloads/agent/projectmind-agent-windows-x64.zip
# → public/downloads/agent/projectmind-agent-ubuntu-x64.zip
# → public/downloads/agent/projectmind-agent-nodejs.zip
# → public/downloads/agent/manifest.json
```

Native zips contain `projectmind-agent` (or `.exe`), a sample `.env` (production app URL + placeholders), `.env.example`, and a **platform-specific `README.txt`** (how to run on that OS). macOS zips also include `clear-quarantine.command`. The Ubuntu zip is a glibc Linux x64 binary (works on Ubuntu and most desktop Linux distros). The Node.js zip contains a bundled `projectmind-agent.cjs`, `package.json` (installs `@cursor/sdk`), sample `.env` / `.env.example`, `postinstall` hint, `start.command`, and its own `README.txt` — run `npm install && npm start` (Node.js **22.13+**; bare `npm run` only lists scripts).

| Package | How to run (see README.txt in the zip)                       |
| ------- | ------------------------------------------------------------ |
| macOS   | `./projectmind-agent` (clear quarantine first)               |
| Windows | `.\\projectmind-agent.exe`                                   |
| Ubuntu  | `chmod +x ./projectmind-agent && ./projectmind-agent`        |
| Node.js | `npm install && npm start` (Node 22.13+; not bare `npm run`) |

### macOS: "not allowed" / unidentified developer

Builds are **unsigned**, so Gatekeeper often blocks the binary after download (common on a Mac mini).

1. From the unzipped folder: `xattr -dr com.apple.quarantine .` — or double-click `clear-quarantine.command`.
2. If still blocked: **System Settings → Privacy & Security → Security → Open Anyway**, then confirm.
3. Or in Finder: Control-click `projectmind-agent` → **Open** → **Open**.

Long-term fix is Apple Developer ID signing + notarization (not in this release yet).

## Dev setup (from source)

```bash
cd mac-agent
cp .env.example .env
# edit .env — IMEMORY_API_KEY, IMEMORY_WORKSPACE_ALLOWLIST, and a runner key
npm install
```

Or reuse keys from the repo root `.env`.

### Required for job execution

| Variable                                 | Purpose                                                   |
| ---------------------------------------- | --------------------------------------------------------- |
| `IMEMORY_API_KEY`                        | Project/global API key                                    |
| `IMEMORY_WORKSPACE_ALLOWLIST`            | Comma-separated absolute roots (e.g. `/Users/you/work`)   |
| `IMEMORY_MANAGED_WORKSPACE_ROOT`         | Optional. Where the agent clones projects it owns (default `~/.imemory/workspaces`) |
| `CURSOR_API_KEY`                         | For `cursor_sdk` (required) and optional for `cursor_cli` |
| `CODEX_API_KEY` / `OPENAI_API_KEY`       | For `codex_cli` (or use `codex login`)                    |
| `ANTHROPIC_API_KEY`                      | For `claude_cli` (or use `claude` login)                  |
| `COPILOT_GITHUB_TOKEN` / `GH_TOKEN`      | For `copilot_cli` (or use `copilot` login)                |
| `META_API_KEY`                           | For `muse_cli` (or use `muse login`)                      |
| `OPENROUTER_API_KEY`                     | For agent jobs using the explicit `openrouter` runner (skipped when claim has gateway grant) |
| `TOKENROUTER_API_KEY`                    | For agent jobs using the explicit `tokenrouter` runner (skipped when claim has gateway grant) |
| *(none for `llm_api`)*                   | `llm_api` uses the claim-time ProjectMind gateway grant; Azure/Google/etc. keys stay on the server |

### Agent-managed workspaces

When a project's directory is handed to this agent (in ProjectMind: Project
settings → Integrations → GitHub → "let the agent create a directory"), the agent
creates it under `IMEMORY_MANAGED_WORKSPACE_ROOT`
(default `~/.imemory/workspaces/<project-slug>`) on the first job:

- **The project has a repository** → `git clone`, then `fetch` + `reset --hard`
  on every later job. Works with any credential ProjectMind can resolve: a
  GitHub App installation, a user's OAuth connection, or a project PAT.
- **The project has no repository** → `git init` on an empty directory. Nothing
  is pushed; commits stay local and later jobs reuse the same tree untouched.

- The managed root is trusted implicitly, so it does **not** need to be added to
  `IMEMORY_WORKSPACE_ALLOWLIST`.
- The root always comes from this agent's own environment. The control plane
  sends a leaf path, which is validated against the local root before anything
  is written — a server-supplied root is never honoured.
- Git and `gh` authenticate with a short-lived token supplied per job, so the
  machine needs no ssh key and no `gh auth login`. The token is passed through
  the environment only: it never reaches `.git/config`, argv, or the logs.
- A managed checkout with a remote is agent-owned and is hard-reset before every
  job (including when already on the default branch SHA but dirty). After each
  job the agent also restores the base checkout to the default branch. Never
  point managed mode at a directory holding work you care about; if the path
  exists but is not a git repository, the agent refuses rather than deleting
  it. A local-only (`git init`) workspace is never reset — it holds the only copy.
- `projectmind-agent prune-checkouts` asks the control plane which managed
  checkouts are safe to delete (deleted projects, spare clones), then removes
  only direct children of the managed root. The long-running agent also runs
  that pass hourly while idle and no child workers are running. Task worktrees
  under `.pm-task-workspaces` stay on the separate `prune-worktrees` command.
- An allowlisted (user-configured) checkout is never hard-reset while dirty.
  Prepare and post-job cleanup switch it back to the default branch, auto-stashing
  any leftover dirty work so the next job is not blocked. Recover stashes with
  `git stash list` / `git stash pop`. Clean but diverged default-branch history
  (typical after a failed push of an agent commit on `main`) is hard-reset to
  `origin/<default>` so the next job is not stuck. Paths under the managed
  workspace root are always treated as managed even if the claim said allowlisted.

Install CLIs on PATH when using those runners:

- Cursor Agent CLI: `agent` (also often installed as `cursor-agent`)
- Codex CLI: `npm i -g @openai/codex` → `codex`
- Antigravity CLI: install `agy` (https://antigravity.google) and sign in once
- Claude Code CLI: install `claude` (https://code.claude.com) and sign in once (or set `ANTHROPIC_API_KEY`)
- Copilot CLI: install `copilot` (https://docs.github.com/en/copilot/how-tos/copilot-cli) and sign in once
- Muse Code CLI: `curl -fsSL https://dev.meta.ai/install.sh | bash` → `muse`, then set `META_API_KEY` (or `muse login`)

Override binaries with `IMEMORY_CURSOR_CLI_BIN` / `IMEMORY_CODEX_CLI_BIN` / `IMEMORY_ANTIGRAVITY_CLI_BIN` / `IMEMORY_CLAUDE_CLI_BIN` / `IMEMORY_COPILOT_CLI_BIN` / `IMEMORY_MUSE_CLI_BIN` if needed.

Paths outside the allowlist (including symlink escapes) are rejected.

## LLM usage statistics

After each runner invocation the agent increments a local counter keyed by `runner/model` (default file: `~/.imemory/desktop-agent-llm-usage.json`). Heartbeats attach the totals in `meta.llmUsage`, which the Agents page shows under **LLM usage**.

Override the file path with `IMEMORY_LLM_STATS_PATH`.

## Provider pacing

The agent paces outbound coding-agent calls so providers are less likely to rate-limit or block automated usage:

- **Min gap + jitter** between invokes (`IMEMORY_PROVIDER_MIN_GAP_MS`, `IMEMORY_PROVIDER_GAP_JITTER_MS`)
- **Cooldown** after 429 / `resource_exhausted` (honors `Retry-After` when present; else `IMEMORY_PROVIDER_COOLDOWN_MS`)
- **Soft RPM caps** per provider (`IMEMORY_CURSOR_MAX_RPM`, `IMEMORY_CODEX_MAX_RPM`, `IMEMORY_ANTIGRAVITY_MAX_RPM`, `IMEMORY_CLAUDE_MAX_RPM`, `IMEMORY_COPILOT_MAX_RPM`, `IMEMORY_OPENROUTER_MAX_RPM`, `IMEMORY_TOKENROUTER_MAX_RPM`, `IMEMORY_LLM_API_MAX_RPM`)
- **Prefer authenticated** Cursor SDK when `CURSOR_API_KEY` is set (`IMEMORY_PREFER_AUTHENTICATED=1`)
- **Capacity-aware order** in auto cascade (skip cooling-down runners; prefer least-recently-used)

Pacing decisions are logged on the job (`pacing waitMs=… reason=min_gap|rpm|cooldown`) and persisted with usage stats / heartbeat `meta.llmUsage.pacing`.

## Claude usage-limit awareness

Before invoking `claude_cli`, the agent runs `claude -p "/usage" --output-format json` (throttled to once per 5 minutes) and checks the reported session/week usage percentages:

- If either is at or above `IMEMORY_CLAUDE_USAGE_LIMIT_PERCENT` (default `90`), the agent puts `claude_cli` into a local cooldown (`IMEMORY_CLAUDE_USAGE_COOLDOWN_MS`, default 30 min) and falls through to the next runner in the cascade (or proceeds anyway if `claude_cli` was explicitly pinned with no fallback).
- The check result is logged on the job and included in heartbeats (`meta.claudeUsage`), which the server records on the shared **Models** tab (Agents page → Model Cooldowns → Usage column) so limits are visible without opening a terminal.

Override the `claude` binary with `IMEMORY_CLAUDE_CLI_BIN` (shared with the runner itself).

## Run

Start the ProjectMind app (so `/api/mcp` is up), then:

```bash
npm start
# or from repo root:
npm run mac-agent
```

Heartbeats every 60s; job poll every 5s (override with `IMEMORY_*_INTERVAL_MS`).

## Auto-update

Packaged installs (native zip **and** Node.js zip) periodically fetch `/downloads/agent/manifest.json` from the same ProjectMind origin as `IMEMORY_MCP_URL`. When a newer version is published, the agent downloads the matching zip, replaces its files (preserving `.env`), runs `npm install` for the Node.js package, and restarts.

| Variable                        | Purpose                                                 |
| ------------------------------- | ------------------------------------------------------- |
| `IMEMORY_AGENT_AUTO_UPDATE`     | Set to `0` / `false` to disable (default: on)           |
| `IMEMORY_AGENT_UPDATE_CHECK_MS` | Min ms between checks (default: 6 hours; min 60000)     |
| `IMEMORY_AGENT_UPDATE_URL`      | Optional download base URL (default: origin of MCP URL) |

Source checkouts (`npm start` from `mac-agent/`) only report version; they do not self-replace the repo.

Open **Agents** → pick an online agent → **Run task** → choose **any** project and an open task (local directory override is optional when a runtime project path is configured) → **Enqueue**.

Or open a project's **Tasks** page — when at least one Mac agent is online, each task shows **Execute** (cwd comes from the agent's runtime project path, or an explicit override).

Done tasks are hidden from the Run task picker. The Mac agent can claim jobs for any project even when its API key is scoped to one project.

After a **successful implement** job, if the workspace is a git repo with uncommitted changes, the agent:

1. Stages changes (`git add -A`)
2. Commits with a short message derived from the runner summary (what was done)
3. Pushes to the remote (`git push`, or `git push -u origin HEAD` if needed)
4. Restores the base checkout to the repository default branch (stash + checkout for allowlisted paths; hard-reset for managed)

**Plan phase:** ambiguous/complex tasks may queue with `phase=plan`. The agent proposes a plan or clarifying questions, then sets the job to `awaiting_user` (task stays open). Approve/answer/reject on the web **Agents** page; approve enqueues an implement follow-up job.

Skip git with `IMEMORY_AGENT_GIT_COMMIT=0` or commit-only with `IMEMORY_AGENT_GIT_PUSH=0`. Sensitive paths (e.g. `.env`) are refused. Git failures are logged into the job result but do not flip a successful run to failed.

## Idle-time continuous testing (Playwright)

The agent runs a project's reviewed Playwright smoke suite against its published URL **only while it has nothing else to do** (contract `continuous_test` 1.0, see `src/improvement-contracts/continuous-test-job.ts`).

**Enable**

1. ProjectMind Admin → Feature flags → *Idle-time continuous testing*.
2. Agents page → turn on **Allow Playwright** for this computer.
3. Project Settings → Automation → *Continuous testing* → on.
4. On this computer: Playwright browsers in the user cache (`npx playwright install chromium`), and the project checkout under `IMEMORY_WORKSPACE_ALLOWLIST` (or the managed root).

The heartbeat advertises `supportsContinuousTests: true` (plus `playwrightAvailable` when the browser cache can be inspected). Opt this computer out with `IMEMORY_CONTINUOUS_TESTS=0`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `IMEMORY_CONTINUOUS_TESTS` | on | `0`/`off` stops advertising and claiming test runs |
| `IMEMORY_CONTINUOUS_TEST_POLL_MS` | `30000` | Minimum gap between claim attempts while idle |
| `IMEMORY_CONTINUOUS_TEST_WORKSPACES` | — | `slug=/abs/checkout,…` checkout per project (slug or project id) |

**Which checkout**: payload `localDirectory`, else `IMEMORY_CONTINUOUS_TEST_WORKSPACES`, else the checkout this agent last used for a user job in that project. It must pass the same allowlist/realpath check as user jobs, or the run is refused (`infra_error`).

**What a run does**

1. Claims only when no user job, health check, or child worker is active — at most one run per agent. A user job claimed mid-run stops the test first.
2. `git worktree add --detach` of the test code under `{managedRoot}/.pm-continuous-tests/<runId>/worktree`. The base checkout's HEAD, branch, index, and files are never touched; it is only fetched into (objects and `origin/*` refs).
   - `testCodeRevision` set (a full SHA, normally the default-branch tip): if missing locally, `git fetch origin <sha>`, then `git fetch origin <testCodeRef>` for remotes that refuse fetch-by-SHA. Still missing → `infra_error`.
   - `testCodeRevision: null`: fetches `testCodeRef` (or origin's default branch, from `git ls-remote --symref origin HEAD`) and tests the tip of `origin/<branch>`. Only if that fetch fails does it test the checkout's own HEAD, and `errorSummary` then starts with `Tested local HEAD: could not fetch origin/<branch>`.
3. Pinned install from the lockfile with `--ignore-scripts` (`pnpm install --frozen-lockfile` / `npm ci` / `yarn --frozen-lockfile`); no lockfile → refused. Checks `@playwright/test` is installed, browsers exist, and the target answers (5xx/network error → `target_unavailable`).
4. Spawns the server's argv exactly (`shell: false`, own process group, fixed cwd). Env = `PATH`/`HOME`/locale/`PLAYWRIGHT_BROWSERS_PATH` + the payload env + `PLAYWRIGHT_JSON_OUTPUT_NAME`, `PROJECTMIND_ALLOWED_HOSTS`. The agent's own env (API keys) is never passed; payload env may not set `PATH`, `NODE_OPTIONS`, `DYLD_*`, `npm_config_*`, etc.
5. Renews the lease every `heartbeatIntervalSeconds`. On server abort (user work / cancel), timeout, or a local user job: SIGTERM the group → `gracefulPreemptMs` → SIGKILL → complete `preempted` / `cancelled` / `timed_out`. Lost lease → kill and stop without completing.
6. Reads the JSON report even on a non-zero exit, strips attachment bodies/stdio/config, scrubs secrets, caps at 2 MB. Uploads screenshots → videos → traces from inside the worktree (≤ `maxFiles`, ≤ `maxBytesPerFile`, ≤ `maxTotalBytes`; never storageState/HAR/env files).

**Screenshots and video.** When the payload carries `artifacts.capture` (ProjectMind's *Screenshots and video* setting), the agent writes `playwright.projectmind.config.<ext>` next to the project's `playwright.config.*` in the run worktree. It imports and spreads the project config and sets `use.screenshot` / `use.video` / `use.trace` at the top level and in every project, then runs with `--config` (preflighted with `--list`; if the wrapper does not load, the project's own config is used). *For failed tests* forces `only-on-failure` / `retain-on-failure` / `retain-on-failure`; *For every test* forces `on` / `on` / `retain-on-failure` and also uploads each passing test's screenshot and video (never passing traces, never media from setup/auth projects). With `capture` present the agent completes the run first and uploads afterwards; files over `inlineMaxBytes` (700 KB) go straight to storage (`createContinuousTestArtifactUpload` → HTTPS PUT → `finalizeContinuousTestArtifactUpload`), smaller ones as base64. A spec-level `test.use({ video: "off" })` still wins over the wrapper. The heartbeat advertises `capabilities.continuousTestMedia`.
7. Always removes the worktree and run directory. On startup, leftovers from a crashed agent are killed (only process groups running Playwright), reported as `infra_error`, and deleted.

**Navigation allowlist**: the agent cannot intercept browser traffic itself, so it exports `PROJECTMIND_ALLOWED_HOSTS` (comma-separated) for the project's Playwright fixture to enforce:

```ts
// tests/e2e/fixtures.ts — import { test, expect } from "./fixtures" in specs
import { test as base, expect } from "@playwright/test";

export const test = base.extend({
  context: async ({ context }, use) => {
    const allowed = (process.env.PROJECTMIND_ALLOWED_HOSTS ?? "").split(",").filter(Boolean);
    if (allowed.length > 0) {
      await context.route("**/*", (route) => {
        const host = new URL(route.request().url()).hostname;
        return allowed.includes(host) ? route.continue() : route.abort("blockedbyclient");
      });
    }
    await use(context);
  },
});
export { expect };
```

## Godot Web engine builds (macOS)

When ProjectMind queues a Godot build for a game ("Describe an idea"), a Mac agent can build it. Off by default, because a build runs the project's own code on this computer. The agent offers itself only when all of these hold:

- `IMEMORY_ENGINE_BUILDS=1` is set;
- the operator manifest `/Library/Application Support/ProjectMind/engine-build-capabilities.json` exists, is valid (`version: 1`, `provisioning: "operator"`) and lists a `GODOT` engine whose `installPath` is the absolute path of the Godot binary;
- `<installPath> --headless --version` starts with `4.4.1.stable` and is not a mono build;
- `~/Library/Application Support/Godot/export_templates/4.4.1.stable/web_nothreads_release.zip` exists.

Then the heartbeat carries `capabilities.engineBuild` (targets `WEB`, `godot:4.4.x:web`). The agent never downloads Godot or templates. It re-checks every 5 minutes.

While idle (no user job, no idle-time test run), the agent claims one build at a time (`claimNextEngineBuildRun`, as a `local` worker), fetches exactly the run's commit from the project's ProjectMind git repo with a short-lived read token, refuses trees with symlinks, submodules or unsafe paths, and runs headless Godot: import, a one-frame smoke run, then `--export-release Web build/web/index.html`. The end of each stage's output goes to the run log. It uploads each export file and completes the run, or fails it with a code (`unsupported`, `engine_unavailable`, `source_unavailable`, `unsafe_source`, `stage_<stage>`, `no_artifacts`, `too_many_artifacts` above 20 files, `unsafe_export`, `upload_failed`, `timed_out` after 28 minutes, `agent_shutdown`, `worker_error`). Canceling the run in ProjectMind stops Godot within about 30 seconds. The work dir under `<managed root>/.pm-engine-builds/<runId>` is always removed.

**Sandbox.** Every Godot command runs under macOS `sandbox-exec`: no network, no reading or writing outside the run's work dir apart from the Godot app and system libraries, no starting other programs, and no creating symlinks or hard links. Godot gets its home, caches and temp dir inside the work dir, with a copy of the Web export template. Projects whose import needs an external tool (for example `.blend` files through Blender) fail to build here.

| Variable | Default | Meaning |
|---|---|---|
| `IMEMORY_ENGINE_BUILDS` | off | `1`/`on` advertises and claims engine builds |
| `IMEMORY_ENGINE_BUILD_POLL_MS` | `30000` | Minimum gap between claim attempts while idle |

## Safety

- Only explicitly enqueued jobs run
- One active job per agent (claim + lease)
- Enqueue requires a recent heartbeat on the job project or another project the actor can access (not any online key globally)
- Claim/lifecycle reject spoofed keys whose latest heartbeat is outside the API key scope
- Prefer `IMEMORY_AGENT_KEY` (opaque) over default `host:<ComputerName>` on shared deployments
- Workspace allowlist + realpath checks before any runner (and for `llm_api` file tools)
- Cursor/Codex/LLM API keys stay in local `.env` (never put on argv; spawn logs redact secrets)
- Cursor CLI uses `--force --trust` for headless automation; Codex uses `--sandbox workspace-write`
- Antigravity CLI uses `--dangerously-skip-permissions` (set `IMEMORY_ANTIGRAVITY_SKIP_PERMISSIONS=0` to disable) and `--mode accept-edits`
- LLM shell tool stays cwd-scoped and blocks pipes, network binaries, sudo, recursive rm, absolute redirects, and interpreter one-liners (still a denylist — use Cursor/Codex/Antigravity for stronger sandboxing)

## Local cloud node (`src/personal-node/`)

The personal-hosting node runtime lives in `src/personal-node/`. The user-facing setup is in the README ("Local cloud"). Notes for working on it:

- **Separate credential.** The node authenticates with a `pnd_` device token from `node pair`, not with `IMEMORY_API_KEY`. `node run` works without the job loop or an API key.
- **Process model.** Plain `projectmind-agent` spawns itself as `node run` (`supervisor.ts`), so Docker or cloudflared failures cannot take down the job loop. Exit code 3 means the computer was revoked, and the supervisor does not restart after it.
- **Executor safety.** Deploy payloads are checked again on the computer: sha256 digest, platform, no privileged mode, no host network or PID, no `docker.sock` or host mounts, no shell string. Docker argv is passed with `shell: false`. Containers publish on `127.0.0.1` only. Secrets are redeemed once into a mode-0600 `--env-file` that is deleted afterwards.
- **No public URL from the agent.** The node never reports a public URL and cannot mark a deployment live. Routing and readiness are decided by the control plane.
- **Protocol contracts.** `types.ts` and `pair-command.ts` mirror ProjectMind's `packages/personal-node-contracts`. Keep them identical when either side changes.
- **Version.** Heartbeats report `projectmind-agent@<version>+<hash of src/personal-node>`. The server uses it to tell when a computer runs an outdated node.
- **Standalone bundle.** `npm run build` also writes `dist/personal-node.mjs` (ESM, `node personal-node.mjs run`). ProjectMind serves that file at `/personal-node/agent.mjs` for computers set up with the older single-file command.

## Tests

```bash
npm test
```
