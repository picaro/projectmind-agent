import { spawn, type ChildProcess } from "node:child_process";
import { accessSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectedStudioReviewHost } from "./connected-studio-review-host.js";

const HOST_KEY = "__PROJECTMIND_CONNECTED_STUDIO_HOST__";
const BINDING = "__projectmindStudioHost";

type CdpMessage = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
};

function defaultChromeCandidates(): string[] {
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (process.platform === "win32") {
    const local = process.env.LOCALAPPDATA ?? "";
    const programFiles = process.env.PROGRAMFILES ?? "C:\\Program Files";
    const programFilesX86 = process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
    return [
      path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
    "/snap/bin/chromium",
  ];
}

async function waitFor<T>(signal: AbortSignal, read: () => Promise<T | null>): Promise<T> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const value = await read();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("Desktop Studio browser did not start");
}

export function resolveChromeBinary(candidates: string[] = defaultChromeCandidates()): string {
  for (const candidate of candidates) {
    try {
      accessSync(candidate);
      return candidate;
    } catch {
      // Try the next installed browser.
    }
  }
  throw new Error("Install Google Chrome to open the trusted Studio desktop shell");
}

export function studioOriginFromMcpUrl(mcpUrl: URL): string {
  return mcpUrl.origin;
}

export function studioAllowedOrigins(mcpUrl: URL, studioUrl: string): string[] {
  return [...new Set([new URL(studioUrl).origin, mcpUrl.origin])];
}

export function isLoopbackDebuggerUrl(debuggerUrl: string, port: number): boolean {
  try {
    const parsed = new URL(debuggerUrl);
    return (
      parsed.protocol === "ws:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      Number(parsed.port) === port
    );
  } catch {
    return false;
  }
}

function hostnameKey(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

function usesPathProductRouting(hostname: string): boolean {
  const host = hostnameKey(hostname);
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".vercel.app") ||
    host.endsWith(".now.sh")
  );
}

/** Open the Game Mind Studio surface so a product hop cannot drop the injected host. */
export function studioGameUrl(
  mcpUrl: URL,
  slug: string,
  domain: string | null = "game",
): string {
  const pathName = `/projects/${encodeURIComponent(slug)}/game`;
  const host = hostnameKey(mcpUrl.hostname);
  const games = domain !== "software" && domain !== "video";
  if (usesPathProductRouting(host)) {
    return `${mcpUrl.origin}${games ? "/games" : ""}${pathName}`;
  }
  if (games && (host === "projectm.dev" || host === "www.projectm.dev")) {
    return `https://games.projectm.dev${pathName}`;
  }
  if (!games && host.startsWith("games.")) {
    return `${mcpUrl.protocol}//${host.slice("games.".length)}${pathName}`;
  }
  return `${mcpUrl.origin}${pathName}`;
}

export function buildConnectedStudioInjectScript(
  host: ConnectedStudioReviewHost,
  allowedOrigins: string[],
): string {
  return `(() => {
    if (!${JSON.stringify(allowedOrigins)}.includes(location.origin)) return;
    if (window[${JSON.stringify(HOST_KEY)}]) return;
    const pending = new Map();
    window.__pmStudioResolve = (id, ok, value) => {
      const waiter = pending.get(id);
      if (!waiter) return;
      pending.delete(id);
      if (ok) waiter.resolve(value);
      else waiter.reject(new Error(typeof value === "string" ? value : "Desktop host request failed"));
    };
    const call = (method, args) => new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      pending.set(id, { resolve, reject });
      window.${BINDING}(JSON.stringify({ id, method, args }));
    });
    const host = Object.freeze({
      projectSlug: ${JSON.stringify(host.projectSlug)},
      deviceId: ${JSON.stringify(host.deviceId)},
      sessionId: ${JSON.stringify(host.sessionId)},
      engine: "GODOT",
      engineVersion: "4.4.1",
      capabilities: Object.freeze(${JSON.stringify([...host.capabilities])}),
      invoke: (request) => call("invoke", request),
      git: Object.freeze({
        inspect: () => call("git.inspect", null),
        revert: (operationId) => call("git.revert", operationId),
        recover: (operationId) => call("git.recover", operationId),
        deliver: (action) => call("git.deliver", action),
      }),
    });
    Object.defineProperty(window, ${JSON.stringify(HOST_KEY)}, {
      value: host,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  })();`;
}

class CdpClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: CdpMessage) => void; reject: (error: Error) => void }>();
  constructor(
    private readonly socket: WebSocket,
    private readonly onEvent: (message: CdpMessage) => void,
  ) {
    socket.addEventListener("message", (event) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(String(event.data)) as CdpMessage;
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message || "CDP error"));
        else waiter.resolve(message);
        return;
      }
      this.onEvent(message);
    });
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
}

