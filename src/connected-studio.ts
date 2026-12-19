import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  bindConnectedStudioReviewHost,
  nativeApprove,
} from "./connected-studio-review-host.js";
import {
  openGodotStudioConnection,
  selectGodotProject,
} from "./godot-studio-connection.js";
import {
  openConnectedStudioDesktopShell,
  studioAllowedOrigins,
  studioGameUrl,
} from "./connected-studio-desktop-shell.js";
import { createLocalGitAdapters } from "./local-git-adapters.js";
import { LocalGitSync } from "./local-git-sync.js";
import { runClaimedLocalEngineBuild, runLocalGodotWebExport } from "./local-engine-build.js";
import { collectMachineInfo } from "./machine.js";
import { callToolJson, connectMcpClient } from "./mcp-client.js";

export function studioMcpEndpointAllowed(mcpUrl: URL): boolean {
  if (mcpUrl.username || mcpUrl.password || mcpUrl.hash) return false;
  if (mcpUrl.protocol === "https:") return true;
  return (
    mcpUrl.protocol === "http:" &&
    (mcpUrl.hostname === "localhost" ||
      mcpUrl.hostname === "127.0.0.1" ||
      mcpUrl.hostname === "::1" ||
      mcpUrl.hostname === "[::1]")
  );
}

const HEARTBEAT_MS = 10_000;
const REQUEST_MS = 8_000;
const SESSION_MS = 15 * 60_000;
const PAIRING_MS = 2 * 60_000;

const projectSchema = z.object({ projectId: z.uuid(), slug: z.string() });
const projectContextSchema = z.object({
  project: z.object({ domain: z.string().nullable().optional() }).optional(),
});
const heartbeatSchema = z.object({
  projectId: z.uuid(),
  agentId: z.string().optional(),
  agent: z.object({
    id: z.string().optional(),
    enabled: z.literal(true),
    agent_key: z.string(),
    owner_user_email: z.string().min(1),
  }),
});

