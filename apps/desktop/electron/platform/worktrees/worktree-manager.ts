import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type {
  CatalogStorage,
  WorktreeCatalogEntry,
  WorktreeCatalogSnapshot,
} from "@pi-gui/catalogs";
import type { WorkspaceRef } from "@pi-gui/session-driver";

const execFileAsync = promisify(execFile);

export interface GitWorktreeManagerOptions {
  readonly catalogStorage: CatalogStorage;
  /**
   * Which linked worktrees the app created and may list or remove. Others are
   * the user's own checkouts and are left out of every folder's worktree list.
   * Defaults to every linked worktree.
   */
  readonly isAppWorktreePath?: (path: string) => Promise<boolean>;
}

export interface CreateWorktreeOptions {
  readonly path: string;
  readonly branchName: string;
  readonly startPoint?: string;
  readonly displayName?: string;
}

interface RemoveWorktreeOptions {
  readonly force?: boolean;
  /** Gets the folder that Git is about to delete, and throws to keep it. */
  readonly beforeRemoval?: (path: string) => void;
}

/** What a call made itself, and the commit it began with. */
export interface MadeWorktree {
  readonly path: string;
  readonly branchName: string;
  readonly madeAt: string;
}

export interface PruneOrphanedWorktreesInput {
  /** Absolute, profile-owned root under which the app creates its worktrees. */
  readonly worktreeRoot: string;
  /** Canonicalized worktree/workspace paths that must never be pruned. */
  readonly referencedPaths: ReadonlySet<string>;
}

export interface PruneOrphanedWorktreesResult {
  readonly removed: readonly string[];
  readonly skipped: readonly string[];
}

export interface GitWorkspaceInspection {
  readonly canonicalPath: string;
  readonly commonDir: string;
}

/** Looks at these folders again, and keeps which of them no worktree can be made from. */
export async function lookForGit(
  withoutGit: Set<string>,
  folders: readonly { readonly id: string; readonly path: string }[],
): Promise<void> {
  await Promise.all(
    folders.map(async ({ id, path }) => {
      if (await hasNoGit(path)) withoutGit.add(id);
      else withoutGit.delete(id);
    }),
  );
}

/**
 * Whether a folder is surely in no Git repository, so that no worktree can be made from it. Looks for
 * `.git` where git itself does, and does not ask git: a Mac without developer tools has none.
 */
export async function hasNoGit(folder: string): Promise<boolean> {
  try {
    for (let at = await realpath(folder); !(await holdsGit(at)); at = dirname(at)) {
      if (dirname(at) === at) return true;
    }
    return false;
  } catch {
    // What is away or cannot be read is not known.
    return false;
  }
}

