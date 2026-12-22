import { runConnectedStudio, studioMcpEndpointAllowed } from "./connected-studio.js";
import { config as loadEnv } from "dotenv";
import { resolve, dirname } from "node:path";
import { credentialEnvCandidates, resolveActiveCredentialEnvPath } from "./credential-env.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  collectCpuLoadPercent,
  collectMachineInfo,
  formatHeartbeatDone,
  normalizeMcpBaseUrl,
  sleep,
} from "./machine.js";
import { connectMcpClient, callToolJson, isMcpAuthRejectedError } from "./mcp-client.js";
import {
  AGENT_PROTOCOL_SUPPORTED_VERSIONS,
  AGENT_PROTOCOL_VERSION,
  callJobToolJson,
  claimLeaseGeneration,
} from "./job-fence.js";
import {
  claimNextRunnableJob,
  claimSpecificJob,
  executeClaimedJob,
  hasAnyAvailableRunner,
} from "./jobs.js";
import { syncGlobalCooldowns } from "./provider-pacing.js";
import { getClaudeUsageSnapshot } from "./claude-usage.js";
import { readLlmUsageMeta } from "./llm-stats.js";
import { parseAllowlist } from "./safety.js";
import { runHealthCheck } from "./health-check.js";
import { resolveManagedRoot } from "./managed-workspace.js";
import {
  formatManagedCheckoutPruneLog,
  MANAGED_CHECKOUT_PRUNE_INTERVAL_MS,
  pruneStaleManagedCheckouts,
  type ClassifyManagedCheckouts,
} from "./managed-checkout-prune.js";
import {
  parseTaskWorktreeMaxAgeMs,
  pruneStaleTaskWorktrees,
} from "./task-worktree.js";
import { getAgentBuildDate, getAgentVersion } from "./agent-version.js";
import {
  clearActiveJob,
  formatAgentShutdownFarewellMessage,
  getActiveJob,
  setActiveJob,
} from "./lease-keepalive.js";
import {
  detectInstall,
  isAutoUpdateEnabled,
  defaultRestart,
  maybeSelfUpdate,
  parseUpdateCheckIntervalMs,
} from "./self-update.js";
import { shouldRunSetupWizard, runSetupWizard } from "./setup-wizard.js";
import { openBrowser, runDeviceLogin } from "./device-login.js";
import { runNodeCommand } from "./personal-node/command.ts";
import {
  parseCliCommand,
  runSetupCommand,
  runLoginCommand,
  runDoctorCommand,
  runTestCommand,
  runRunnersCommand,
  runPruneWorktreesCommand,
  showHelp,
  showVersion,
} from "./cli-commands.js";
import { resolveAutoRunnerChainWithDiagnostics } from "./runners/resolve.js";
import {
  liveChildWorkerCount,
  parseExecJobArgs,
  resolveSelfSpawnSpec,
  stopAllChildWorkers,
} from "./child-jobs.js";
import { NodeSupervisor, shouldAutostartNode } from "./personal-node/supervisor.ts";
import {
  ContinuousTestCoordinator,
  continuousTestsEnabled,
  defaultRunnerDeps,
} from "./continuous-test-runner.js";
import { detectPlaywrightBrowsers, recordProjectWorkspace } from "./continuous-test-workspace.js";
import { detectBlender, type BlenderDiscoveryResult } from "./blender-discovery.js";
import { CONTINUOUS_TEST_AGENT_META_FLAG } from "./improvement-contracts/continuous-test-job.js";
import {
  PROJECTM_WORKFLOW_CAPABILITY,
  detectDocker,
  isProjectmWorkflowJob,
  runProjectmWorkflowJob,
} from "./projectm-workflow.js";
import { CachedEngineBuildDiscovery } from "./engine-build-capabilities.js";
import {
  EngineBuildCoordinator,
  createMcpEngineBuildApi,
  engineBuildsEnabled,
} from "./engine-build-runner.js";

/** `docker version` is slow; check it at most every 5 minutes for the heartbeat. */
let dockerCheck: { at: number; available: boolean } | null = null;
function cachedDockerAvailable(): boolean {
  if (!dockerCheck || Date.now() - dockerCheck.at > 5 * 60_000) {
    dockerCheck = { at: Date.now(), available: detectDocker() };
  }
  return dockerCheck.available;
}

/** `Blender --version` is cached for 5 minutes; exports BLENDER_BIN for child CLI runners. */
let blenderCheck: { at: number; result: BlenderDiscoveryResult } | null = null;
function cachedBlenderDiscovery(): BlenderDiscoveryResult {
  if (!blenderCheck || Date.now() - blenderCheck.at > 5 * 60_000) {
    const result = detectBlender();
    if (result.available && result.binaryPath && !process.env.BLENDER_BIN?.trim()) {
      process.env.BLENDER_BIN = result.binaryPath;
    }
    blenderCheck = { at: Date.now(), result };
  }
  return blenderCheck.result;
}