async function dispatchHostCall(
  host: ConnectedStudioReviewHost,
  request: { method: string; args: unknown },
): Promise<unknown> {
  if (request.method === "invoke") return host.invoke(request.args as never);
  if (request.method === "git.inspect") return host.git.inspect();
  if (request.method === "git.revert") {
    await host.git.revert(String(request.args));
    return null;
  }
  if (request.method === "git.recover") {
    if (!host.git.recover) throw new Error("Unavailable capability");
    await host.git.recover(String(request.args));
    return null;
  }
  if (request.method === "git.deliver") {
    await host.git.deliver(request.args === "push" ? "push" : "commit");
    return null;
  }
  throw new Error("Unavailable capability");
}

async function pageOrigin(client: CdpClient): Promise<string> {
  const location = await client.send("Runtime.evaluate", {
    expression: "location.origin",
    returnByValue: true,
  });
  return String((location.result as { result?: { value?: unknown } } | undefined)?.result?.value ?? "");
}

/** Launch an isolated Chrome profile and inject the frozen review host into Studio. */
export async function openConnectedStudioDesktopShell(input: {
  studioUrl: string;
  allowedOrigins: string[];
  host: ConnectedStudioReviewHost;
  signal: AbortSignal;
}): Promise<{ close: () => Promise<void> }> {
  const chrome = resolveChromeBinary();
  const profile = await mkdtemp(path.join(tmpdir(), "pm-studio-chrome-"));
  const child: ChildProcess = spawn(
    chrome,
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--remote-allow-origins=*",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      input.studioUrl,
    ],
    { stdio: "ignore" },
  );
  const close = async () => {
    child.kill("SIGTERM");
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  };
  input.signal.addEventListener("abort", () => void close(), { once: true });
  try {
    const port = await waitFor(input.signal, async () => {
      try {
        const value = Number((await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/, 1)[0]);
        return Number.isInteger(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    });
    const page = await waitFor(input.signal, async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (!response.ok) return null;
        const pages = (await response.json()) as Array<{
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const pagesOnLoopback = pages.filter(
          (target) =>
            target.type === "page" &&
            !!target.webSocketDebuggerUrl &&
            isLoopbackDebuggerUrl(target.webSocketDebuggerUrl, port),
        );
        return (
          pagesOnLoopback.find((target) => {
            try {
              return input.allowedOrigins.includes(new URL(target.url ?? "").origin);
            } catch {
              return false;
            }
          }) ??
          pagesOnLoopback[0] ??
          null
        );
      } catch {
        return null;
      }
    });
    if (!page.webSocketDebuggerUrl) throw new Error("Desktop Studio browser did not start");
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Desktop Studio browser did not start")), {
        once: true,
      });
    });
    const inject = buildConnectedStudioInjectScript(input.host, input.allowedOrigins);
    let client: CdpClient;
    const install = async () => {
      if (!input.allowedOrigins.includes(await pageOrigin(client))) return;
      await client.send("Runtime.addBinding", { name: BINDING });
      await client.send("Runtime.evaluate", { expression: inject });
    };
    client = new CdpClient(socket, (message) => {
      if (message.method === "Page.frameNavigated") {
        const frame = message.params?.frame as { parentId?: string } | undefined;
        if (!frame?.parentId) void install().catch(() => {});
        return;
      }
      if (message.method !== "Runtime.bindingCalled") return;
      const payload = message.params?.payload;
      if (typeof payload !== "string") return;
      void (async () => {
        let id = "";
        try {
          if (!input.allowedOrigins.includes(await pageOrigin(client))) return;
          const request = JSON.parse(payload) as { id: string; method: string; args: unknown };
          id = request.id;
          const result = await dispatchHostCall(input.host, request);
          if (!input.allowedOrigins.includes(await pageOrigin(client))) return;
          await client.send("Runtime.evaluate", {
            expression: `window.__pmStudioResolve(${JSON.stringify(id)}, true, ${JSON.stringify(result ?? null)})`,
          });
        } catch (error) {
          if (!id) return;
          await client.send("Runtime.evaluate", {
            expression: `window.__pmStudioResolve(${JSON.stringify(id)}, false, ${JSON.stringify(
              error instanceof Error ? error.message : "Desktop host request failed",
            )})`,
          });
        }
      })();
    });
    await client.send("Runtime.enable");
    await client.send("Page.enable");
    await client.send("Runtime.addBinding", { name: BINDING });
    await client.send("Page.addScriptToEvaluateOnNewDocument", { source: inject });
    await client.send("Page.reload", { ignoreCache: true });
    await install().catch(() => {});
    return {
      close: async () => {
        socket.close();
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