export async function runConnectedStudio(input: {
  mcpUrl: URL;
  apiKey: string;
  slug: string;
}) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  let client: Awaited<ReturnType<typeof connectMcpClient>> | undefined;
  let clearSession: (() => Promise<unknown>) | undefined;
  let terminal: ReturnType<typeof createInterface> | undefined;
  let sessionTimer: ReturnType<typeof setTimeout> | undefined;
  let pairingTimer: ReturnType<typeof setTimeout> | undefined;
  let desktopShell: { close: () => Promise<void> } | undefined;

  try {
    const connection = await connectMcpClient(input.mcpUrl, input.apiKey, {
      redirect: "error",
    });
    client = connection;
    const requestSignal = () =>
      AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_MS)]);
    const project = projectSchema.parse(
      await callToolJson(connection, "getCurrentProject", {}, requestSignal()),
    );
    if (project.slug !== input.slug) throw new Error("Unexpected project.");
    let projectDomain: string | null = "game";
    try {
      const context = projectContextSchema.parse(
        await callToolJson(
          connection,
          "getProjectContext",
          { projectSlug: project.slug },
          requestSignal(),
        ),
      );
      projectDomain = context.project?.domain ?? "game";
    } catch {
      projectDomain = "game";
    }

    const device = collectMachineInfo();
    let workerId: string | null = null;
    const heartbeat = async (paired: boolean, signal: AbortSignal) => {
      const response = heartbeatSchema.parse(
        await callToolJson(
          connection,
          "reportAgentHeartbeat",
          {
            name: device.host,
            kind: device.kind,
            platform: device.platform,
            agentKey: device.agentKey,
            projectSlug: project.slug,
            meta: {
              connectedStudio: {
                version: "1.0",
                projectId: project.projectId,
                deviceId: device.agentKey,
                status: paired ? "connected" : "disconnected",
              },
            },
          },
          signal,
        ),
      );
      if (
        response.projectId !== project.projectId ||
        response.agent.agent_key !== device.agentKey
      )
        throw new Error("Unexpected device registration.");
      workerId = response.agentId ?? response.agent.id ?? workerId;
    };

    await heartbeat(false, requestSignal());
    terminal = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const folder = await terminal.question("Godot project folder: ", {
      signal: abort.signal,
    });
    const root = await selectGodotProject(folder.trim());
    const approved = await terminal.question(
      "Allow ProjectMind to check the Godot editor status for " +
        JSON.stringify(root) +
        " in project " +
        project.slug +
        "? [y/N] ",
      { signal: abort.signal },
    );
    if (!/^y(es)?$/i.test(approved.trim())) return;

    pairingTimer = setTimeout(stop, PAIRING_MS);
    let paired = false;
    const editor = await openGodotStudioConnection(
      root,
      () => heartbeat(paired, requestSignal()),
      abort.signal,
    );
    console.log(
      "In the Godot ProjectMind dock, enter port %s and the one-time credential below.",
      editor.port,
    );
    console.log(editor.credential);
    if (!(await editor.connected)) return;
    paired = true;
    clearTimeout(pairingTimer);
    sessionTimer = setTimeout(stop, SESSION_MS);
    void editor.closed.then(stop, stop);
    const sessionId = randomUUID();
    const live = {
      projectSlug: project.slug,
      deviceId: device.agentKey,
      sessionId,
      revoked: false,
    };
    const git = new LocalGitSync(
      createLocalGitAdapters({
        root,
        authorize: () => heartbeat(true, requestSignal()),
        approve: (prompt) => nativeApprove(terminal!, prompt, abort.signal),
      }),
    );
    const host = bindConnectedStudioReviewHost({
      projectSlug: project.slug,
      deviceId: device.agentKey,
      sessionId,
      channel: editor,
      authorize: () => heartbeat(true, requestSignal()),
      approve: (command) =>
        nativeApprove(
          terminal!,
          "Approve native " + command + " for this Godot session?",
          abort.signal,
        ),
      signal: abort.signal,
      git: {
        inspect: () => git.review(),
        revert: (operationId) => git.revert(operationId),
        recover: (operationId) => git.recover(operationId),
        deliver: (action) => git.deliver(action),
      },
      live: () => live,
    });
    clearSession = async () => {
      live.revoked = true;
      await heartbeat(false, AbortSignal.timeout(REQUEST_MS));
    };
    await heartbeat(true, requestSignal());
    const studioUrl = studioGameUrl(input.mcpUrl, project.slug, projectDomain);
    const openDesktopShell = async () => {
      await desktopShell?.close().catch(() => {});
      desktopShell = await openConnectedStudioDesktopShell({
        studioUrl,
        allowedOrigins: studioAllowedOrigins(input.mcpUrl, studioUrl),
        host,
        signal: abort.signal,
      });
    };
    try {
      await openDesktopShell();
      console.log("Opened the trusted Studio desktop shell with this session's review host.");
    } catch {
      console.log("Studio desktop shell unavailable. Type open after installing Chrome.");
    }
    console.log(
      "Godot connected. Review stays on this computer. Type inspect, tree, play, stop, git, recover <id>, export, claim-build, open, or quit.",
    );
    const beat = (async () => {
      while (!abort.signal.aborted) {
        await delay(HEARTBEAT_MS, undefined, { signal: abort.signal });
        await heartbeat(true, requestSignal());
      }
    })();
    while (!abort.signal.aborted) {
      const raw = (await terminal.question("studio> ", { signal: abort.signal })).trim();
      const command = raw.toLowerCase();
      if (!command || command === "quit") break;
      try {
        if (command === "inspect") {
          console.log(
            JSON.stringify(
              await host.invoke({ command: "scene.list", params: { limit: 100 } }),
              null,
              2,
            ),
          );
        } else if (command === "tree") {
          console.log(
            JSON.stringify(
              await host.invoke({ command: "scene.tree", params: { limit: 1000 } }),
              null,
              2,
            ),
          );
        } else if (command === "play") {
          console.log(
            JSON.stringify(await host.invoke({ command: "play.start", params: {} }), null, 2),
          );
        } else if (command === "stop") {
          console.log(
            JSON.stringify(await host.invoke({ command: "play.stop", params: {} }), null, 2),
          );
        } else if (command === "git") {
          console.log(JSON.stringify(await host.git.inspect(), null, 2));
        } else if (command === "recover" || command.startsWith("recover ")) {
          const operationId = raw.slice(raw.toLowerCase().indexOf("recover") + "recover".length).trim();
          if (!operationId) throw new Error("Operation is not pending recovery");
          if (!host.git.recover) throw new Error("Unavailable capability");
          await host.git.recover(operationId);
          console.log("Recovered pending operation " + operationId);
        } else if (command === "open") {
          await openDesktopShell();
          console.log("Opened the trusted Studio desktop shell.");
        } else if (command === "export") {
          console.log(
            JSON.stringify(
              await runLocalGodotWebExport({
                root,
                authorize: () => heartbeat(true, requestSignal()),
                approve: () =>
                  nativeApprove(terminal!, "Approve native Web export for this Godot project?", abort.signal),
                signal: abort.signal,
              }),
              null,
              2,
            ),
          );
        } else if (command === "claim-build") {
          console.log(
            await runClaimedLocalEngineBuild({
              call: (name, args) => callToolJson(connection, name, args, requestSignal()),
              agentKey: device.agentKey,
              workerId,
              projectId: project.projectId,
              root,
              authorize: () => heartbeat(true, requestSignal()),
              approve: () =>
                nativeApprove(terminal!, "Approve native claimed local build for this project?", abort.signal),
              signal: abort.signal,
            }),
          );
        } else {
          console.log(
            "Unknown command. Use inspect, tree, play, stop, git, recover <id>, export, claim-build, open, or quit.",
          );
        }
      } catch {
        console.error("Operation refused or interrupted. Files are preserved.");
      }
    }
    abort.abort();
    await desktopShell?.close().catch(() => {});
    await beat.catch(() => {});
  } catch {
    if (!abort.signal.aborted) {
      console.error(
        "Studio connection failed. Check project pairing, folder access, and the Agent connection.",
      );
      process.exitCode = 1;
    }
  } finally {
    stop();
    clearTimeout(pairingTimer);
    clearTimeout(sessionTimer);
    await desktopShell?.close().catch(() => {});
    terminal?.close();
    await clearSession?.().catch(() => {});
    await client?.close().catch(() => {});
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}
