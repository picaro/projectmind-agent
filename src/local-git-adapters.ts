import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runGit } from "./git-publish.js";
import type {
  AgentGitOperation,
  LocalGitAdapters,
  LocalGitEdit,
  LocalGitFile,
  LocalGitReview,
  LocalGitSnapshot,
} from "./local-git-sync.js";
import { SENSITIVE_PATH } from "./managed-workspace.js";
import { redactSecrets } from "./redact.js";

const execFileAsync = promisify(execFile);

const ENGINE_GENERATED = /(^|\/)\.godot(\/|$)/;
const MAX_TEXT_BYTES = 64 * 1024;
const JOURNAL_LIMIT = 100;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CheckpointEntry = {
  path: string;
  missing: boolean;
  mode: number;
  index: string;
  revision: string;
};

function safeRelative(relative: string): boolean {
  return (
    relative.length > 0 &&
    !relative.includes("\\") &&
    !relative.includes("\0") &&
    !relative.startsWith("/") &&
    !/^[a-zA-Z]:/.test(relative) &&
    !relative.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git")
  );
}

function excluded(relative: string, ignored: boolean): boolean {
  return ignored || SENSITIVE_PATH.test(relative) || ENGINE_GENERATED.test(relative);
}

function revisionOf(bytes: Buffer | null, mode: number, index: string): string {
  const hash = createHash("sha256");
  hash.update(bytes ?? Buffer.from("missing"));
  hash.update(`:${mode}:${index}`);
  return hash.digest("hex");
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
  return result.stdout;
}

function parsePorcelainZ(stdout: string): Array<{ code: string; path: string }> {
  const parts = stdout.split("\0");
  const entries: Array<{ code: string; path: string }> = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    const relative = entry.slice(3);
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      const renamed = parts[i + 1];
      i += 1;
      if (renamed) entries.push({ code, path: renamed });
      if (relative) entries.push({ code, path: relative });
      continue;
    }
    if (relative) entries.push({ code, path: relative });
  }
  return entries;
}

async function assertInsideRoot(root: string, relative: string): Promise<string> {
  if (!safeRelative(relative)) throw new Error("Path is outside the project workspace");
  const realRoot = await fs.realpath(root);
  let current = realRoot;
  for (const part of relative.split("/").slice(0, -1)) {
    const next = path.join(current, part);
    try {
      const stat = await fs.lstat(next);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error("Path is outside the project workspace");
      const real = await fs.realpath(next);
      if (real !== realRoot && !real.startsWith(realRoot + path.sep))
        throw new Error("Path is outside the project workspace");
      current = real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      break;
    }
  }
  return path.join(realRoot, relative);
}

async function ensureParentInsideRoot(root: string, relative: string): Promise<string> {
  const target = await assertInsideRoot(root, relative);
  const realRoot = await fs.realpath(root);
  let current = realRoot;
  for (const part of relative.split("/").slice(0, -1)) {
    const next = path.join(current, part);
    try {
      const stat = await fs.lstat(next);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error("Path is outside the project workspace");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await fs.mkdir(next, { mode: 0o755 });
    }
    const real = await fs.realpath(next);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep))
      throw new Error("Path is outside the project workspace");
    current = real;
  }
  return target;
}

