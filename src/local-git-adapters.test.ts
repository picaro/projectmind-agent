import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createLocalGitAdapters } from "./local-git-adapters.js";
import { LocalGitSync } from "./local-git-sync.js";

const execFileAsync = promisify(execFile);

let root: string;
let storeDir: string;

async function git(args: string[]) {
  await execFileAsync("git", args, { cwd: root });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "pm-git-")));
  storeDir = await realpath(await mkdtemp(path.join(tmpdir(), "pm-git-store-")));
  await git(["init"]);
  await git(["config", "user.email", "studio@example.test"]);
  await git(["config", "user.name", "Studio"]);
  await writeFile(path.join(root, "player.gd"), "extends Node\n");
  await git(["add", "player.gd"]);
  await git(["commit", "-m", "baseline"]);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(storeDir, { recursive: true, force: true });
});

function sync(approve = true) {
  return new LocalGitSync(
    createLocalGitAdapters({
      root,
      storeDir,
      authorize: async () => {},
      approve: async () => approve,
    }),
  );
}

describe("native LocalGitAdapters", () => {
  it("inspects dirty files, applies an agent edit, and reverts only that checkpoint", async () => {
    await writeFile(path.join(root, "manual.txt"), "keep me\n");
    const coordinator = sync();
    await coordinator.edit("op-1", [{ path: "player.gd", content: "extends Node2D\n" }]);
    const review = await coordinator.review();
    expect(review.files.find((file) => file.file.path === "player.gd")?.ownership).toBe("agent");
    expect(review.files.find((file) => file.file.path === "manual.txt")?.ownership).toBe("manual");
    await coordinator.revert("op-1");
    expect(await readFile(path.join(root, "player.gd"), "utf8")).toBe("extends Node\n");
    expect(await readFile(path.join(root, "manual.txt"), "utf8")).toBe("keep me\n");
  });

  it("refuses Git delivery when native approval is declined", async () => {
    const coordinator = sync(false);
    await coordinator.edit("op-2", [{ path: "player.gd", content: "extends Node2D\n" }]);
    await expect(coordinator.deliver("commit")).rejects.toThrow("Explicit local approval required");
    expect(await readFile(path.join(root, "player.gd"), "utf8")).toBe("extends Node2D\n");
  });

  it("refuses path traversal edits", async () => {
    await expect(sync().edit("op-3", [{ path: "../escape.txt", content: "nope" }])).rejects.toThrow(
      "Invalid agent edit operation",
    );
  });

  it("lists sensitive files as metadata and withholds their contents", async () => {
    await writeFile(path.join(root, ".env"), "TOKEN=super-secret\n");
    const review = await sync().review();
    const secret = review.files.find((file) => file.file.path === ".env");
    expect(secret?.file.sensitive).toBe(true);
    expect(secret?.file.safeText).toBeUndefined();
    expect(secret?.diff).toEqual({ withheld: true });
    expect(JSON.stringify(review)).not.toContain("super-secret");
  });

  it("refuses to edit sensitive files", async () => {
    await expect(sync().edit("op-4", [{ path: ".env", content: "TOKEN=nope\n" }])).rejects.toThrow(
      "Excluded files cannot be edited",
    );
  });

  it("commits only the reviewed agent paths", async () => {
    const coordinator = sync();
    await coordinator.edit("op-5", [{ path: "player.gd", content: "extends Node2D\n" }]);
    await coordinator.deliver("commit");
    const committed = (await execFileAsync("git", ["show", "--name-only", "--pretty=format:", "HEAD"], { cwd: root }))
      .stdout;
    expect(committed.trim()).toBe("player.gd");
    expect(await readFile(path.join(root, "player.gd"), "utf8")).toBe("extends Node2D\n");
  });
});
