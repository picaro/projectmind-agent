import { describe, expect, it, vi } from "vitest";
import { runClaimedLocalEngineBuild, runLocalGodotWebExport } from "./local-engine-build.js";

describe("local engine build host", () => {
  it("refuses export when native approval is declined", async () => {
    await expect(
      runLocalGodotWebExport({
        root: "/tmp",
        authorize: async () => {},
        approve: async () => false,
        signal: new AbortController().signal,
        godotBin: "/usr/bin/false",
      }),
    ).rejects.toThrow("Native approval required");
  });

  it("does not claim a build without a worker id", async () => {
    const call = vi.fn();
    await expect(
      runClaimedLocalEngineBuild({
        call,
        agentKey: "mac",
        workerId: null,
        projectId: "project",
        root: "/tmp",
        authorize: async () => {},
        approve: async () => true,
        signal: new AbortController().signal,
      }),
    ).resolves.toBe("idle");
    expect(call).not.toHaveBeenCalled();
  });
});
