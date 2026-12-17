import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectBlender,
  parseBlenderVersionOutput,
  resolveBlenderBinary,
} from "./blender-discovery.js";

const tempDirs: string[] = [];

function makeFakeExecutable(name = "Blender"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pm-blender-test-"));
  tempDirs.push(dir);
  const bin = path.join(dir, name);
  fs.writeFileSync(bin, "#!/bin/sh\necho 'Blender 4.5.18 LTS'\n", { mode: 0o755 });
  return bin;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("blender-discovery", () => {
  it("parses Blender --version output cleanly and bounds length", () => {
    expect(
      parseBlenderVersionOutput("Blender 4.5.18 LTS\n\tbuild date: 2026-12-15\n"),
    ).toBe("4.5.18 LTS");
    expect(parseBlenderVersionOutput("Blender 4.2.0")).toBe("4.2.0");
    expect(parseBlenderVersionOutput(`Blender ${"9".repeat(90)}`)?.length).toBe(64);
    expect(parseBlenderVersionOutput("")).toBeNull();
  });

  it("prefers explicit BLENDER_BIN and rejects missing explicit path", () => {
    const bin = makeFakeExecutable();
    expect(
      resolveBlenderBinary({
        env: { BLENDER_BIN: bin, PATH: "" },
        platform: "darwin",
      }),
    ).toBe(bin);

    expect(
      resolveBlenderBinary({
        env: { BLENDER_BIN: "/nonexistent/Blender", PATH: "" },
        platform: "darwin",
      }),
    ).toBeNull();
  });

  it("falls back to PATH when standard application bundle is absent", () => {
    const bin = makeFakeExecutable("blender");
    expect(
      resolveBlenderBinary({
        env: { PATH: path.dirname(bin), HOME: "/nonexistent-home" },
        platform: "linux",
      }),
    ).toBe(bin);
  });

  it("returns available=true and parsed version when probe exits 0", () => {
    const bin = makeFakeExecutable();
    const res = detectBlender({
      env: { BLENDER_BIN: bin },
      platform: "darwin",
      runVersion: () => ({
        status: 0,
        stdout: "Blender 4.5.18 LTS\n\tbuild date: 2026-12-15\n",
      }),
    });
    expect(res).toEqual({
      available: true,
      binaryPath: bin,
      version: "4.5.18 LTS",
    });
  });

  it("returns available=false when binary probe exits non-zero", () => {
    const bin = makeFakeExecutable();
    const res = detectBlender({
      env: { BLENDER_BIN: bin },
      platform: "darwin",
      runVersion: () => ({ status: 1, stdout: "" }),
    });
    expect(res).toEqual({
      available: false,
      binaryPath: null,
      version: null,
    });
  });
});