function classifyManagedCheckoutsFor(
  client: Client,
  agentKey: string,
): ClassifyManagedCheckouts {
  return async (paths) => {
    const response = await callToolJson<{
      decisions?: Array<{ path: string; action: "keep" | "delete"; reason: string }>;
    }>(client, "classifyManagedCheckouts", { agentKey, paths });
    return response.decisions ?? [];
  };
}

function logManagedCheckoutPrune(
  result: Awaited<ReturnType<typeof pruneStaleManagedCheckouts>>,
  emptyMessage: string | null,
): void {
  if (result.unavailable) {
    console.log(
      "Checkout prune skipped: this ProjectMind server does not classify managed checkouts yet.",
    );
    return;
  }
  const log = formatManagedCheckoutPruneLog(result);
  if (log) console.log(log);
  else if (emptyMessage) console.log(emptyMessage);
  for (const detail of result.details.filter(
    (line) => line.startsWith("failed") || line.startsWith("refused"),
  )) {
    console.error(detail);
  }
}

const cwd = process.cwd();
const execDir = dirname(process.execPath);

// Packaged zip: `.env` next to the binary or in cwd.
// Dev (`npm start` in mac-agent/): cwd `.env`, then parent repo `.env`.
for (const envFile of credentialEnvCandidates(cwd, execDir)) {
  loadEnv({ path: envFile });
}

const DEFAULT_MCP_URL = "http://localhost:8080/api/mcp";
const DEFAULT_HEARTBEAT_MS = 60_000;
const DEFAULT_JOB_POLL_MS = 5_000;
/**
 * Ceiling for the empty-queue backoff. Every claim is a billed function call
 * on the control plane; at a flat 5s an idle agent makes ~17k of them a day.
 */
const DEFAULT_JOB_POLL_MAX_MS = 30_000;

/**
 * Wait before the next claim after `emptyStreak` claims in a row found no
 * job: doubles from the base poll interval up to the ceiling, and drops back
 * to the base interval as soon as a job is claimed.
 */
export function idleClaimDelayMs(emptyStreak: number, baseMs: number, maxMs: number): number {
  if (emptyStreak <= 0) return baseMs;
  return Math.min(Math.max(baseMs, maxMs), baseMs * 2 ** Math.min(emptyStreak, 16));
}

export function buildMcpUrl(baseUrl: string, projectSlug?: string): URL {
  const url = new URL(normalizeMcpBaseUrl(baseUrl));
  if (projectSlug && !url.searchParams.has("projectSlug")) {
    url.searchParams.set("projectSlug", projectSlug);
  }
  return url;
}