async function holdsGit(folder: string): Promise<boolean> {
  try {
    await lstat(join(folder, ".git"));
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

export class GitWorktreeManager {
  constructor(private readonly options: GitWorktreeManagerOptions) {}

  async listWorktrees(workspace: WorkspaceRef): Promise<WorktreeCatalogSnapshot> {
    return this.options.catalogStorage.worktrees.listWorktrees(workspace.workspaceId);
  }

  /**
   * Rebuild one folder's worktree rows. Refreshes run one at a time so two
   * folders never both claim the same app worktree. `claimPath` hands a
   * worktree the folder just created to that folder, whoever listed it first.
   */
  async refreshWorktrees(
    workspace: WorkspaceRef,
    options: { readonly claimPath?: string } = {},
  ): Promise<WorktreeCatalogSnapshot> {
    const run = this.refreshQueue.then(() => this.refreshWorktreesNow(workspace, options));
    this.refreshQueue = run.catch(() => undefined);
    return run;
  }

  private refreshQueue: Promise<unknown> = Promise.resolve();

  private async refreshWorktreesNow(
    workspace: WorkspaceRef,
    options: { readonly claimPath?: string },
  ): Promise<WorktreeCatalogSnapshot> {
    const repoRoot = await resolveRepositoryRoot(workspace.path);
    if (options.claimPath) {
      await this.releaseClaimsElsewhere(workspace.workspaceId, options.claimPath);
    }
    const existing = await this.options.catalogStorage.worktrees.listWorktrees(
      workspace.workspaceId,
    );
    const discovered = await this.ownLinkedWorktrees(
      workspace,
      await listGitWorktrees(repoRoot, workspace, existing.worktrees),
    );
    await this.options.catalogStorage.worktrees.replaceWorkspaceWorktrees(
      workspace.workspaceId,
      discovered,
    );
    return { worktrees: discovered.map((entry) => ({ ...entry })) };
  }

  private async releaseClaimsElsewhere(workspaceId: string, path: string): Promise<void> {
    const catalog = await this.options.catalogStorage.worktrees.listWorktrees();
    const claimants = new Set(
      catalog.worktrees
        .filter((entry) => entry.path === path && entry.workspaceId !== workspaceId)
        .map((entry) => entry.workspaceId),
    );
    for (const claimant of claimants) {
      await this.options.catalogStorage.worktrees.replaceWorkspaceWorktrees(
        claimant,
        catalog.worktrees.filter((entry) => entry.workspaceId === claimant && entry.path !== path),
      );
    }
  }

  /**
   * Keep the workspace's own row and the app worktrees no other folder has
   * claimed, so each app worktree nests under exactly one folder.
   */
  private async ownLinkedWorktrees(
    workspace: WorkspaceRef,
    discovered: readonly WorktreeCatalogEntry[],
  ): Promise<WorktreeCatalogEntry[]> {
    const catalog = await this.options.catalogStorage.worktrees.listWorktrees();
    const claimedElsewhere = new Set(
      catalog.worktrees
        .filter((entry) => entry.kind === "linked" && entry.workspaceId !== workspace.workspaceId)
        .map((entry) => entry.path),
    );
    const isAppWorktreePath = this.options.isAppWorktreePath;
    const owned: WorktreeCatalogEntry[] = [];
    for (const entry of discovered) {
      if (
        entry.kind === "primary" ||
        (!claimedElsewhere.has(entry.path) &&
          (!isAppWorktreePath || (await isAppWorktreePath(entry.path))))
      ) {
        owned.push(entry);
      }
    }
    return owned;
  }

  async inspectWorkspace(workspace: WorkspaceRef): Promise<GitWorkspaceInspection> {
    return inspectGitWorkspace(workspace.path);
  }

  async createWorktree(
    workspace: WorkspaceRef,
    input: CreateWorktreeOptions,
  ): Promise<WorktreeCatalogEntry & MadeWorktree> {
    const repoRoot = await resolveRepositoryRoot(workspace.path);
    const normalizedPath = input.path.trim();
    if (!normalizedPath) {
      throw new Error("Worktree path cannot be empty.");
    }
    const folder = resolve(normalizedPath);
    const { branchName } = input;
    const madeAt = await findCommit(repoRoot, input.startPoint?.trim() || "HEAD");

    await mkdir(dirname(folder), { recursive: true });
    // Both fail when it is there already, so that what is undone below is surely this call's.
    await mkdir(folder);
    const path = await canonicalPath(folder);
    try {
      await runGit(["-C", repoRoot, "branch", branchName, madeAt]);
    } catch (error) {
      await rmdir(path).catch(() => undefined);
      throw error;
    }

    try {
      const entry = await this.addWorktree(workspace, repoRoot, path, input);
      return { ...entry, branchName, madeAt };
    } catch (error) {
      // Git can fail after it made the worktree, for example in a hook.
      throw await this.undoWorktree(workspace, { path, branchName, madeAt }, error);
    }
  }

  private async addWorktree(
    workspace: WorkspaceRef,
    repoRoot: string,
    worktreePath: string,
    input: CreateWorktreeOptions,
  ): Promise<WorktreeCatalogEntry> {
    await runGit(["-C", repoRoot, "worktree", "add", worktreePath, input.branchName]);

    const canonicalWorktreePath = await canonicalPath(worktreePath);
    const snapshot = await this.refreshWorktrees(workspace, { claimPath: canonicalWorktreePath });
    const created = snapshot.worktrees.find((entry) => entry.worktreeId === canonicalWorktreePath);
    if (!created) {
      throw new Error(
        `Worktree ${canonicalWorktreePath} was created but is missing from the catalog.`,
      );
    }
    if (input.displayName?.trim()) {
      const next = { ...created, displayName: input.displayName.trim() };
      await this.options.catalogStorage.worktrees.upsertWorktree(next);
      return next;
    }
    return created;
  }

  async removeWorktree(
    workspace: WorkspaceRef,
    worktreeId: string,
    options: RemoveWorktreeOptions = {},
  ): Promise<string> {
    // Its ID is where it really was when it was listed.
    if (await leadsElsewhere(worktreeId)) {
      throw new Error(
        "This worktree was moved, and its old place leads to another one, so nothing was removed.",
      );
    }
    const targetPath = worktreeId;
    const repoRoot = await resolveRepositoryRoot(workspace.path);
    const existing = await this.options.catalogStorage.worktrees.getWorktree(worktreeId);
    if (
      existing?.kind === "primary" ||
      (!existing && targetPath === (await canonicalPath(workspace.path)))
    ) {
      throw new Error("The primary workspace cannot be removed as a git worktree.");
    }
    if (
      this.options.isAppWorktreePath &&
      !(await this.isRemovableAppWorktree(repoRoot, targetPath))
    ) {
      throw new Error("Only worktrees created by Mahoraga can be removed here.");
    }
    // Git deletes these without a word.
    if (!options.force && (await exists(targetPath)) && (await holdsHiddenChanges(targetPath))) {
      throw new Error(
        "This worktree has changes in files that Git was told not to look at, so it was not removed. Commit or undo them first.",
      );
    }

    options.beforeRemoval?.(targetPath);
    try {
      await runGit([
        ...COUNT_NEW_FILES,
        "-C",
        repoRoot,
        "worktree",
        "remove",
        ...(options.force ? ["--force"] : []),
        targetPath,
      ]);
    } catch (error) {
      const refreshed = await this.refreshWorktrees(workspace);
      if (!refreshed.worktrees.some((entry) => entry.worktreeId === targetPath)) {
        await deleteAppWorktreeBranch(repoRoot, existing?.branchName);
        return targetPath;
      }
      if (!options.force && (await holdsUnsavedFiles(targetPath).catch(() => false))) {
        throw new Error(
          "This worktree has changes that are not committed, so it was not removed. Commit or delete them first.",
          { cause: error },
        );
      }
      throw error;
    }

    await this.refreshWorktrees(workspace);
    await deleteAppWorktreeBranch(repoRoot, existing?.branchName);
    return targetPath;
  }

  /**
   * Location alone does not prove pi-gui made a checkout, so removal also needs
   * the `pi/*` branch every app worktree is created on (as the startup prune does).
   * The repository is asked, because the folder itself can be gone.
   */
  private async isRemovableAppWorktree(repoRoot: string, path: string): Promise<boolean> {
    if (!(await this.options.isAppWorktreePath?.(path))) {
      return false;
    }
    const info = await inspectLinkedWorktree(path, repoRoot).catch(() => undefined);
    return Boolean(info?.branchName?.startsWith("pi/"));
  }

  /**
   * Takes back a worktree that a call just made and could not use. Nobody is asked, so only one that
   * is as it was made goes: no file in it is new or changed, and no commit was added. Gives the
   * failure to tell, which says where the worktree is when it was kept. Never throws.
   */
  async undoWorktree(
    workspace: WorkspaceRef,
    made: MadeWorktree,
    failure: unknown,
  ): Promise<unknown> {
    const { path, branchName, madeAt } = made;
    try {
      if (await leadsElsewhere(path)) throw new Error("it was moved");
      const repoRoot = await resolveRepositoryRoot(workspace.path);
      // Git can have failed before it put anything there.
      if (!(await removeEmptyFolder(path))) {
        if (!(await isAsMade(path, made))) throw new Error("something was put there");
        await runGit([...COUNT_NEW_FILES, "-C", repoRoot, "worktree", "remove", path]);
      }
      const ref = `refs/heads/${branchName}`;
      // The worktree can have been moved instead, and `update-ref` does not ask for that.
      const user = await runGit(["-C", repoRoot, "for-each-ref", "--format=%(worktreepath)", ref]);
      if (user.trim()) throw new Error(`the worktree ${user.trim()} has it`);
      // Only while it is at that commit. `branch -d` would ask whether the first folder has it.
      await runGit(["-C", repoRoot, "update-ref", "-d", ref, madeAt]);
      return failure;
    } catch (kept) {
      const isThere = await exists(path).catch(() => true);
      const what = isThere ? `the new worktree ${path}` : `the new branch ${branchName}`;
      console.warn(`pi-gui: kept ${what}: ${errorMessage(kept)}`);
      if (!isThere) return failure;
      return new Error(
        `${errorMessage(failure)}\nThe new worktree may hold something that was added meanwhile, so it was kept. It is in ${path}, on the branch ${branchName}.`,
        { cause: failure },
      );
    } finally {
      await this.refreshWorktrees(workspace).catch(() => undefined);
    }
  }

  /**
   * Startup reconcile pass: remove git worktrees under the app's worktree root
   * that no longer have a catalog/session reference. Only merged `pi/*` branches
   * are eligible. Never force-removes a dirty worktree (a non-`--force`
   * `git worktree remove` refuses when the tree is modified), and leaves one with
   * ignored or hidden changes too, which git would delete: nobody is asked here. So user work
   * is never destroyed — protected worktrees are skipped and reported instead.
   */
  async pruneOrphanedWorktrees(
    input: PruneOrphanedWorktreesInput,
  ): Promise<PruneOrphanedWorktreesResult> {
    const worktreeRoot = await canonicalPath(input.worktreeRoot);
    const removed: string[] = [];
    const skipped: string[] = [];

    const candidates = await listAppWorktreeCandidates(worktreeRoot);
    for (const candidatePath of candidates) {
      if (input.referencedPaths.has(candidatePath)) {
        continue;
      }
      let repoRoot: string;
      let branchName: string | undefined;
      try {
        const info = await inspectLinkedWorktree(candidatePath);
        if (!info) {
          skipped.push(candidatePath);
          continue;
        }
        repoRoot = info.repoRoot;
        branchName = info.branchName;
      } catch {
        skipped.push(candidatePath);
        continue;
      }

      if (!branchName?.startsWith("pi/") || !(await isBranchMergedIntoHead(repoRoot, branchName))) {
        skipped.push(candidatePath);
        continue;
      }

      try {
        if (await mayHoldWork(candidatePath)) {
          throw new Error("it holds files that are in no commit");
        }
        // No `--force`: git refuses to remove a dirty worktree, protecting user work.
        await runGit([...COUNT_NEW_FILES, "-C", repoRoot, "worktree", "remove", candidatePath]);
        removed.push(candidatePath);
        await deleteAppWorktreeBranch(repoRoot, branchName);
      } catch (error) {
        skipped.push(candidatePath);
        console.warn(`pi-gui: kept orphaned worktree ${candidatePath}: ${errorMessage(error)}`);
      }
    }

    return { removed, skipped };
  }
}

/**
 * Delete an app-created worktree branch after its worktree was removed. Only
 * touches `pi/*` branches, and uses the safe `git branch -d` (refuses to delete
 * unmerged work) so a leaked branch is preferred over lost commits.
 */
async function deleteAppWorktreeBranch(
  repoRoot: string,
  branchName: string | undefined,
): Promise<void> {
  if (!branchName || !branchName.startsWith("pi/")) {
    return;
  }
  try {
    await runGit(["-C", repoRoot, "branch", "-d", branchName]);
  } catch (error) {
    console.warn(
      `pi-gui: kept branch ${branchName} after worktree removal: ${errorMessage(error)}`,
    );
  }
}

/** Git removes a worktree with new files in it when it is set to hide them, unless told otherwise. */
const COUNT_NEW_FILES = ["-c", "status.showUntrackedFiles=normal"];

async function holdsUnsavedFiles(
  worktreePath: string,
  options: readonly string[] = [],
): Promise<boolean> {
  const status = ["status", "--porcelain", ...options];
  return (await runGit([...COUNT_NEW_FILES, "-C", worktreePath, ...status])) !== "";
}

/** Whether there can be anything that is in no commit. Asked where no person is. */
async function mayHoldWork(worktreePath: string): Promise<boolean> {
  return (
    (await holdsUnsavedFiles(worktreePath, ["--ignored"])) || (await hidesChanges(worktreePath))
  );
}

/**
 * Whether Git was told not to look at some files (`assume-unchanged`, `skip-worktree`), which then
 * look unchanged everywhere. A sparse checkout marks the files that it leaves out.
 */
async function hidesChanges(worktreePath: string): Promise<boolean> {
  return /^[a-zS] /m.test(await runGit(["-C", worktreePath, "ls-files", "-v"]));
}

/** Whether one of them is there and differs. A list of files without marks shows it. */
async function holdsHiddenChanges(worktreePath: string): Promise<boolean> {
  if (!(await hidesChanges(worktreePath))) return false;
  const folder = await mkdtemp(join(tmpdir(), "mahoraga-index-"));
  const env = { GIT_INDEX_FILE: join(folder, "index") };
  try {
    await runGit(["-C", worktreePath, "read-tree", "--no-sparse-checkout", "HEAD"], env);
    const there = ["diff", "--name-only", "--diff-filter=d"];
    return (await runGit(["-C", worktreePath, ...there], env)) !== "";
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function isAsMade(path: string, { branchName, madeAt }: MadeWorktree): Promise<boolean> {
  const branch = await runGit(["-C", path, "rev-parse", "--symbolic-full-name", "HEAD"]);
  return (
    branch.trim() === `refs/heads/${branchName}` &&
    (await findCommit(path, "HEAD")) === madeAt &&
    !(await mayHoldWork(path))
  );
}

async function findCommit(folder: string, name: string): Promise<string> {
  try {
    return (await runGit(["-C", folder, "rev-parse", "--verify", `${name}^{commit}`])).trim();
  } catch (error) {
    if (name !== "HEAD") throw error;
    throw new Error(
      "This folder has no commit yet. Make its first commit, then create the worktree.",
      { cause: error },
    );
  }
}

/** Whether it is gone. One with anything in it stays. */
async function removeEmptyFolder(path: string): Promise<boolean> {
  try {
    await rmdir(path);
  } catch {
    return !(await exists(path));
  }
  return true;
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}

async function isBranchMergedIntoHead(repoRoot: string, branchName: string): Promise<boolean> {
  try {
    await runGit([
      "-C",
      repoRoot,
      "merge-base",
      "--is-ancestor",
      `refs/heads/${branchName}`,
      "HEAD",
    ]);
    return true;
  } catch {
    return false;
  }
}

async function listAppWorktreeCandidates(worktreeRoot: string): Promise<readonly string[]> {
  // Layout: <worktreeRoot>/<repoName>/<folder>
  let repoDirs: string[];
  try {
    repoDirs = (await readdir(worktreeRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const candidates: string[] = [];
  for (const repoDir of repoDirs) {
    let folders: string[];
    try {
      folders = (await readdir(join(worktreeRoot, repoDir), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      continue;
    }
    for (const folder of folders) {
      candidates.push(await canonicalPath(join(worktreeRoot, repoDir, folder)));
    }
  }
  return candidates;
}

async function inspectLinkedWorktree(
  worktreePath: string,
  askedIn = worktreePath,
): Promise<{ readonly repoRoot: string; readonly branchName?: string } | undefined> {
  const output = await runGit(["-C", askedIn, "worktree", "list", "--porcelain"]);
  const blocks = output.split(/\n\s*\n/).filter((block) => block.trim());
  let repoRoot: string | undefined;
  let branchName: string | undefined;
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((line) => line.trim());
    const worktreeLine = lines.find((line) => line.startsWith("worktree "));
    if (!worktreeLine) {
      continue;
    }
    const entryPath = await canonicalPath(worktreeLine.slice("worktree ".length).trim());
    if (repoRoot === undefined) {
      repoRoot = entryPath; // first entry is the main worktree
    }
    if (entryPath === worktreePath) {
      const branchLine = lines.find((line) => line.startsWith("branch "));
      if (branchLine) {
        branchName = normalizeBranchName(branchLine.slice("branch ".length).trim());
      }
    }
  }
  if (!repoRoot || repoRoot === worktreePath) {
    return undefined; // not a linked worktree
  }
  return { repoRoot, ...(branchName ? { branchName } : {}) };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function resolveRepositoryRoot(workspacePath: string): Promise<string> {
  const output = await runGit(["-C", workspacePath, "rev-parse", "--show-toplevel"]);
  return canonicalPath(output.trim());
}

async function inspectGitWorkspace(workspacePath: string): Promise<GitWorkspaceInspection> {
  const canonicalPathValue = await canonicalPath(workspacePath);
  const commonDirPath = (
    await runGit(["-C", workspacePath, "rev-parse", "--path-format=absolute", "--git-common-dir"])
  ).trim();

  return {
    canonicalPath: canonicalPathValue,
    commonDir: await canonicalPath(commonDirPath),
  };
}

async function listGitWorktrees(
  repoRoot: string,
  workspace: WorkspaceRef,
  existingEntries: readonly WorktreeCatalogEntry[],
): Promise<WorktreeCatalogEntry[]> {
  const output = await runGit(["-C", repoRoot, "worktree", "list", "--porcelain"]);
  const existing = new Map(existingEntries.map((entry) => [entry.worktreeId, entry]));
  const discovered = new Map<string, WorktreeCatalogEntry>();

  for (const block of output.split(/\n\s*\n/)) {
    const entry = await parseWorktreeBlock(block, workspace, existing);
    if (entry) {
      discovered.set(entry.worktreeId, mergeWorktreeEntry(entry, existing.get(entry.worktreeId)));
    }
  }

  const workspacePath = await canonicalPath(workspace.path);
  if (!discovered.has(workspacePath)) {
    const primaryPath = workspacePath;
    discovered.set(
      primaryPath,
      mergeWorktreeEntry(
        {
          worktreeId: primaryPath,
          workspaceId: workspace.workspaceId,
          path: primaryPath,
          displayName: workspace.displayName?.trim() || basename(primaryPath) || primaryPath,
          kind: "primary",
          status: "ready",
          createdAt: nowIso(),
          updatedAt: nowIso(),
        },
        existing.get(primaryPath),
      ),
    );
  }

  return [...discovered.values()].sort(compareWorktreeEntries);
}

async function parseWorktreeBlock(
  block: string,
  workspace: WorkspaceRef,
  existing: ReadonlyMap<string, WorktreeCatalogEntry>,
): Promise<WorktreeCatalogEntry | undefined> {
  const lines = block
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return undefined;
  }

  const worktreeLine = lines.find((line) => line.startsWith("worktree "));
  if (!worktreeLine) {
    return undefined;
  }

  const path = await canonicalPath(worktreeLine.slice("worktree ".length).trim());
  const workspacePath = await canonicalPath(workspace.path);
  const kind: WorktreeCatalogEntry["kind"] = path === workspacePath ? "primary" : "linked";
  const headLine = lines.find((line) => line.startsWith("HEAD "));
  const branchLine = lines.find((line) => line.startsWith("branch "));
  const status: WorktreeCatalogEntry["status"] = lines.includes("prunable") ? "missing" : "ready";
  const displayName =
    existing.get(path)?.displayName?.trim() || defaultWorktreeDisplayName(workspace, path, kind);
  const entry: WorktreeCatalogEntry = {
    worktreeId: path,
    workspaceId: workspace.workspaceId,
    path,
    displayName,
    kind,
    status,
    ...(headLine ? { headSha: headLine.slice("HEAD ".length).trim() } : {}),
    ...(branchLine
      ? { branchName: normalizeBranchName(branchLine.slice("branch ".length).trim()) }
      : {}),
    createdAt: existing.get(path)?.createdAt ?? nowIso(),
    updatedAt: nowIso(),
    ...(existing.get(path)?.pinned !== undefined ? { pinned: existing.get(path)?.pinned } : {}),
  };

  return entry;
}

function mergeWorktreeEntry(
  nextEntry: WorktreeCatalogEntry,
  existingEntry: WorktreeCatalogEntry | undefined,
): WorktreeCatalogEntry {
  const updatedAt =
    existingEntry && hasSameWorktreeIdentity(existingEntry, nextEntry)
      ? existingEntry.updatedAt
      : nextEntry.updatedAt;
  return {
    ...nextEntry,
    displayName: existingEntry?.displayName?.trim() || nextEntry.displayName,
    createdAt: existingEntry?.createdAt ?? nextEntry.createdAt,
    updatedAt,
    pinned: existingEntry?.pinned ?? nextEntry.pinned,
  };
}

function hasSameWorktreeIdentity(left: WorktreeCatalogEntry, right: WorktreeCatalogEntry): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.path === right.path &&
    left.kind === right.kind &&
    left.status === right.status &&
    left.branchName === right.branchName &&
    left.headSha === right.headSha
  );
}

function compareWorktreeEntries(left: WorktreeCatalogEntry, right: WorktreeCatalogEntry): number {
  if (left.kind !== right.kind) {
    return left.kind === "primary" ? -1 : 1;
  }
  if (left.pinned && !right.pinned) return -1;
  if (!left.pinned && right.pinned) return 1;
  if (left.updatedAt !== right.updatedAt) {
    return right.updatedAt.localeCompare(left.updatedAt);
  }
  return left.displayName.localeCompare(right.displayName);
}

function defaultWorktreeDisplayName(
  workspace: WorkspaceRef,
  path: string,
  kind: WorktreeCatalogEntry["kind"],
): string {
  if (kind === "primary") {
    return workspace.displayName?.trim() || basename(path) || path;
  }
  return basename(path) || path;
}

function normalizeBranchName(value: string): string | undefined {
  const branch = value.replace(/^refs\/heads\//, "").trim();
  return branch.length > 0 && branch !== "detached" ? branch : undefined;
}

async function runGit(args: readonly string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    ...(env ? { env: { ...process.env, ...env } } : {}),
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Whether the real path that a worktree had is a link now, or a folder above it is. What is found
 * there can be another worktree.
 */
async function leadsElsewhere(path: string): Promise<boolean> {
  const isLink = (await lstat(path).catch(() => undefined))?.isSymbolicLink() ?? false;
  return isLink || join(await canonicalPath(dirname(path)), basename(path)) !== path;
}

async function canonicalPath(pathValue: string): Promise<string> {
  const resolved = resolve(pathValue);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}
