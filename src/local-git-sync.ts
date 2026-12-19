/** Desktop-only coordinator. Adapters are constructed by the trusted Agent shell, never RPC.
 * No network, shell, credentials, repository creation or automatic delivery in this module.
 * Vendored from imemory `src/lib/gamemind/local-git-sync.ts` so the Agent can construct
 * `new LocalGitSync(adapters)` without importing the web checkout.
 */
export interface LocalGitFile {
  path: string;
  /** Opaque revision includes bytes, mode and index state; never a timestamp alone. */
  revision: string;
  bytes: number;
  binary: boolean;
  /** Text must already be secret-scanned/redacted by the local adapter. */
  safeText?: string;
  ignored: boolean;
  sensitive: boolean;
  engineGenerated: boolean;
  lfs: "none" | "pointer" | "required";
}
export interface LocalGitSnapshot {
  baselineCommit: string | null;
  /** Includes staged, unstaged, untracked, deleted and conflicted paths. */
  workingTree: LocalGitFile[];
  /** Exact local commits not yet on the approved upstream; inspection never fetches. */
  outgoingCommits?: string[];
  conflicts: string[];
  online: boolean;
  engineIgnoreRules: string[];
  lfsPolicy: string;
}
export interface AgentGitOperation {
  id: string;
  baselineCommit: string | null;
  /** Local-only durable checkpoints include original dirty content and index state. */
  checkpoint: string;
  before: LocalGitFile[];
  /** Dirty entries at edit time, separate from checkpoint originals (legacy: before). */
  dirtyBefore?: LocalGitFile[];
  after: LocalGitFile[];
  state: "pending" | "applied" | "reverted";
}
export interface LocalGitReview {
  snapshot: LocalGitSnapshot;
  operations: AgentGitOperation[];
  files: Array<{
    file: LocalGitFile;
    ownership: "agent" | "manual" | "mixed";
    operationIds: string[];
    diff:
      | { before?: string; after?: string }
      | { binary: true; bytes: number }
      | { withheld: true };
  }>;
}
export interface LocalGitAdapters {
  /** All methods enforce existing project-owned workspace scope and live Agent authorization.
   * Snapshot never reads credential files. Excluded entries carry metadata only.
   */
  snapshot(): Promise<LocalGitSnapshot>;
  journal: {
    load(): Promise<AgentGitOperation[]>;
    save(operation: AgentGitOperation): Promise<void>;
  };
  /** Serialize against native editor writes; atomically compare revisions AND baseline/index.
   * Checkpoint every requested path, including clean/missing files. Apply independently
   * rejects sensitive, ignored and generated targets, including newly created paths.
   * Apply/restore all paths or none. Refuse symlink/hardlink traversal using existing local
   * workspace security. Checkpoint storage stays local and is never a delivery file.
   */
  checkpoint(paths: string[], files: LocalGitFile[], baseline: string | null): Promise<string>;
  /** Secret-scanned originals for all checkpointed paths, including clean files.
   * Missing paths are omitted; excluded entries never contain text. */
  checkpointFiles(checkpoint: string): Promise<LocalGitFile[]>;
  apply(input: {
    checkpoint: string;
    expected: LocalGitFile[];
    baseline: string | null;
    edits: LocalGitEdit[];
  }): Promise<LocalGitFile[]>;
  restore(input: {
    checkpoint: string;
    expected: LocalGitFile[];
    baseline: string | null;
  }): Promise<void>;
  /** Native member consent, not an agent-provided boolean. Bound to this exact review. */
  approve(input: {
    action: "commit" | "push" | "revert";
    review: LocalGitReview;
    operationId?: string;
  }): Promise<boolean>;
  /** Reuse existing repository/workspace APIs and approval/branch rules. Must atomically
   * revalidate the reviewed tree, scan all outgoing objects (including commit history),
   * refuse credentials/ignored/generated content, and enforce verified Git LFS support.
   * Never stage '.', stash, reset --hard, clean, force-push or upload manual changes.
   */
  deliver(input: {
    action: "commit" | "push";
    review: LocalGitReview;
    paths: string[];
  }): Promise<void>;
}
export interface LocalGitEdit {
  path: string;
  content: string | Uint8Array | null;
}
const excluded = (f: LocalGitFile) => f.ignored || f.sensitive || f.engineGenerated;
const safePath = (p: string) =>
  p.length > 0 &&
  !p.includes("\\") &&
  !p.includes("\0") &&
  !p.startsWith("/") &&
  !/^[a-zA-Z]:/.test(p) &&
  !p.split("/").some((s) => !s || s === "." || s === ".." || s.toLowerCase() === ".git");