export function parseIntervalMs(raw: string | undefined, fallback: number, min: number): number {
  if (!raw?.trim()) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Interval must be a number >= ${min} (milliseconds)`);
  }
  return Math.floor(value);
}

/** Operator-installed engines this computer can build with; re-probed every few minutes. */
const engineBuildDiscovery = new CachedEngineBuildDiscovery();
let lastEngineBuildIssues: string | null = null;

/**
 * Heartbeat `capabilities.engineBuild`, present only when Godot 4.4.1 and its
 * Web templates were verified on this computer (see engine-build-capabilities).
 */
export async function engineBuildCapability(
  enabled: boolean,
  discovery: Pick<CachedEngineBuildDiscovery, "get"> = engineBuildDiscovery,
): Promise<Record<string, unknown>> {
  if (!enabled) return {};
  const found = await discovery.get();
  const issues = found.issues.map((issue) => `[${issue.code}] ${issue.message}`).join(" ");
  if (issues !== lastEngineBuildIssues) {
    lastEngineBuildIssues = issues;
    if (found.advertisement) console.log("Engine builds: Godot 4.4.1 Web verified");
    else if (!found.issues.some((issue) => issue.code === "no_manifest" || issue.code === "unsupported_platform")) {
      console.log(`Engine builds: not advertised. ${issues}`);
    }
  }
  return found.advertisement ? { engineBuild: found.advertisement } : {};
}

/**
 * Returns the agent's server-side meta (so callers can react to e.g. a pending
 * health-check request) and its row id, which engine build claims name as workerId.
 */
async function reportHeartbeat(
  client: Client,
  agentVersion: string,
  agentBuildDate: string | null,
): Promise<{ meta: Record<string, unknown> | null; agentId: string | null }> {
  const info = collectMachineInfo();
  const done = formatHeartbeatDone(info);
  console.log(`Reporting: ${done}`);

  const llmUsage = await readLlmUsageMeta().catch(() => null);
  const cpuLoadPercent = await collectCpuLoadPercent();
  const install = detectInstall();
  const claudeUsage = await getClaudeUsageSnapshot().catch(() => null);

  const meta: Record<string, unknown> = {
    agentVersion,
    installKind: install.kind,
    protocolVersion: AGENT_PROTOCOL_VERSION,
    supportedProtocolVersions: [...AGENT_PROTOCOL_SUPPORTED_VERSIONS],
  };
  if (agentBuildDate) meta.agentBuildDate = agentBuildDate;
  if (llmUsage) meta.llmUsage = llmUsage;
  if (cpuLoadPercent != null) meta.cpuLoadPercent = cpuLoadPercent;
  if (claudeUsage) meta.claudeUsage = claudeUsage;

  // Advertise that this agent can clone projects itself. The control plane
  // gates managed workspaces on this capability rather than on a version
  // string, so an agent that has not been updated keeps today's behaviour
  // exactly.
  meta.managedWorkspaceRoot = resolveManagedRoot();
  const continuousTests = continuousTestsEnabled();
  // continuousTestMedia: forces screenshot/video capture and uploads large
  // files straight to storage (the control plane shows an "update" hint otherwise).
  const blender = cachedBlenderDiscovery();
  meta.capabilities = {
    managedClone: true,
    continuousTests,
    continuousTestMedia: continuousTests,
    // .projectm CI scripts run directly on this Mac (image publishes need its Docker).
    [PROJECTM_WORKFLOW_CAPABILITY]: true,
    docker: cachedDockerAvailable(),
    blender: blender.available,
    ...(await engineBuildCapability(engineBuildsEnabled())),
  };
  // The control plane only targets idle-time browser tests at agents that set
  // this flag AND have the human "Allow Playwright" toggle on.
  meta[CONTINUOUS_TEST_AGENT_META_FLAG] = continuousTests;
  const playwrightAvailable = detectPlaywrightBrowsers();
  if (playwrightAvailable !== null) meta.playwrightAvailable = playwrightAvailable;
  meta.blenderAvailable = blender.available;
  meta.blenderVersion = blender.version;

  const response = await callToolJson<{
    agentId?: string;
    agent?: { id?: string; meta?: Record<string, unknown> | null };
    cooldowns?: Array<{ runner: string; cooldown_until: string | null }>;
  }>(client, "reportAgentHeartbeat", {
      name: info.host,
      agentKey: info.agentKey,
      kind: info.kind,
      platform: info.platform,
      meta,
    },
  );

  // Sync server cooldowns/disabled markers without claiming a job.
  if (response.cooldowns) {
    syncGlobalCooldowns(response.cooldowns);
  }

  const loadPart = cpuLoadPercent != null ? ` CPU=${cpuLoadPercent}%` : "";
  if (llmUsage && Object.keys(llmUsage.byLlm).length > 0) {
    const top = Object.entries(llmUsage.byLlm)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([k, n]) => `${k}=${n}`)
      .join(", ");
    console.log(`Heartbeat stored.${loadPart} v=${agentVersion} LLM usage: ${top}`);
  } else {
    console.log(`Heartbeat stored.${loadPart} v=${agentVersion}`);
  }

  return {
    meta: response.agent?.meta ?? null,
    agentId: response.agentId ?? response.agent?.id ?? null,
  };
}

/**
 * Health-check mode: the Agents page sets `meta.healthCheckRequestedAt` on this agent's row
 * to ask it to probe every configured model runner. Picked up from the heartbeat response so
 * no extra polling channel is needed. Skips (and retries on the next heartbeat) while a job
 * is running so it never contends with task execution.
 */
export async function maybeRunHealthCheck(
  client: Client,
  agentMeta: Record<string, unknown> | null,
  agentKey: string,
  state: { busy: boolean; lastHealthCheckRequestedAt: string | null },
): Promise<void> {
  const requestedAt = agentMeta?.healthCheckRequestedAt;
  if (typeof requestedAt !== "string" || !requestedAt) return;
  if (requestedAt === state.lastHealthCheckRequestedAt) return;
  if (state.busy) return; // retried on the next heartbeat once idle

  state.busy = true;
  state.lastHealthCheckRequestedAt = requestedAt;
  console.log("Health check requested — probing all configured model runners…");
  try {
    const results = await runHealthCheck();
    const summary =
      results.map((r) => `${r.runner}=${r.ok ? "ok" : "fail"}`).join(", ") ||
      "no runners configured";
    console.log(`Health check complete: ${summary}`);
    await callToolJson(client, "reportAgentHealthCheck", {
      agentKey,
      requestedAt,
      results,
    });
  } catch (err) {
    console.error("Health check failed:", err instanceof Error ? err.message : err);
  } finally {
    state.busy = false;
  }
}

function showStartupBanner(
  agentVersion: string,
  agentBuildDate: string | null,
  availableRunners: string[],
): void {
  console.log("\n╔═══════════════════════════════════════════════════════════╗");
  console.log(`║  ProjectMind Agent v${agentVersion.padEnd(37)}║`);
  if (agentBuildDate) {
    console.log(`║  Build: ${agentBuildDate.substring(0, 43).padEnd(48)}║`);
  }
  console.log("╚═══════════════════════════════════════════════════════════╝\n");
  
  if (availableRunners.length > 0) {
    console.log("Available runners:");
    availableRunners.forEach(r => console.log(`  ✓ ${r}`));
  } else {
    console.log("⚠️  No runners available - run 'projectmind-agent doctor' for help");
  }
  console.log();
}

async function main(): Promise<void> {
  const agentVersion = getAgentVersion();
  const agentBuildDate = getAgentBuildDate();
  
  // Handle CLI commands
  const { command, args } = parseCliCommand(process.argv.slice(2));
  const envPath = await resolveActiveCredentialEnvPath(cwd, execDir);
  
  if (command === "help") {
    showHelp(agentVersion);
    return;
  }
  
  if (command === "version") {
    showVersion(agentVersion, agentBuildDate);
    return;
  }
  
  if (command === "setup") {
    const exitCode = await runSetupCommand(envPath);
    process.exit(exitCode);
  }

  if (command === "login") {
    const exitCode = await runLoginCommand(envPath, args);
    process.exit(exitCode);
  }
  
  if (command === "doctor") {
    const exitCode = await runDoctorCommand(envPath);
    process.exit(exitCode);
  }
  
  if (command === "test") {
    const exitCode = await runTestCommand();
    process.exit(exitCode);
  }
  
  if (command === "runners") {
    const exitCode = await runRunnersCommand();
    process.exit(exitCode);
  }

  if (command === "prune-worktrees") {
    const exitCode = await runPruneWorktreesCommand();
    process.exit(exitCode);
  }

  if (command === "node") {
    const exitCode = await runNodeCommand(args, process.env, {
      stdout: (line) => process.stdout.write(line),
      stderr: (line) => process.stderr.write(line),
      pair: { openUrl: openBrowser },
    });
    process.exit(exitCode);
  }
  
  // Check if setup wizard should run (only when starting agent normally)
  if (!command) {
    const needsSetup = await shouldRunSetupWizard(envPath);
    if (needsSetup) {
      console.log("\n⚠️  Configuration missing or incomplete.");
      console.log("\nRun setup wizard now? [Y/n] ");
      
      // Simple prompt for setup
      const response = await new Promise<string>((resolve) => {
        process.stdin.once("data", (data) => {
          resolve(data.toString().trim());
        });
      });
      
      if (!response || response.toLowerCase() === "y" || response.toLowerCase() === "yes") {
        const result = await runSetupWizard(envPath);
        if (!result.success) {
          console.log("\nSetup incomplete. Exiting.");
          process.exit(1);
        }
        console.log("\nStarting agent...\n");
        // Reload env after setup
        loadEnv({ path: envPath });
      } else {
        console.log("\nSetup skipped. Note: agent may not work without proper configuration.");
        console.log("Run 'projectmind-agent setup' when ready.\n");
      }
    }
  }
  
  let apiKey = process.env.IMEMORY_API_KEY?.trim() || process.env.MCP_API_KEY?.trim();
  if (!apiKey) {
    console.error("\n❌ Missing IMEMORY_API_KEY (or MCP_API_KEY).");
    console.error("Create a project API key in ProjectMind settings.\n");
    console.error("Run 'projectmind-agent setup' to configure.\n");
    process.exit(1);
  }

  let mcpUrl = buildMcpUrl(
    process.env.IMEMORY_MCP_URL?.trim() || DEFAULT_MCP_URL,
    process.env.IMEMORY_PROJECT_SLUG?.trim() || process.env.MCP_PROJECT_SLUG?.trim(),
  );

  if (command === "studio") {
    const [slug] = args;
    if (args.length !== 1 || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || !process.stdin.isTTY || !process.stdout.isTTY) {
      console.error("Run projectmind-agent studio <project-slug> from a local interactive terminal.");
      process.exitCode = 1;
      return;
    }
    if (!studioMcpEndpointAllowed(mcpUrl)) {
      console.error("Connected Studio requires HTTPS, or HTTP on localhost for development.");
      process.exitCode = 1;
      return;
    }
    mcpUrl.searchParams.set("projectSlug", slug);
    await runConnectedStudio({ mcpUrl, apiKey, slug });
    return;
  }

  if (command === "prune-checkouts") {
    const pruneInfo = collectMachineInfo();
    console.log(`Pruning managed checkouts under ${resolveManagedRoot()} as ${pruneInfo.agentKey}…`);
    const pruneClient = await connectMcpClient(mcpUrl, apiKey);
    try {
      const result = await pruneStaleManagedCheckouts({
        managedRoot: resolveManagedRoot(),
        classify: classifyManagedCheckoutsFor(pruneClient, pruneInfo.agentKey),
      });
      logManagedCheckoutPrune(result, "No managed checkouts to prune.");
      if (result.failed > 0) process.exitCode = 1;
    } catch (err) {
      console.error("Checkout prune failed:", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    } finally {
      await pruneClient.close().catch(() => {});
    }
    return;
  }

  if (command === "exec-job") {
    const parsed = parseExecJobArgs(args);
    if ("error" in parsed) {
      console.error(parsed.error);
      process.exit(1);
    }
    const info = collectMachineInfo();
    console.log(`exec-job ${parsed.jobId} as ${info.agentKey}`);
    const client = await connectMcpClient(mcpUrl, apiKey);
    const shutdownExec = async (signal: string) => {
      console.log(`exec-job shutting down (${signal})`);
      await stopAllChildWorkers();
      await client.close().catch(() => {});
      process.exit(1);
    };
    process.on("SIGINT", () => {
      void shutdownExec("SIGINT");
    });
    process.on("SIGTERM", () => {
      void shutdownExec("SIGTERM");
    });
    try {
      const claimed = await claimSpecificJob(client, info.agentKey, parsed.jobId);
      if (!claimed) {
        console.error("claimAgentJob returned no job");
        process.exit(1);
      }
      if (isProjectmWorkflowJob(claimed.job)) {
        await runProjectmWorkflowJob(client, claimed.job, info.agentKey, claimed.projectmWorkflow);
        return;
      }
      await executeClaimedJob(
        client,
        claimed.job,
        info.agentKey,
        claimed.taskWorkspace,
        claimed.repository,
        claimed.managedWorkspace,
        claimed.gitCredentials,
        claimed.modelGateway,
        {
          delegation: claimed.delegation,
          mcp: { url: mcpUrl.href, apiKey },
          gitIdentity: claimed.gitIdentity,
        },
      );
    } catch (err) {
      console.error("exec-job failed:", err instanceof Error ? err.message : err);
      process.exit(1);
    } finally {
      await client.close().catch(() => {});
    }
    return;
  }
  const heartbeatMs = parseIntervalMs(
    process.env.IMEMORY_HEARTBEAT_INTERVAL_MS,
    DEFAULT_HEARTBEAT_MS,
    5_000,
  );
  const jobPollMs = parseIntervalMs(
    process.env.IMEMORY_JOB_POLL_INTERVAL_MS,
    DEFAULT_JOB_POLL_MS,
    1_000,
  );
  const jobPollMaxMs = parseIntervalMs(
    process.env.IMEMORY_JOB_POLL_MAX_INTERVAL_MS,
    DEFAULT_JOB_POLL_MAX_MS,
    1_000,
  );

  const allowlist = parseAllowlist(process.env.IMEMORY_WORKSPACE_ALLOWLIST);
  const info = collectMachineInfo();
  const install = detectInstall();
  const autoUpdate = isAutoUpdateEnabled();
  const updateCheckMs = autoUpdate ? parseUpdateCheckIntervalMs() : Number.POSITIVE_INFINITY;
  let lastUpdateCheckAt = 0;
  
  // Get available runners for startup banner
  const { chain } = await resolveAutoRunnerChainWithDiagnostics();
  showStartupBanner(agentVersion, agentBuildDate, chain);

  console.log("Configuration:");
  console.log(`  MCP URL: ${mcpUrl.href}`);
  console.log(`  Agent key: ${info.agentKey}`);
  console.log(`  Install: ${install.kind}`);
  console.log(`  Heartbeat: ${heartbeatMs}ms`);
  console.log(`  Job poll: ${jobPollMs}ms (backs off to ${jobPollMaxMs}ms while idle)`);
  console.log(`  Auto-update: ${autoUpdate ? "on" : "off"}`);
  
  if (allowlist.length === 0) {
    console.warn("\n⚠️  Warning: IMEMORY_WORKSPACE_ALLOWLIST is empty");
    console.warn("   Managed workspaces (~/.imemory/workspaces) still work; set an allowlist for extra roots.\n");
  } else {
    console.log(`  Workspaces: ${allowlist.length} path(s)`);
  }
  
  let nodeSupervisor: NodeSupervisor | null = null;
  // The new agent starts its own node: stop this one (and its tunnel) before spawning it.
  const restartAfterNode = (install: Parameters<typeof defaultRestart>[0]) => {
    void (nodeSupervisor?.stop() ?? Promise.resolve()).finally(() => defaultRestart(install));
  };
  if (shouldAutostartNode(process.env)) {
    console.log("  Local cloud node: on (this computer is paired)");
    nodeSupervisor = new NodeSupervisor({ spec: resolveSelfSpawnSpec(["node", "run"]) });
    nodeSupervisor.start();
  } else {
    console.log(
      process.env.IMEMORY_PERSONAL_NODE_AUTOSTART?.trim() === "0"
        ? "  Local cloud node: off (IMEMORY_PERSONAL_NODE_AUTOSTART=0)"
        : "  Local cloud node: not paired (run `projectmind-agent node pair` to host apps here)",
    );
  }

  console.log("\nPress Ctrl+C to stop\n");

  // Drop orphaned task worktrees left behind when control-plane "cleanup"
  // only marked DB rows cleaned (paths live on this Mac, not the server).
  try {
    const managedRoot = resolveManagedRoot();
    const maxAgeMs = parseTaskWorktreeMaxAgeMs(
      process.env.IMEMORY_TASK_WORKTREE_MAX_AGE_MS,
    );
    const pruned = await pruneStaleTaskWorktrees({ managedRoot, maxAgeMs });
    if (pruned.scanned > 0) {
      const freedMb = Math.round(pruned.bytesFreedEstimate / (1024 * 1024));
      console.log(
        `Task worktree prune: scanned=${pruned.scanned} removed=${pruned.removed}` +
          (pruned.failed ? ` failed=${pruned.failed}` : "") +
          (freedMb > 0 ? ` (~${freedMb}MB sampled)` : "") +
          ` (maxAge=${maxAgeMs}ms under ${managedRoot}/.pm-task-workspaces)`,
      );
    }
  } catch (err) {
    console.warn(
      "Task worktree prune skipped:",
      err instanceof Error ? err.message : err,
    );
  }

  if (autoUpdate) {
    try {
      const update = await maybeSelfUpdate(mcpUrl, { busy: false, restart: restartAfterNode });
      lastUpdateCheckAt = Date.now();
      if (update.updated) {
        await nodeSupervisor?.stop();
        return;
      }
      console.log(`Auto-update: ${update.detail}`);
    } catch (err) {
      console.error("Auto-update check on start failed:", err instanceof Error ? err.message : err);
    }
  }

  let client: Client;
  try {
    client = await connectMcpClient(mcpUrl, apiKey);
  } catch (err) {
    if (!isMcpAuthRejectedError(err)) throw err;
    console.error(
      "\nProjectMind rejected the saved API key. It is missing, revoked, or expired.",
    );
    if (!process.stdin.isTTY && !process.stdout.isTTY) {
      console.error(`Run \`projectmind-agent login\` to replace the key in ${envPath}, then start again.\n`);
      process.exit(1);
    }
    console.error(`Starting browser login. The new key is written to ${envPath}\n`);
    const login = await runDeviceLogin({ envPath, mcpUrl: mcpUrl.href });
    if (!login.success || !login.apiKey) {
      process.exit(1);
    }
    apiKey = login.apiKey;
    if (login.projectSlug) {
      mcpUrl = buildMcpUrl(mcpUrl.origin + mcpUrl.pathname, login.projectSlug);
    }
    client = await connectMcpClient(mcpUrl, apiKey);
  }
  const continuousTests = new ContinuousTestCoordinator({
    deps: defaultRunnerDeps((name, toolArgs) => callToolJson(client, name, toolArgs), info.agentKey),
    enabled: continuousTestsEnabled(),
    claimIntervalMs: parseIntervalMs(process.env.IMEMORY_CONTINUOUS_TEST_POLL_MS, 30_000, 5_000),
  });
  console.log(`  Continuous tests: ${continuousTests.enabled ? "on (idle only)" : "off"}`);
  /** This computer's `project_agents.id`, from the latest heartbeat. */
  let agentId: string | null = null;
  const engineBuilds = new EngineBuildCoordinator({
    api: createMcpEngineBuildApi({
      call: (name, toolArgs) => callToolJson(client, name, toolArgs),
      agentKey: info.agentKey,
      workerId: () => agentId,
    }),
    discovery: engineBuildDiscovery,
    hasWorkerId: () => agentId !== null,
    enabled: engineBuildsEnabled(),
    claimIntervalMs: parseIntervalMs(process.env.IMEMORY_ENGINE_BUILD_POLL_MS, 30_000, 5_000),
  });
  console.log(
    `  Engine builds: ${engineBuilds.enabled ? "on when Godot is verified (idle only)" : "off (IMEMORY_ENGINE_BUILDS=1 turns them on)"}`,
  );
  try {
    const orphans = await continuousTests.reconcileOrphans();
    if (orphans > 0) console.log(`Continuous tests: cleaned ${orphans} orphaned run(s) from a previous start`);
  } catch (err) {
    console.warn("Continuous test orphan cleanup skipped:", err instanceof Error ? err.message : err);
  }
  let stopping = false;
  // busy also gates health-check mode, so job polling and health checks never overlap.
  const runState = { busy: false, lastHealthCheckRequestedAt: null as string | null };
  let heartbeatInFlight = false;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  const shutdown = async (signal = "shutdown") => {
    if (stopping) return;
    stopping = true;
    console.log("\nShutting down…");
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    const active = getActiveJob();
    if (active) {
      const message = formatAgentShutdownFarewellMessage({
        jobId: active.jobId,
        signal,
      });
      console.error(message);
      try {
        await callJobToolJson(
          client,
          "appendAgentJobEvent",
          {
            jobId: active.jobId,
            agentKey: active.agentKey,
            message,
            kind: "error",
          },
          active.leaseGeneration,
        );
      } catch (err) {
        console.error(
          "Failed to report shutdown farewell:",
          err instanceof Error ? err.message : err,
        );
      }
      clearActiveJob(active.jobId);
    }
    await engineBuilds.shutdown();
    await continuousTests.shutdown();
    await Promise.all([stopAllChildWorkers(), nodeSupervisor?.stop()]);
    await client.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("unhandledRejection", (reason) => {
    console.error(
      "Unhandled rejection (continuing):",
      reason instanceof Error ? reason.stack ?? reason.message : reason,
    );
  });

  // Heartbeat on its own timer so long-running jobs still mark the agent online.
  heartbeatTimer = setInterval(() => {
    if (stopping || heartbeatInFlight) return;
    heartbeatInFlight = true;
    void reportHeartbeat(client, agentVersion, agentBuildDate)
      .then((beat) => {
        agentId = beat.agentId ?? agentId;
        return maybeRunHealthCheck(client, beat.meta, info.agentKey, runState);
      })
      .catch((err) => {
        console.error("Heartbeat failed:", err instanceof Error ? err.message : err);
      })
      .finally(() => {
        heartbeatInFlight = false;
      });
  }, heartbeatMs);

  let lastCheckoutPruneAt = 0;
  const pruneCheckouts = async (force: boolean) => {
    if (
      runState.busy ||
      liveChildWorkerCount() > 0 ||
      continuousTests.isRunning() ||
      engineBuilds.isRunning()
    ) {
      return;
    }
    const now = Date.now();
    if (!force && now - lastCheckoutPruneAt < MANAGED_CHECKOUT_PRUNE_INTERVAL_MS) return;
    lastCheckoutPruneAt = now;
    try {
      const result = await pruneStaleManagedCheckouts({
        managedRoot: resolveManagedRoot(),
        classify: classifyManagedCheckoutsFor(client, info.agentKey),
      });
      logManagedCheckoutPrune(result, null);
    } catch (err) {
      console.warn("Checkout prune skipped:", err instanceof Error ? err.message : err);
    }
  };

  // Initial heartbeat before the first poll.
  try {
    const beat = await reportHeartbeat(client, agentVersion, agentBuildDate);
    agentId = beat.agentId ?? agentId;
    await maybeRunHealthCheck(client, beat.meta, info.agentKey, runState);
  } catch (err) {
    console.error("Initial heartbeat failed:", err instanceof Error ? err.message : err);
  }
  await pruneCheckouts(true);

  let pollCount = 0;
  /** Claim attempts in a row that came back empty (or were skipped); drives the backoff. */
  let emptyClaims = 0;

  while (!stopping) {
    try {
      if (!runState.busy) {
        const now = Date.now();
        if (
          autoUpdate &&
          !continuousTests.isRunning() &&
          !engineBuilds.isRunning() &&
          now - lastUpdateCheckAt >= updateCheckMs
        ) {
          lastUpdateCheckAt = now;
          const update = await maybeSelfUpdate(mcpUrl, { busy: false, restart: restartAfterNode });
          if (update.updated) {
            // Restart scheduled by self-update; stop heartbeats and yield.
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            await nodeSupervisor?.stop();
            return;
          }
          if (pollCount === 0 || update.detail !== `up to date (${agentVersion})`) {
            console.log(`Auto-update: ${update.detail}`);
          }
        }

        pollCount += 1;
        if (pollCount === 1 || pollCount % 12 === 0) {
          console.log(`Polling for jobs… (#${pollCount})`);
        }
        await pruneCheckouts(false);

        // With every runner in cooldown/disabled the host still claims: the
        // server then hands out only CI workflow jobs (scripts, no model), so
        // one cooled-down runner no longer stops this machine's CI too.
        // Claiming is not a safe side channel for cooldown sync — that happens on heartbeat.
        const runnersReady = await hasAnyAvailableRunner();
        if (!runnersReady && (pollCount === 1 || pollCount % 12 === 0)) {
          console.log("All runners in cooldown/disabled — claiming CI workflow jobs only");
        }
        const claimed = await claimNextRunnableJob(client, info.agentKey, runnersReady);
        emptyClaims = claimed ? 0 : emptyClaims + 1;
        if (claimed) {
          const {
            job,
            taskWorkspace,
            repository,
            managedWorkspace,
            gitCredentials,
            modelGateway,
          } = claimed;
          runState.busy = true;
          if (continuousTests.isRunning()) {
            console.log("User job arrived — stopping the idle-time test run first");
            await continuousTests.preemptForUserJob();
          }
          recordProjectWorkspace({
            projectId: job.project_id,
            projectSlug: managedWorkspace?.projectSlug ?? null,
            localDirectory:
              taskWorkspace?.baseLocalPath || managedWorkspace?.localPath || job.local_directory,
          });
          console.log("─".repeat(60));
          console.log(
            `Claimed job ${job.id}\n` +
              `  runner=${job.runner}\n` +
              `  task=${job.task_id}\n` +
              `  cwd=${job.local_directory}\n` +
              `  promptChars=${job.prompt?.length ?? 0}` +
              (taskWorkspace ? `\n  taskWorkspace=${taskWorkspace.status}` : ""),
          );
          console.log("─".repeat(60));
          try {
            if (isProjectmWorkflowJob(job)) {
              setActiveJob(job.id, info.agentKey, claimLeaseGeneration(job));
              try {
                await runProjectmWorkflowJob(client, job, info.agentKey, claimed.projectmWorkflow);
              } finally {
                clearActiveJob(job.id);
              }
            } else {
              await executeClaimedJob(
                client,
                job,
                info.agentKey,
                taskWorkspace,
                repository,
                managedWorkspace,
                gitCredentials,
                modelGateway,
                {
                  delegation: claimed.delegation,
                  mcp: { url: mcpUrl.href, apiKey },
                  gitIdentity: claimed.gitIdentity,
                },
              );
            }
            console.log(`Job ${job.id} finished OK.`);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            console.error(`Job ${job.id} unhandled error:`, errMsg);
            try {
              await callJobToolJson(
                client,
                "appendAgentJobEvent",
                {
                  jobId: job.id,
                  agentKey: info.agentKey,
                  message: `Worker unhandled error: ${errMsg}`,
                  kind: "error",
                },
                claimLeaseGeneration(job),
              );
              await callJobToolJson(
                client,
                "completeAgentJob",
                {
                  jobId: job.id,
                  agentKey: info.agentKey,
                  status: "failed",
                  error: errMsg,
                  updateTask: false,
                },
                claimLeaseGeneration(job),
              );
            } catch (reportErr) {
              console.error(`Failed to report job ${job.id} error to server:`, reportErr);
            }
          } finally {
            runState.busy = false;
            console.log("Ready for next job.");
          }
        }

        // Idle and no idle-time test running → at most one engine build, run to
        // completion here (busy blocks job claims and health checks meanwhile).
        if (
          !runState.busy &&
          !stopping &&
          liveChildWorkerCount() === 0 &&
          !continuousTests.isRunning()
        ) {
          runState.busy = true;
          try {
            const built = await engineBuilds.maybeClaimAndRun();
            if (built) console.log(`Engine build ${built.status}${built.errorCode ? ` (${built.errorCode})` : ""}.`);
          } finally {
            runState.busy = false;
          }
        }

        // Idle: no user job, health check, or child worker → at most one background test run.
        if (!runState.busy && !stopping && liveChildWorkerCount() === 0) {
          const run = await continuousTests.maybeClaimAndStart();
          if (run) {
            console.log(
              `Idle-time test run ${run.payload.runId} started (${run.payload.environment}/${run.payload.suite})`,
            );
          }
        }
      }
    } catch (err) {
      console.error("Loop failed:", err instanceof Error ? err.message : err);
      await client.close().catch(() => {});
      try {
        console.log("Reconnecting…");
        client = await connectMcpClient(mcpUrl, apiKey);
        console.log("Reconnected.");
      } catch (reconnectErr) {
        console.error(
          "Reconnect failed:",
          reconnectErr instanceof Error ? reconnectErr.message : reconnectErr,
        );
      }
    }

    if (stopping) break;
    await sleep(idleClaimDelayMs(emptyClaims, jobPollMs, jobPollMaxMs));
  }
}

if (!process.env.VITEST) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
