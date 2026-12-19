import { describe, expect, it } from "vitest";
import {
  buildConnectedStudioInjectScript,
  isLoopbackDebuggerUrl,
  resolveChromeBinary,
  studioAllowedOrigins,
  studioGameUrl,
  studioOriginFromMcpUrl,
} from "./connected-studio-desktop-shell.js";
import { studioMcpEndpointAllowed } from "./connected-studio.js";

const host = {
  projectSlug: "game",
  deviceId: "paired-agent-key",
  sessionId: "session",
  engine: "GODOT" as const,
  engineVersion: "4.4.1" as const,
  capabilities: ["scene.list"],
  invoke: async () => ({}),
  git: {
    inspect: async () => ({}),
    revert: async () => {},
    deliver: async () => {},
  },
};

describe("Connected Studio desktop shell", () => {
  it("derives the Studio origin from the MCP URL and never from page input", () => {
    const mcpUrl = new URL("https://projectm.dev/api/mcp");
    expect(studioOriginFromMcpUrl(mcpUrl)).toBe("https://projectm.dev");
    expect(studioGameUrl(mcpUrl, "game")).toBe("https://games.projectm.dev/projects/game/game");
    expect(studioGameUrl(mcpUrl, "imemory", "software")).toBe(
      "https://projectm.dev/projects/imemory/game",
    );
    expect(studioGameUrl(new URL("http://localhost:8080/api/mcp"), "game")).toBe(
      "http://localhost:8080/games/projects/game/game",
    );
    expect(studioGameUrl(new URL("http://[::1]:8080/api/mcp"), "game")).toBe(
      "http://[::1]:8080/games/projects/game/game",
    );
    expect(studioAllowedOrigins(mcpUrl, studioGameUrl(mcpUrl, "game"))).toEqual([
      "https://games.projectm.dev",
      "https://projectm.dev",
    ]);
  });

  it("injects a locked frozen host that matches the Studio foreign-host reader", () => {
    const source = buildConnectedStudioInjectScript(host, ["https://games.projectm.dev"]);
    expect(source).toContain("__PROJECTMIND_CONNECTED_STUDIO_HOST__");
    expect(source).toContain("writable: false");
    expect(source).toContain("configurable: false");
    expect(source).toContain("paired-agent-key");
    expect(source).toContain("https://games.projectm.dev");
    expect(source).toContain("location.origin");
    expect(source).not.toContain("localStorage");
    expect(source.indexOf("if (window[\"__PROJECTMIND_CONNECTED_STUDIO_HOST__\"]) return;")).toBeGreaterThan(-1);
    expect(source.indexOf("if (window[\"__PROJECTMIND_CONNECTED_STUDIO_HOST__\"]) return;")).toBeLessThan(
      source.indexOf("window.__pmStudioResolve"),
    );
  });

  it("allows HTTPS MCP endpoints and localhost HTTP for development only", () => {
    expect(studioMcpEndpointAllowed(new URL("https://projectm.dev/api/mcp"))).toBe(true);
    expect(studioMcpEndpointAllowed(new URL("http://localhost:8080/api/mcp"))).toBe(true);
    expect(studioMcpEndpointAllowed(new URL("http://127.0.0.1:8080/api/mcp"))).toBe(true);
    expect(studioMcpEndpointAllowed(new URL("http://[::1]:8080/api/mcp"))).toBe(true);
    expect(studioMcpEndpointAllowed(new URL("http://example.com/api/mcp"))).toBe(false);
  });

  it("accepts only a loopback Chrome debugger URL on the launched port", () => {
    expect(isLoopbackDebuggerUrl("ws://127.0.0.1:9222/devtools/page/1", 9222)).toBe(true);
    expect(isLoopbackDebuggerUrl("ws://localhost:9222/devtools/page/1", 9222)).toBe(true);
    expect(isLoopbackDebuggerUrl("ws://127.0.0.1:9223/devtools/page/1", 9222)).toBe(false);
    expect(isLoopbackDebuggerUrl("ws://example.com:9222/devtools/page/1", 9222)).toBe(false);
    expect(isLoopbackDebuggerUrl("wss://127.0.0.1:9222/devtools/page/1", 9222)).toBe(false);
  });

  it("refuses to open a shell when no supported desktop browser is installed", () => {
    expect(() => resolveChromeBinary(["/definitely/missing/chrome"])).toThrow(
      "Install Google Chrome to open the trusted Studio desktop shell",
    );
  });
});
