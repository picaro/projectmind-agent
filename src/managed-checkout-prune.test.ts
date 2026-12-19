import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatManagedCheckoutPruneLog,
  isManagedCheckoutClassifyUnavailable,
  pruneStaleManagedCheckouts,
} from "./managed-checkout-prune.js";

function tempRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pm-checkout-prune-"));
}

function gitDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, ".git"));
}

describe("pruneStaleManagedCheckouts", () => {
  it("deletes only checkouts the control plane marks delete, inside the managed root", async () => {
    const root = tempRoot();
    gitDir(path.join(root, "gone-app"));
    gitDir(path.join(root, "live-app"));
    fs.mkdirSync(path.join(root, "notes"));
    const outside = path.join(os.tmpdir(), `pm-outside-${Date.now()}`);
    gitDir(outside);

    const result = await pruneStaleManagedCheckouts({
      managedRoot: root,
      classify: async (paths) =>
        paths.map((candidate) => ({
          path: candidate.path,
          action: candidate.path.endsWith("gone-app") || candidate.path === outside ? "delete" : "keep",
          reason: "test",
        })),
      runGit: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
    });

    expect(fs.existsSync(path.join(root, "gone-app"))).toBe(false);
    expect(fs.existsSync(path.join(root, "live-app"))).toBe(true);
    expect(fs.existsSync(path.join(root, "notes"))).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
    expect(result.removed).toBe(1);
    expect(result.kept).toBe(2);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it("does not follow a symlink even when the server says delete", async () => {
    const root = tempRoot();
    const target = path.join(root, "real-target");
    gitDir(target);
    const link = path.join(root, "linked-app");
    fs.symlinkSync(target, link, "dir");

    const seen: string[] = [];
    const result = await pruneStaleManagedCheckouts({
      managedRoot: root,
      classify: async (paths) => {
        seen.push(...paths.map((candidate) => candidate.path));
        return paths.map((candidate) => ({
          path: candidate.path,
          action: "keep",
          reason: "live_project",
        }));
      },
    });

    expect(result.scanned).toBe(1);
    expect(seen.some((candidate) => candidate.endsWith("linked-app"))).toBe(false);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(link)).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("skips the pass when the server has no classify tool", async () => {
    const root = tempRoot();
    gitDir(path.join(root, "gone-app"));
    const result = await pruneStaleManagedCheckouts({
      managedRoot: root,
      classify: async () => {
        throw new Error("Unknown tool: classifyManagedCheckouts");
      },
    });
    expect(result.unavailable).toBe(true);
    expect(result.removed).toBe(0);
    expect(fs.existsSync(path.join(root, "gone-app"))).toBe(true);
    expect(isManagedCheckoutClassifyUnavailable(new Error("Method not found"))).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps a checkout when the control plane omits a decision", async () => {
    const root = tempRoot();
    gitDir(path.join(root, "live-app"));
    const result = await pruneStaleManagedCheckouts({
      managedRoot: root,
      classify: async () => [],
      runGit: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })),
    });
    expect(fs.existsSync(path.join(root, "live-app"))).toBe(true);
    expect(result.removed).toBe(0);
    expect(result.kept).toBe(1);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("prunes worktree registrations on a checkout that stays", async () => {
    const root = tempRoot();
    gitDir(path.join(root, "live-app"));
    const runGit = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
    await pruneStaleManagedCheckouts({
      managedRoot: root,
      classify: async (paths) => paths.map((candidate) => ({ ...candidate, action: "keep", reason: "live_project" })),
      runGit,
    });
    expect(runGit).toHaveBeenCalledWith(path.join(root, "live-app"), ["worktree", "prune"]);
    expect(formatManagedCheckoutPruneLog({
      scanned: 1,
      removed: 0,
      kept: 1,
      failed: 0,
      unavailable: false,
      details: [],
    })).toContain("kept=1");
    fs.rmSync(root, { recursive: true, force: true });
  });
});
