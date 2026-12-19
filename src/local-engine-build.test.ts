import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { godotWebTemplatePath } from "./engine-build-capabilities.js";
import { runClaimedLocalEngineBuild, runLocalGodotWebExport } from "./local-engine-build.js";

const execFileAsync = promisify(execFile);

async function godotProject(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "pm-export-"));
  await writeFile(path.join(root, "project.godot"), "config_version=5\n");
  await writeFile(
    path.join(root, "export_presets.cfg"),
    '[preset.0]\nname="Web"\nplatform="Web"\n',
  );
  await mkdir(path.join(root, "build", "web"), { recursive: true });
  await execFileAsync("git", ["init"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "studio@example.test"], { cwd: root });
  await execFileAsync("git", ["config", "user.name", "Studio"], { cwd: root });
  await execFileAsync("git", ["add", "project.godot", "export_presets.cfg"], { cwd: root });
  await execFileAsync("git", ["commit", "-m", "baseline"], { cwd: root });
  return root;
}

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

  it("requires installed Web export templates before running Godot", async () => {
    const root = await godotProject();
    const templatesInstalled = await access(godotWebTemplatePath(homedir())).then(
      () => true,
      () => false,
    );
    await expect(
      runLocalGodotWebExport({
        root,
        authorize: async () => {},
        approve: async () => true,
        signal: new AbortController().signal,
        godotBin: "/usr/bin/false",
      }),
    ).rejects.toThrow(
      templatesInstalled
        ? "Local export failed"
        : "User setup required: install Godot 4.4.1 and export templates",
    );
  });

  it("cancels a claimed local build when the run is no longer active", async () => {
    const root = await godotProject();
    const call = vi.fn(async (name: string) => {
      if (name === "claimNextEngineBuildRun") {
        return {
          enabled: true,
          schemaReady: true,
          run: {
            id: "11111111-1111-4111-8111-111111111111",
            projectId: "project",
            engine: "GODOT",
            engineVersion: "4.4.1",
            target: "WEB",
            commitSha: "abc",
            status: "preparing",
          },
        };
      }
      if (name === "appendEngineBuildRunLog") return { run: { status: "canceled" } };
      return {};
    });
    await expect(
      runClaimedLocalEngineBuild({
        call,
        agentKey: "mac",
        workerId: "22222222-2222-4222-8222-222222222222",
        projectId: "project",
        root,
        authorize: async () => {},
        approve: async () => true,
        signal: new AbortController().signal,
      }),
    ).resolves.toBe("failed");
    expect(call).toHaveBeenCalledWith(
      "failEngineBuildRun",
      expect.objectContaining({ errorCode: "canceled" }),
    );
  });
});