const sameTree = (a: LocalGitSnapshot, b: LocalGitSnapshot) =>
  JSON.stringify(a) === JSON.stringify(b);
export class LocalGitSync {
  private busy = false;
  constructor(private adapters: LocalGitAdapters) {}
  private async exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy) throw new Error("Local Git operation already in progress");
    this.busy = true;
    try {
      return await work();
    } finally {
      this.busy = false;
    }
  }
  /** Offline-safe. Reconnect is inspection only, never pull/merge/push. */
  async review(): Promise<LocalGitReview> {
    const snapshot = await this.adapters.snapshot();
    const operations = await this.adapters.journal.load();
    const files = snapshot.workingTree.map((file) => {
      const owners = operations.filter(
        (op) => op.state === "applied" && op.after.some((f) => f.path === file.path),
      );
      const last = owners.at(-1);
      // Dirty predecessors remain agent-only when they match the preceding operation.
      // Once manual content enters the chain it remains mixed.
      let previous: LocalGitFile | undefined;
      let mixed = false;
      for (const owner of owners) {
        const dirty = (owner.dirtyBefore ?? owner.before).find((f) => f.path === file.path);
        if (dirty && (!previous || dirty.revision !== previous.revision)) mixed = true;
        if (!dirty && previous) mixed = true; // external cleanup/reset broke the chain
        previous = owner.after.find((f) => f.path === file.path);
      }
      const before = owners[0]?.before.find((f) => f.path === file.path);
      const after = last?.after.find((f) => f.path === file.path);
      const ownership = !last
        ? ("manual" as const)
        : after?.revision !== file.revision || mixed
          ? ("mixed" as const)
          : ("agent" as const);
      return {
        file: { ...file, safeText: excluded(file) ? undefined : file.safeText },
        ownership,
        operationIds: owners.map((o) => o.id),
        diff: excluded(file)
          ? { withheld: true as const }
          : file.binary
            ? { binary: true as const, bytes: file.bytes }
            : {
                before: before && !excluded(before) ? before.safeText : undefined,
                after: file.safeText,
              },
      };
    });
    // Checkpoints and journal text are local-only; UI gets identifiers and safe metadata.
    return {
      snapshot: { ...snapshot, workingTree: files.map((f) => f.file) },
      operations: operations.map((op) => ({
        ...op,
        dirtyBefore: op.dirtyBefore?.map((f) => ({ ...f, safeText: undefined })),
        before: op.before.map((f) => ({ ...f, safeText: undefined })),
        after: op.after.map((f) => ({ ...f, safeText: undefined })),
      })),
      files,
    };
  }
  async edit(id: string, edits: LocalGitEdit[]) {
    return this.exclusive(async () => {
      if (
        !id ||
        id.length > 200 ||
        !edits.length ||
        edits.length > 50 ||
        new Set(edits.map((e) => e.path)).size !== edits.length ||
        edits.some((e) => !safePath(e.path))
      )
        throw new Error("Invalid agent edit operation");
      const journal = await this.adapters.journal.load();
      if (journal.some((op) => op.id === id))
        throw new Error("Operation ID already recorded; inspect journal before retrying");
      const snapshot = await this.adapters.snapshot();
      if (snapshot.conflicts.length) throw new Error("Resolve Git conflicts before agent edits");
      const before = snapshot.workingTree.filter((f) => edits.some((e) => e.path === f.path));
      if (before.some(excluded)) throw new Error("Excluded files cannot be edited");
      const checkpoint = await this.adapters.checkpoint(
        edits.map((e) => e.path),
        before,
        snapshot.baselineCommit,
      );
      const op: AgentGitOperation = {
        id,
        baselineCommit: snapshot.baselineCommit,
        checkpoint,
        before: await this.adapters.checkpointFiles(checkpoint),
        dirtyBefore: before,
        after: [],
        state: "pending",
      };
      await this.adapters.journal.save(op); // Persist intent before mutation; crashes remain visible.
      const after = await this.adapters.apply({
        checkpoint,
        expected: before,
        baseline: snapshot.baselineCommit,
        edits,
      });
      await this.adapters.journal.save({ ...op, after, state: "pending" });
      await this.adapters.journal.save({ ...op, after, state: "applied" });
    });
  }
  async revert(id: string) {
    return this.exclusive(async () => {
      const op = (await this.adapters.journal.load()).find((o) => o.id === id);
      if (!op || op.state !== "applied") throw new Error("Operation is not safely reversible");
      const review = await this.review();
      if (
        review.snapshot.baselineCommit !== op.baselineCommit ||
        review.snapshot.conflicts.length ||
        op.after.some(
          (f) =>
            review.snapshot.workingTree.find((v) => v.path === f.path)?.revision !== f.revision,
        )
      )
        throw new Error("Manual edits or Git changes overlap; resolve without discarding files");
      if (!(await this.adapters.approve({ action: "revert", review, operationId: id })))
        throw new Error("Explicit local approval required");
      await this.adapters.restore({
        checkpoint: op.checkpoint,
        expected: op.after,
        baseline: op.baselineCommit,
      });
      await this.adapters.journal.save({ ...op, state: "reverted" });
    });
  }
  /** Native recovery for a pending interrupted edit. Never auto-replays the write. */
  async recover(id: string) {
    return this.exclusive(async () => {
      const op = (await this.adapters.journal.load()).find((o) => o.id === id);
      if (!op || op.state !== "pending") throw new Error("Operation is not pending recovery");
      const review = await this.review();
      if (review.snapshot.baselineCommit !== op.baselineCommit || review.snapshot.conflicts.length)
        throw new Error("Manual edits or Git changes overlap; resolve without discarding files");
      if (
        op.after.length &&
        op.after.some(
          (file) => review.snapshot.workingTree.find((entry) => entry.path === file.path)?.revision !== file.revision,
        )
      )
        throw new Error("Manual edits or Git changes overlap; resolve without discarding files");
      if (!(await this.adapters.approve({ action: "revert", review, operationId: id })))
        throw new Error("Explicit local approval required");
      const paths = [
        ...new Set([...(op.dirtyBefore ?? []), ...op.before, ...op.after].map((file) => file.path)),
      ];
      const current = await this.adapters.snapshot();
      await this.adapters.restore({
        checkpoint: op.checkpoint,
        expected: current.workingTree.filter((file) => paths.includes(file.path)),
        baseline: op.baselineCommit,
      });
      await this.adapters.journal.save({ ...op, state: "reverted" });
    });
  }
  async deliver(action: "commit" | "push") {
    return this.exclusive(async () => {
      const review = await this.review();
      if (!review.snapshot.online && action === "push")
        throw new Error("Offline: edits remain local");
      if (
        !review.snapshot.baselineCommit ||
        review.snapshot.conflicts.length ||
        review.operations.some((o) => o.state === "pending") ||
        (action === "commit" ? !review.files.length : !review.snapshot.outgoingCommits?.length) ||
        review.files.some(
          (f) => f.ownership !== "agent" || excluded(f.file) || f.file.lfs === "required",
        )
      )
        throw new Error(
          "Delivery blocked: review manual changes, conflicts, excluded files and LFS policy",
        );
      if (!(await this.adapters.approve({ action, review })))
        throw new Error("Explicit local approval required");
      if (!sameTree(review.snapshot, (await this.review()).snapshot))
        throw new Error("Working tree changed; review again");
      await this.adapters.deliver({ action, review, paths: review.files.map((f) => f.file.path) });
    });
  }
}
