import { spawn, type ChildProcess } from "node:child_process";
import { accessSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConnectedStudioReviewHost } from "./connected-studio-review-host.js";

const HOST_KEY = "__PROJECTMIND_CONNECTED_STUDIO_HOST__";
const BINDING = "__projectmindStudioHost";
const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

type CdpMessage = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
    server.on("error", reject);
  });
}

async function waitForJson(url: string, signal: AbortSignal): Promise<unknown> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {
      // Chrome is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error("Desktop Studio browser did not start");
}

export function resolveChromeBinary(candidates: string[] = CHROME_CANDIDATES): string {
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

function usesPathProductRouting(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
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
  const path = `/projects/${encodeURIComponent(slug)}/game`;
  const host = mcpUrl.hostname.toLowerCase();
  const games = domain !== "software" && domain !== "video";
  if (usesPathProductRouting(host)) {
    return `${mcpUrl.origin}${games ? "/games" : ""}${path}`;
  }
  if (games && (host === "projectm.dev" || host === "www.projectm.dev")) {
    return `https://games.projectm.dev${path}`;
  }
  if (!games && host.startsWith("games.")) {
    return `${mcpUrl.protocol}//${host.slice("games.".length)}${path}`;
  }
  return `${mcpUrl.origin}${path}`;
}

export function buildConnectedStudioInjectScript(host: ConnectedStudioReviewHost): string {
  return `(() => {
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
    if (window[${JSON.stringify(HOST_KEY)}]) return;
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
      const message = JSON.parse(String(event.data)) as CdpMessage;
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

/** Launch an isolated Chrome profile and inject the frozen review host into Studio. */
export async function openConnectedStudioDesktopShell(input: {
  studioUrl: string;
  host: ConnectedStudioReviewHost;
  signal: AbortSignal;
}): Promise<{ close: () => Promise<void> }> {
  const chrome = resolveChromeBinary();
  const port = await freePort();
  const profile = await mkdtemp(path.join(tmpdir(), "pm-studio-chrome-"));
  const child: ChildProcess = spawn(
    chrome,
    [
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${port}`,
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
    const pages = (await waitForJson(`http://127.0.0.1:${port}/json/list`, input.signal)) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const page = pages.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
    if (!page?.webSocketDebuggerUrl) throw new Error("Desktop Studio browser did not start");
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Desktop Studio browser did not start")), {
        once: true,
      });
    });
    const client = new CdpClient(socket, (message) => {
      if (message.method !== "Runtime.bindingCalled") return;
      const payload = message.params?.payload;
      if (typeof payload !== "string") return;
      void (async () => {
        let id = "";
        try {
          const request = JSON.parse(payload) as { id: string; method: string; args: unknown };
          id = request.id;
          const result = await dispatchHostCall(input.host, request);
          await client.send("Runtime.evaluate", {
            expression: `window.__pmStudioResolve(${JSON.stringify(id)}, true, ${JSON.stringify(result ?? null)})`,
          });
        } catch (error) {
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
    const inject = buildConnectedStudioInjectScript(input.host);
    await client.send("Page.addScriptToEvaluateOnNewDocument", { source: inject });
    await client.send("Page.reload", { ignoreCache: true });
    // Product hops (apex ↔ games subdomain, or /games path) replace the document.
    // Reinstall the frozen host on the settled Studio page.
    const settleUntil = Date.now() + 4_000;
    let lastHref = "";
    while (Date.now() < settleUntil) {
      input.signal.throwIfAborted();
      const location = await client.send("Runtime.evaluate", {
        expression: "location.href",
        returnByValue: true,
      });
      const href = String(location.result?.result?.value ?? "");
      if (href && href !== lastHref) {
        lastHref = href;
        await client.send("Runtime.addBinding", { name: BINDING });
        await client.send("Runtime.evaluate", { expression: inject });
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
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
