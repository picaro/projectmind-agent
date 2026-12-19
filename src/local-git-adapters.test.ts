import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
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

  it("inspects an ignored .godot directory without failing the review", async () => {
    await writeFile(path.join(root, ".gitignore"), ".godot/\n");
    await mkdir(path.join(root, ".godot"));
    await writeFile(path.join(root, ".godot", "editor.bin"), "cache");
    const review = await sync().review();
    expect(review.files.some((file) => file.file.path === ".godot" && file.file.ignored)).toBe(true);
  });

  it("refuses to create files through a symlinked parent directory", async () => {
    await mkdir(path.join(root, "outside"));
    await symlink(path.join(root, "outside"), path.join(root, "linked"));
    await expect(sync().edit("op-link", [{ path: "linked/escape.gd", content: "nope\n" }])).rejects.toThrow(
      /outside the project workspace|linked or special file/,
    );
  });

  it("restores the original executable bit after revert", async () => {
    const script = path.join(root, "tool.sh");
    await writeFile(script, "#!/bin/sh\n");
    await chmod(script, 0o755);
    await git(["add", "tool.sh"]);
    await git(["commit", "-m", "script"]);
    const coordinator = sync();
    await coordinator.edit("op-mode", [{ path: "tool.sh", content: "#!/bin/sh\necho hi\n" }]);
    expect((await stat(script)).mode & 0o111).toBeTruthy();
    await coordinator.revert("op-mode");
    expect((await stat(script)).mode & 0o111).toBeTruthy();
    expect(await readFile(script, "utf8")).toBe("#!/bin/sh\n");
  });

  it("recovers a pending interrupted edit after native approval", async () => {
    const adapters = createLocalGitAdapters({
      root,
      storeDir,
      authorize: async () => {},
      approve: async () => true,
    });
    const coordinator = new LocalGitSync(adapters);
    const apply = adapters.apply.bind(adapters);
    adapters.apply = async (input) => {
      await apply(input);
      throw new Error("editor unavailable");
    };
    await expect(coordinator.edit("op-pending", [{ path: "player.gd", content: "extends Node2D\n" }])).rejects.toThrow(
      "editor unavailable",
    );
    expect((await coordinator.review()).operations[0]?.state).toBe("pending");
    await coordinator.recover("op-pending");
    expect(await readFile(path.join(root, "player.gd"), "utf8")).toBe("extends Node\n");
    expect((await coordinator.review()).operations[0]?.state).toBe("reverted");
  });

  it("refuses recovery when a later manual edit overlaps the pending operation", async () => {
    const adapters = createLocalGitAdapters({
      root,
      storeDir,
      authorize: async () => {},
      approve: async () => true,
    });
    const coordinator = new LocalGitSync(adapters);
    const apply = adapters.apply.bind(adapters);
    adapters.apply = async (input) => {
      const after = await apply(input);
      await adapters.journal.save({
        id: "op-overlap",
        baselineCommit: input.baseline,
        checkpoint: input.checkpoint,
        before: input.expected,
        after,
        state: "pending",
      });
      throw new Error("editor unavailable");
    };
    await expect(coordinator.edit("op-overlap", [{ path: "player.gd", content: "extends Node2D\n" }])).rejects.toThrow(
      "editor unavailable",
    );
    await writeFile(path.join(root, "player.gd"), "extends Node3D\n");
    await expect(coordinator.recover("op-overlap")).rejects.toThrow(
      "Manual edits or Git changes overlap; resolve without discarding files",
    );
    expect(await readFile(path.join(root, "player.gd"), "utf8")).toBe("extends Node3D\n");
  });
});
