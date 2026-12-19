/**
 * Delete managed project checkouts the control plane has classified as safe.
 * Task worktrees under `.pm-task-workspaces` are a separate prune.
 */
import fs from "node:fs";
import path from "node:path";
import { assertPathInsideManagedRoot } from "./managed-workspace.js";
import { runGit as defaultRunGit } from "./git-publish.js";

export const MANAGED_CHECKOUT_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const CLASSIFY_BATCH = 100;

export type ManagedCheckoutDecision = {
  path: string;
  action: "keep" | "delete";
  reason: string;
};

export type ManagedCheckoutCandidate = {
  path: string;
  hasGit: boolean;
};

export type ClassifyManagedCheckouts = (
  paths: ManagedCheckoutCandidate[],
) => Promise<ManagedCheckoutDecision[]>;

export type PruneManagedCheckoutsResult = {
  scanned: number;
  removed: number;
  kept: number;
  failed: number;
  unavailable: boolean;
  details: string[];
};

export function isManagedCheckoutClassifyUnavailable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown tool|tool not found|not a registered tool|method not found|-32601/i.test(message);
}

function listCheckoutCandidates(managedRoot: string): ManagedCheckoutCandidate[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(managedRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const candidates: ManagedCheckoutCandidate[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = path.join(managedRoot, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    candidates.push({ path: full, hasGit: fs.existsSync(path.join(full, ".git")) });
  }
  return candidates;
}

function emptyResult(): PruneManagedCheckoutsResult {
  return { scanned: 0, removed: 0, kept: 0, failed: 0, unavailable: false, details: [] };
}

export async function pruneStaleManagedCheckouts(input: {
  managedRoot: string;
  classify: ClassifyManagedCheckouts;
  runGit?: typeof defaultRunGit;
}): Promise<PruneManagedCheckoutsResult> {
  const managedRoot = path.resolve(input.managedRoot.trim());
  const result = emptyResult();
  const candidates = listCheckoutCandidates(managedRoot);
  result.scanned = candidates.length;
  if (candidates.length === 0) return result;

  const decisions: ManagedCheckoutDecision[] = [];
  for (let index = 0; index < candidates.length; index += CLASSIFY_BATCH) {
    const batch = candidates.slice(index, index + CLASSIFY_BATCH);
    try {
      decisions.push(...(await input.classify(batch)));
    } catch (error) {
      if (isManagedCheckoutClassifyUnavailable(error)) {
        return { ...emptyResult(), scanned: candidates.length, unavailable: true };
      }
      throw error;
    }
  }

  const byPath = new Map(decisions.map((decision) => [path.resolve(decision.path), decision]));
  for (const candidate of candidates) {
    const decision = byPath.get(path.resolve(candidate.path));
    if (!decision || decision.action !== "delete") {
      result.kept += 1;
      continue;
    }
    const check = assertPathInsideManagedRoot(candidate.path, managedRoot);
    if (!check.ok) {
      result.failed += 1;
      result.details.push(`refused ${candidate.path}: ${check.reason}`);
      continue;
    }
    let realRoot: string;
    try {
      realRoot = fs.realpathSync(managedRoot);
    } catch {
      result.failed += 1;
      result.details.push(`refused ${candidate.path}: managed root is missing`);
      continue;
    }
    if (path.dirname(check.path) !== realRoot) {
      result.failed += 1;
      result.details.push(`refused ${candidate.path}: not a direct checkout`);
      continue;
    }
    try {
      if (fs.lstatSync(check.path).isSymbolicLink()) {
        result.failed += 1;
        result.details.push(`refused ${candidate.path}: symlink`);
        continue;
      }
      fs.rmSync(check.path, { recursive: true, force: true });
      result.removed += 1;
      result.details.push(`removed ${check.path}`);
    } catch (error) {
      result.failed += 1;
      result.details.push(
        `failed ${candidate.path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const git = input.runGit ?? defaultRunGit;
  let remaining: fs.Dirent[] = [];
  try {
    remaining = fs.readdirSync(managedRoot, { withFileTypes: true });
  } catch {
    remaining = [];
  }
  for (const entry of remaining) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = path.join(managedRoot, entry.name);
    try {
      if (fs.lstatSync(full).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    if (!fs.existsSync(path.join(full, ".git"))) continue;
    await git(full, ["worktree", "prune"]);
  }
  return result;
}

export function formatManagedCheckoutPruneLog(result: PruneManagedCheckoutsResult): string | null {
  if (result.unavailable || result.scanned === 0) return null;
  const failed = result.failed ? ` failed=${result.failed}` : "";
  return `Checkout prune: scanned=${result.scanned} removed=${result.removed} kept=${result.kept}${failed}`;
}