async function readPlainFile(root: string, relative: string): Promise<{ bytes: Buffer; mode: number } | null> {
  const target = await assertInsideRoot(root, relative);
  let fd: fs.FileHandle | undefined;
  try {
    const link = await fs.lstat(target);
    if (link.isSymbolicLink() || !link.isFile() || link.nlink !== 1)
      throw new Error("Refusing a linked or special file");
    fd = await fs.open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Refusing a linked or special file");
    return { bytes: await fd.readFile(), mode: stat.mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    await fd?.close();
  }
}

async function statPlain(root: string, relative: string): Promise<{ bytes: number; mode: number } | null> {
  const target = await assertInsideRoot(root, relative);
  try {
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink()) throw new Error("Refusing a linked or special file");
    if (stat.isDirectory()) return { bytes: 0, mode: stat.mode };
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Refusing a linked or special file");
    return { bytes: stat.size, mode: stat.mode };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function classify(relative: string, bytes: Buffer | null, ignored: boolean): Omit<LocalGitFile, "revision"> {
  const sensitive = SENSITIVE_PATH.test(relative);
  const engineGenerated = ENGINE_GENERATED.test(relative);
  const binary = !!bytes && bytes.includes(0);
  const pointer = !!bytes && bytes.subarray(0, 40).toString("utf8").startsWith("version https://git-lfs");
  return {
    path: relative,
    bytes: bytes?.byteLength ?? 0,
    binary,
    safeText:
      sensitive || ignored || engineGenerated || binary || !bytes
        ? undefined
        : redactSecrets(bytes.subarray(0, MAX_TEXT_BYTES).toString("utf8")),
    ignored,
    sensitive,
    engineGenerated,
    lfs: pointer ? "required" : "none",
  };
}

async function describeFile(
  root: string,
  relative: string,
  index: string,
  ignored: boolean,
): Promise<LocalGitFile> {
  if (SENSITIVE_PATH.test(relative) || ENGINE_GENERATED.test(relative) || ignored) {
    const stat = await statPlain(root, relative);
    return {
      ...classify(relative, null, ignored),
      bytes: stat?.bytes ?? 0,
      revision: revisionOf(null, stat?.mode ?? 0, `${index}:${stat?.bytes ?? 0}`),
    };
  }
  const file = await readPlainFile(root, relative);
  return {
    ...classify(relative, file?.bytes ?? null, ignored),
    revision: revisionOf(file?.bytes ?? null, file?.mode ?? 0, index),
  };
}

async function isIgnored(root: string, relative: string): Promise<boolean> {
  return (await runGit(root, ["check-ignore", "-q", "--", relative])).code === 0;
}

async function writePlain(root: string, relative: string, bytes: Buffer, mode = 0o644): Promise<void> {
  const target = await ensureParentInsideRoot(root, relative);
  try {
    const existing = await fs.lstat(target);
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)
      throw new Error("Refusing a linked or special file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const tmp = path.join(path.dirname(target), `.pm-studio-${randomUUID()}`);
  await fs.writeFile(tmp, bytes, { flag: "wx", mode: mode & 0o777 });
  await fs.rename(tmp, target);
  await fs.chmod(target, mode & 0o777);
}

async function removePlain(root: string, relative: string): Promise<void> {
  const target = await assertInsideRoot(root, relative);
  try {
    const existing = await fs.lstat(target);
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)
      throw new Error("Refusing a linked or special file");
    await fs.rm(target, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function scanBytes(relative: string, bytes: Buffer): void {
  if (SENSITIVE_PATH.test(relative) || ENGINE_GENERATED.test(relative))
    throw new Error("Delivery blocked: review manual changes, conflicts, excluded files and LFS policy");
  if (bytes.subarray(0, 40).toString("utf8").startsWith("version https://git-lfs"))
    throw new Error("Delivery blocked: review manual changes, conflicts, excluded files and LFS policy");
  if (!bytes.includes(0) && redactSecrets(bytes.toString("utf8")) !== bytes.toString("utf8"))
    throw new Error("Delivery blocked: outgoing history contains excluded content");
}

async function readGitBlob(cwd: string, hash: string): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync("git", ["cat-file", "blob", hash], {
      cwd,
      encoding: "buffer",
      maxBuffer: 8 * 1024 * 1024,
    });
    return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  } catch {
    return null;
  }
}

export function createLocalGitAdapters(input: {
  root: string;
  storeDir?: string;
  authorize: () => Promise<void>;
  approve: (prompt: string) => Promise<boolean>;
}): LocalGitAdapters {
  const root = input.root;
  const storeDir =
    input.storeDir ??
    path.join(os.homedir(), ".projectmind", "studio-git", createHash("sha256").update(root).digest("hex"));
  let chain = Promise.resolve();

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = chain.then(work, work);
    chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function ensureStore() {
    await fs.mkdir(storeDir, { recursive: true, mode: 0o700 });
  }

  function checkpointDir(id: string): string {
    if (!UUID.test(id)) throw new Error("Working tree changed; review again");
    return path.join(storeDir, "checkpoints", id);
  }

  async function snapshot(): Promise<LocalGitSnapshot> {
    await input.authorize();
    const head = await runGit(root, ["rev-parse", "HEAD"]);
    const status = await git(root, ["status", "--porcelain=v1", "-z", "-uall"]);
    const ignoredOut = await runGit(root, ["status", "--ignored", "--porcelain=v1", "-z"]);
    const ignored = new Set(
      parsePorcelainZ(ignoredOut.stdout)
        .filter((entry) => entry.code === "!!")
        .map((entry) => entry.path.replace(/\/$/, "")),
    );
    const conflicts: string[] = [];
    const paths = new Set<string>();
    for (const entry of parsePorcelainZ(status)) {
      const relative = entry.path.replace(/\/$/, "");
      if (!safeRelative(relative)) continue;
      paths.add(relative);
      if (entry.code.includes("U") || entry.code === "AA" || entry.code === "DD") conflicts.push(relative);
    }
    for (const relative of ignored) {
      if (safeRelative(relative)) paths.add(relative);
    }
    const workingTree: LocalGitFile[] = [];
    for (const relative of [...paths].sort()) {
      const index = (await runGit(root, ["ls-files", "-s", "--", relative])).stdout.trim();
      workingTree.push(await describeFile(root, relative, index, ignored.has(relative)));
    }
    const upstream = await runGit(root, ["rev-parse", "--abbrev-ref", "@{u}"]);
    const outgoing =
      upstream.code === 0
        ? (await git(root, ["rev-list", "@{u}..HEAD"]))
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        : [];
    const remotes = (await runGit(root, ["remote"])).stdout.trim();
    return {
      baselineCommit: head.code === 0 ? head.stdout.trim() : null,
      workingTree,
      outgoingCommits: outgoing,
      conflicts,
      online: remotes.length > 0,
      engineIgnoreRules: [".godot/"],
      lfsPolicy: "No automatic LFS upload",
    };
  }

  async function currentRevision(relative: string, ignored: boolean): Promise<string> {
    const index = (await runGit(root, ["ls-files", "-s", "--", relative])).stdout.trim();
    return (await describeFile(root, relative, index, ignored)).revision;
  }

  async function restoreCheckpoint(checkpoint: string): Promise<void> {
    const dir = checkpointDir(checkpoint);
    const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8")) as {
      files: CheckpointEntry[];
    };
    for (const entry of meta.files) {
      if (entry.missing) await removePlain(root, entry.path);
      else
        await writePlain(
          root,
          entry.path,
          await fs.readFile(path.join(dir, "files", entry.path)),
          entry.mode || 0o644,
        );
    }
  }

  return {
    snapshot: () => serialize(snapshot),
    journal: {
      async load() {
        await input.authorize();
        await ensureStore();
        try {
          return JSON.parse(await fs.readFile(path.join(storeDir, "journal.json"), "utf8")) as AgentGitOperation[];
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
      },
      async save(operation) {
        await input.authorize();
        await ensureStore();
        const current = await this.load();
        const next = current.filter((item) => item.id !== operation.id);
        next.push(operation);
        const trimmed = next.slice(-JOURNAL_LIMIT);
        const target = path.join(storeDir, "journal.json");
        const tmp = target + ".tmp";
        await fs.writeFile(tmp, JSON.stringify(trimmed), { mode: 0o600 });
        await fs.rename(tmp, target);
      },
    },
    async checkpoint(paths) {
      return serialize(async () => {
        await input.authorize();
        const current = await snapshot();
        await ensureStore();
        const id = randomUUID();
        const dir = checkpointDir(id);
        await fs.mkdir(path.join(dir, "files"), { recursive: true, mode: 0o700 });
        const saved: CheckpointEntry[] = [];
        for (const relative of paths) {
          if (!safeRelative(relative) || excluded(relative, await isIgnored(root, relative)))
            throw new Error("Excluded files cannot be edited");
          const file = await readPlainFile(root, relative);
          const index = (await runGit(root, ["ls-files", "-s", "--", relative])).stdout.trim();
          const revision = revisionOf(file?.bytes ?? null, file?.mode ?? 0, index);
          saved.push({ path: relative, missing: !file, mode: file?.mode ?? 0, index, revision });
          if (file) {
            const dest = path.join(dir, "files", relative);
            await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
            await fs.writeFile(dest, file.bytes, { mode: 0o600 });
          }
        }
        await fs.writeFile(
          path.join(dir, "meta.json"),
          JSON.stringify({ baseline: current.baselineCommit, files: saved }),
          { mode: 0o600 },
        );
        return id;
      });
    },
    async checkpointFiles(checkpoint) {
      await input.authorize();
      const dir = checkpointDir(checkpoint);
      const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8")) as {
        files: CheckpointEntry[];
      };
      const files: LocalGitFile[] = [];
      for (const entry of meta.files) {
        if (entry.missing) continue;
        const bytes = await fs.readFile(path.join(dir, "files", entry.path));
        files.push({
          ...classify(entry.path, bytes, false),
          revision: revisionOf(bytes, entry.mode, entry.index),
        });
      }
      return files;
    },
    async apply({ checkpoint, expected, baseline, edits }) {
      return serialize(async () => {
        await input.authorize();
        const current = await snapshot();
        if (current.baselineCommit !== baseline) throw new Error("Working tree changed; review again");
        const meta = JSON.parse(await fs.readFile(path.join(checkpointDir(checkpoint), "meta.json"), "utf8")) as {
          files: CheckpointEntry[];
        };
        for (const entry of meta.files) {
          if ((await currentRevision(entry.path, false)) !== entry.revision)
            throw new Error("Working tree changed; review again");
        }
        for (const file of expected) {
          const now = current.workingTree.find((item) => item.path === file.path);
          if (!now || now.revision !== file.revision) throw new Error("Working tree changed; review again");
        }
        try {
          const after: LocalGitFile[] = [];
          for (const edit of edits) {
            if (!safeRelative(edit.path) || excluded(edit.path, await isIgnored(root, edit.path)))
              throw new Error("Excluded files cannot be edited");
            if (edit.content === null) await removePlain(root, edit.path);
            else {
              const bytes = typeof edit.content === "string" ? Buffer.from(edit.content) : Buffer.from(edit.content);
              const existing = await readPlainFile(root, edit.path);
              await writePlain(root, edit.path, bytes, existing?.mode ?? 0o644);
            }
            const index = (await runGit(root, ["ls-files", "-s", "--", edit.path])).stdout.trim();
            after.push(await describeFile(root, edit.path, index, false));
          }
          return after;
        } catch (error) {
          await restoreCheckpoint(checkpoint);
          throw error;
        }
      });
    },
    async restore({ checkpoint, expected, baseline }) {
      return serialize(async () => {
        await input.authorize();
        const current = await snapshot();
        if (current.baselineCommit !== baseline) throw new Error("Working tree changed; review again");
        for (const file of expected) {
          const now = current.workingTree.find((item) => item.path === file.path);
          if (!now || now.revision !== file.revision) throw new Error("Working tree changed; review again");
        }
        await restoreCheckpoint(checkpoint);
      });
    },
    async approve({ action, review, operationId }) {
      await input.authorize();
      return input.approve(
        `Approve native Git ${action}${operationId ? " " + operationId : ""} for ${review.files.length} reviewed files?`,
      );
    },
    async deliver({ action, review, paths }) {
      return serialize(async () => {
        await input.authorize();
        const current = await snapshot();
        if (JSON.stringify(current) !== JSON.stringify(review.snapshot))
          throw new Error("Working tree changed; review again");
        if (paths.some((relative) => !safeRelative(relative) || SENSITIVE_PATH.test(relative)))
          throw new Error("Delivery blocked: review manual changes, conflicts, excluded files and LFS policy");
        if (action === "commit") {
          for (const relative of paths) {
            const file = await readPlainFile(root, relative);
            if (file) scanBytes(relative, file.bytes);
          }
          await git(root, ["add", "--", ...paths]);
          await git(root, ["commit", "--only", "-m", "ProjectMind local editor delivery", "--", ...paths]);
          return;
        }
        const outgoing = await git(root, ["rev-list", "--objects", "@{u}..HEAD"]);
        for (const line of outgoing.split("\n")) {
          const relative = line.slice(41).trim();
          if (!relative) continue;
          if (!safeRelative(relative) || SENSITIVE_PATH.test(relative) || ENGINE_GENERATED.test(relative))
            throw new Error("Delivery blocked: outgoing history contains excluded content");
          const blob = await readGitBlob(root, line.slice(0, 40));
          if (blob) scanBytes(relative, blob);
        }
        await git(root, ["push"]);
      });
    },
  };
}

export type { LocalGitEdit, LocalGitReview };
