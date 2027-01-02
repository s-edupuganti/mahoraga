import { execFile } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { CatalogStorage, WorktreeCatalogEntry } from "@pi-gui/catalogs";
import type { WorkspaceRef } from "@pi-gui/session-driver";
import { listWorktreesWhereGitIs } from "../../electron/application/app-store-utils";
import { appWorktreeRootMatcher } from "../../electron/platform/worktrees/app-worktree-roots";
import { GitWorktreeManager, lookForGit } from "../../electron/platform/worktrees/worktree-manager";
import { createWorkspaceOwner } from "../../electron/workspace/app-store-workspace";

const execFileAsync = promisify(execFile);

/**
 * Direct unit coverage for the destructive worktree lifecycle logic — the
 * transactional-create rollback, the branch cleanup on removal, and the startup
 * GC prune. Runs in Node (no Electron surface); every git command targets a
 * throwaway repo, never pi-gui itself.
 */

class FakeCatalog {
  private readonly byWorkspace = new Map<string, WorktreeCatalogEntry[]>();

  readonly worktrees = {
    listWorktrees: async (workspaceId?: string) => {
      const entries = workspaceId
        ? (this.byWorkspace.get(workspaceId) ?? [])
        : [...this.byWorkspace.values()].flat();
      return { worktrees: entries.map((entry) => ({ ...entry })) };
    },
    getWorktree: async (worktreeId: string) =>
      [...this.byWorkspace.values()].flat().find((entry) => entry.worktreeId === worktreeId),
    upsertWorktree: async (entry: WorktreeCatalogEntry) => {
      const bucket = this.byWorkspace.get(entry.workspaceId) ?? [];
      const next = bucket.filter((existing) => existing.worktreeId !== entry.worktreeId);
      next.push({ ...entry });
      this.byWorkspace.set(entry.workspaceId, next);
    },
    deleteWorktree: async (worktreeId: string) => {
      for (const [workspaceId, bucket] of this.byWorkspace) {
        this.byWorkspace.set(
          workspaceId,
          bucket.filter((entry) => entry.worktreeId !== worktreeId),
        );
      }
    },
    replaceWorkspaceWorktrees: async (
      workspaceId: string,
      entries: readonly WorktreeCatalogEntry[],
    ) => {
      this.byWorkspace.set(
        workspaceId,
        entries.map((entry) => ({ ...entry })),
      );
    },
  };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function makeRepo(root: string): Promise<string> {
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  await writeFile(join(repo, "seed.txt"), "seed\n");
  await git(repo, "add", "seed.txt");
  await git(repo, "commit", "-qm", "seed");
  return realpath(repo);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  const output = await git(repo, "branch", "--list", branch);
  return output.includes(branch);
}

function makeManager(appWorktreeRoot?: string): {
  manager: GitWorktreeManager;
  catalog: FakeCatalog;
} {
  const catalog = new FakeCatalog();
  const manager = new GitWorktreeManager({
    catalogStorage: catalog as unknown as CatalogStorage,
    ...(appWorktreeRoot ? { isAppWorktreePath: appWorktreeRootMatcher(appWorktreeRoot) } : {}),
  });
  return { manager, catalog };
}

test("rolls back a just-created worktree and its branch on failed thread creation", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-rollback-"));
  try {
    const repo = await makeRepo(root);
    const workspace: WorkspaceRef = { workspaceId: "ws", path: repo, displayName: "repo" };
    const { manager } = makeManager();

    const worktreePath = join(root, "worktrees", "repo", "roll-abc123");
    const branchName = "pi/roll-abc123";
    const created = await manager.createWorktree(workspace, {
      path: worktreePath,
      branchName,
      startPoint: "HEAD",
      displayName: "Roll",
    });
    expect(await pathExists(created.path)).toBe(true);
    expect(await branchExists(repo, branchName)).toBe(true);

    // Simulate the downstream failure path: roll the worktree back.
    await manager.destroyWorktree(workspace, { path: created.path, branchName });

    expect(await pathExists(created.path)).toBe(false);
    expect(await branchExists(repo, branchName)).toBe(false);
    const remaining = await manager.listWorktrees(workspace);
    expect(remaining.worktrees.some((entry) => entry.worktreeId === created.worktreeId)).toBe(
      false,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("removeWorktree deletes the merged pi/* branch but keeps unmerged work", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-remove-"));
  try {
    const repo = await makeRepo(root);
    const workspace: WorkspaceRef = { workspaceId: "ws", path: repo, displayName: "repo" };
    const { manager } = makeManager();

    const mergedPath = join(root, "worktrees", "repo", "merged-1");
    const merged = await manager.createWorktree(workspace, {
      path: mergedPath,
      branchName: "pi/merged-1",
      startPoint: "HEAD",
    });
    await manager.removeWorktree(workspace, merged.worktreeId);
    expect(await pathExists(merged.path)).toBe(false);
    expect(await branchExists(repo, "pi/merged-1")).toBe(false);

    const unmergedPath = join(root, "worktrees", "repo", "unmerged-1");
    const unmerged = await manager.createWorktree(workspace, {
      path: unmergedPath,
      branchName: "pi/unmerged-1",
      startPoint: "HEAD",
    });
    await writeFile(join(unmerged.path, "work.txt"), "unmerged work\n");
    await git(unmerged.path, "add", "work.txt");
    await git(unmerged.path, "commit", "-qm", "unmerged");
    await manager.removeWorktree(workspace, unmerged.worktreeId, { force: true });
    expect(await pathExists(unmerged.path)).toBe(false);
    // Safe delete must refuse the unmerged branch: leaked branch beats lost commits.
    expect(await branchExists(repo, "pi/unmerged-1")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("pruneOrphanedWorktrees removes clean merged orphans and fails closed for protected worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-prune-"));
  try {
    const repo = await makeRepo(root);
    const workspace: WorkspaceRef = { workspaceId: "ws", path: repo, displayName: "repo" };
    const { manager } = makeManager();
    const worktreeRoot = join(root, "worktrees");

    const referenced = await manager.createWorktree(workspace, {
      path: join(worktreeRoot, "repo", "referenced"),
      branchName: "pi/referenced",
      startPoint: "HEAD",
    });
    const orphan = await manager.createWorktree(workspace, {
      path: join(worktreeRoot, "repo", "orphan"),
      branchName: "pi/orphan",
      startPoint: "HEAD",
    });
    const dirty = await manager.createWorktree(workspace, {
      path: join(worktreeRoot, "repo", "dirty"),
      branchName: "pi/dirty",
      startPoint: "HEAD",
    });
    await writeFile(join(dirty.path, "scratch.txt"), "uncommitted\n");
    const unmerged = await manager.createWorktree(workspace, {
      path: join(worktreeRoot, "repo", "unmerged"),
      branchName: "pi/unmerged",
      startPoint: "HEAD",
    });
    await writeFile(join(unmerged.path, "work.txt"), "committed but unmerged\n");
    await git(unmerged.path, "add", "work.txt");
    await git(unmerged.path, "commit", "-qm", "unmerged work");
    const nonAppPath = join(worktreeRoot, "repo", "non-app");
    await git(repo, "worktree", "add", "-b", "feature/manual", nonAppPath, "HEAD");
    const nonAppId = await realpath(nonAppPath);
    const detachedPath = join(worktreeRoot, "repo", "detached");
    await git(repo, "worktree", "add", "--detach", detachedPath, "HEAD");
    const detachedId = await realpath(detachedPath);
    const ambiguousPath = join(worktreeRoot, "repo", "not-a-worktree");
    await mkdir(ambiguousPath, { recursive: true });
    const ambiguousId = await realpath(ambiguousPath);

    const result = await manager.pruneOrphanedWorktrees({
      worktreeRoot,
      referencedPaths: new Set([await realpath(repo), referenced.worktreeId]),
    });

    expect(await pathExists(orphan.path)).toBe(false);
    expect(await branchExists(repo, "pi/orphan")).toBe(false);
    expect(result.removed).toContain(orphan.worktreeId);

    expect(await pathExists(referenced.path)).toBe(true);
    expect(await pathExists(dirty.path)).toBe(true);
    expect(await branchExists(repo, "pi/dirty")).toBe(true);
    expect(result.skipped).toContain(dirty.worktreeId);

    expect(await pathExists(unmerged.path)).toBe(true);
    expect(await branchExists(repo, "pi/unmerged")).toBe(true);
    expect(result.skipped).toContain(unmerged.worktreeId);

    for (const protectedId of [nonAppId, detachedId, ambiguousId]) {
      expect(await pathExists(protectedId)).toBe(true);
      expect(result.skipped).toContain(protectedId);
    }
    expect(await branchExists(repo, "feature/manual")).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("app worktree paths are matched inside the profile root only, even before it exists", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-roots-"));
  try {
    const isAppWorktreePath = appWorktreeRootMatcher(join(root, "worktrees"));
    expect(await isAppWorktreePath(join(root, "worktrees", "repo", "task-1"))).toBe(true);
    expect(await isAppWorktreePath(join(root, "worktrees"))).toBe(false);
    expect(await isAppWorktreePath(join(root, "worktrees-old", "repo", "task-1"))).toBe(false);
    expect(await isAppWorktreePath(join(root, "worktrees", "..", "repo"))).toBe(false);
    // Git reports resolved paths; a root reached through a symlink must still match.
    await mkdir(join(root, "real", "worktrees", "repo", "task-2"), { recursive: true });
    await symlink(join(root, "real"), join(root, "linked"));
    const throughLink = appWorktreeRootMatcher(join(root, "linked", "worktrees"));
    expect(
      await throughLink(await realpath(join(root, "real", "worktrees", "repo", "task-2"))),
    ).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("folders list only the app worktrees they own and never remove the user's own checkouts", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-owner-"));
  try {
    const repo = await makeRepo(root);
    const userCheckout = join(root, "elsewhere", "feature");
    await mkdir(join(root, "elsewhere"), { recursive: true });
    await git(repo, "worktree", "add", "-b", "feature/mine", userCheckout, "HEAD");
    const main: WorkspaceRef = { workspaceId: "main", path: repo, displayName: "repo" };
    const mine: WorkspaceRef = {
      workspaceId: "mine",
      path: await realpath(userCheckout),
      displayName: "feature",
    };
    const { manager } = makeManager(join(root, "worktrees"));

    const created = await manager.createWorktree(mine, {
      path: join(root, "worktrees", "repo", "task-1"),
      branchName: "pi/task-1",
      startPoint: "HEAD",
    });
    const linkedPaths = async (workspace: WorkspaceRef) =>
      (await manager.refreshWorktrees(workspace)).worktrees
        .filter((entry) => entry.kind === "linked")
        .map((entry) => entry.path);

    // The main checkout sees neither the user's checkout nor the worktree the other folder made.
    expect(await linkedPaths(main)).toEqual([]);
    expect(await linkedPaths(mine)).toEqual([created.path]);

    // Even a checkout no folder has opened, which the catalog does not know, is refused.
    const unopened = join(root, "elsewhere", "unopened");
    await git(repo, "worktree", "add", "-b", "feature/unopened", unopened, "HEAD");
    await expect(manager.removeWorktree(main, unopened)).rejects.toThrow(
      "Only worktrees created by Mahoraga can be removed here.",
    );
    expect(await pathExists(unopened)).toBe(true);
    await manager.removeWorktree(mine, created.worktreeId);
    expect(await pathExists(created.path)).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a user's checkout inside the app worktree folder still cannot be removed", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-managed-user-"));
  try {
    const repo = await makeRepo(root);
    const main: WorkspaceRef = { workspaceId: "main", path: repo, displayName: "repo" };
    const { manager } = makeManager(join(root, "worktrees"));
    const manual = join(root, "worktrees", "repo", "manual");
    await mkdir(join(root, "worktrees", "repo"), { recursive: true });
    await git(repo, "worktree", "add", "-b", "feature/manual", manual, "HEAD");

    await expect(manager.removeWorktree(main, manual)).rejects.toThrow(
      "Only worktrees created by Mahoraga can be removed here.",
    );
    expect(await pathExists(manual)).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the folder that creates a worktree keeps it even if another folder listed it first", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-claim-"));
  try {
    const repo = await makeRepo(root);
    const main: WorkspaceRef = { workspaceId: "main", path: repo, displayName: "repo" };
    const other: WorkspaceRef = {
      workspaceId: "other",
      path: join(root, "other"),
      displayName: "other",
    };
    await git(repo, "worktree", "add", "-b", "feature/other", other.path, "HEAD");
    const { manager } = makeManager(join(root, "worktrees"));
    const created = join(root, "worktrees", "repo", "task-1");
    await mkdir(dirname(created), { recursive: true });
    await git(repo, "worktree", "add", "-b", "pi/task-1", created, "HEAD");
    const createdPath = await realpath(created);

    // Another folder refreshes between `git worktree add` and the creator's refresh.
    await manager.refreshWorktrees({ ...other, path: await realpath(other.path) });
    expect((await manager.listWorktrees(other)).worktrees.map((entry) => entry.path)).toContain(
      createdPath,
    );

    const claimed = await manager.refreshWorktrees(main, { claimPath: createdPath });
    expect(claimed.worktrees.map((entry) => entry.path)).toContain(createdPath);
    expect((await manager.listWorktrees(other)).worktrees.map((entry) => entry.path)).not.toContain(
      createdPath,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder counts as one without Git only when that is certain", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-no-git-"));
  const locked = join(root, "locked");
  try {
    const repo = await makeRepo(root);
    const linked = join(root, "linked");
    await git(repo, "worktree", "add", "-b", "feature/linked", linked, "HEAD");
    for (const name of ["plain", "locked/inner", "repo/docs"])
      await mkdir(join(root, name), { recursive: true });
    await symlink(join(repo, "docs"), join(root, "link-to-docs"));
    await chmod(locked, 0o000);
    const names = ["plain", "repo", "repo/docs", "link-to-docs", "linked", "locked/inner", "gone"];
    const folders = names.map((name) => ({ id: name, path: join(root, name) }));

    const withoutGit = new Set<string>(["removed from the app"]);
    await lookForGit(withoutGit, folders);
    // Nobody is kept out of a folder that is locked on Windows or for root.
    const expected = ["removed from the app", "plain"];
    expect([...withoutGit].filter((id) => id !== "locked/inner")).toEqual(expected);
    if (process.platform !== "win32" && process.getuid?.() !== 0)
      expect([...withoutGit]).toEqual(expected);

    await git(join(root, "plain"), "init", "-q");
    await lookForGit(withoutGit, folders.slice(0, 1));
    expect([...withoutGit]).not.toContain("plain");
  } finally {
    await chmod(locked, 0o700).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("every folder but one without Git has a list of worktrees, be it empty", () => {
  const worktree = { id: "w", rootWorkspaceId: "site", name: "w", path: "/w", updatedAt: "" };
  const listed = {
    site: [{ ...worktree, status: "ready" as const }],
    "not open": [{ ...worktree, status: "ready" as const }],
  };
  const lists = listWorktreesWhereGitIs(listed, ["site", "app", "papers"], new Set(["papers"]));
  expect(lists).toEqual({ site: listed.site, app: [], "not open": listed["not open"] });
  // The same again, once the last worktree is gone and with it the folder's Git.
  expect(listWorktreesWhereGitIs({ ...lists, app: [] }, ["app"], new Set(["app"]))).toEqual({
    site: listed.site,
    "not open": listed["not open"],
  });
});

test("a worktree with new files is kept, also when Git is set to hide them", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-hidden-"));
  const repo = await makeRepo(root);
  const main: WorkspaceRef = { workspaceId: "main", path: repo, displayName: "repo" };
  const worktreeRoot = join(root, "worktrees");
  const { manager } = makeManager(worktreeRoot);
  await git(repo, "config", "status.showUntrackedFiles", "no");
  const created = await manager.createWorktree(main, {
    path: join(worktreeRoot, "repo", "task-1"),
    branchName: "pi/task-1",
  });
  const work = join(created.path, "new.txt");
  await writeFile(work, "not committed\n");

  await expect(manager.removeWorktree(main, created.worktreeId)).rejects.toThrow(
    "has changes that are not committed",
  );
  expect(await pathExists(work)).toBe(true);
  // At the start nobody is even asked.
  const pruned = await manager.pruneOrphanedWorktrees({ worktreeRoot, referencedPaths: new Set() });
  expect(pruned).toEqual({ removed: [], skipped: [created.path] });
  expect(await pathExists(work)).toBe(true);
  await rm(root, { recursive: true, force: true });
});

test("the start removes no worktree that holds files Git ignores", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-ignored-"));
  const repo = await makeRepo(root);
  await writeFile(join(repo, ".gitignore"), ".env\n");
  await git(repo, "add", ".gitignore");
  await git(repo, "commit", "-qm", "ignore");
  const main: WorkspaceRef = { workspaceId: "main", path: repo, displayName: "repo" };
  const worktreeRoot = join(root, "worktrees");
  const { manager } = makeManager(worktreeRoot);
  const created = await manager.createWorktree(main, {
    path: join(worktreeRoot, "repo", "task-1"),
    branchName: "pi/task-1",
  });
  await writeFile(join(created.path, ".env"), "KEY=only-here\n");

  const pruned = await manager.pruneOrphanedWorktrees({ worktreeRoot, referencedPaths: new Set() });
  expect(pruned).toEqual({ removed: [], skipped: [created.path] });
  expect(await pathExists(join(created.path, ".env"))).toBe(true);
  await rm(root, { recursive: true, force: true });
});

test("a worktree that could not be made completely leaves nothing behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-hook-"));
  const repo = await makeRepo(root);
  const main: WorkspaceRef = { workspaceId: "main", path: repo, displayName: "repo" };
  const { manager } = makeManager(join(root, "worktrees"));
  // Git makes the folder and the branch first, and fails only then.
  await writeFile(join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\nexit 2\n");
  await chmod(join(repo, ".git", "hooks", "post-checkout"), 0o755);
  const path = join(root, "worktrees", "repo", "task-1");

  await expect(manager.createWorktree(main, { path, branchName: "pi/task-1" })).rejects.toThrow();
  expect(await pathExists(path)).toBe(false);
  expect(await branchExists(repo, "pi/task-1")).toBe(false);
  expect((await manager.refreshWorktrees(main)).worktrees.map((entry) => entry.path)).toEqual([
    repo,
  ]);

  // What was there before is not this call's to take away.
  await git(repo, "branch", "pi/older");
  await expect(manager.createWorktree(main, { path, branchName: "pi/older" })).rejects.toThrow();
  expect(await branchExists(repo, "pi/older")).toBe(true);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "mine.txt"), "mine\n");
  await expect(manager.createWorktree(main, { path, branchName: "pi/task-2" })).rejects.toThrow();
  expect(await pathExists(join(path, "mine.txt"))).toBe(true);
  await rm(root, { recursive: true, force: true });
});

test("a repository without a commit says what is missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-empty-"));
  const repo = join(root, "repo");
  await mkdir(repo);
  await git(repo, "init", "-q");
  const { manager } = makeManager(join(root, "worktrees"));
  await expect(
    manager.createWorktree(
      { workspaceId: "main", path: repo, displayName: "repo" },
      { path: join(root, "worktrees", "repo", "task-1"), branchName: "pi/task-1" },
    ),
  ).rejects.toThrow(/^This folder has no commit yet\./);
  await rm(root, { recursive: true, force: true });
});

test("Remove worktree works once the folder it was made from is no longer open", async () => {
  const root = await mkdtemp(join(tmpdir(), "wt-orphan-"));
  const repo = await makeRepo(root);
  // The app knows a folder by its path.
  const main: WorkspaceRef = { workspaceId: repo, path: repo, displayName: "repo" };
  const { manager, catalog } = makeManager(join(root, "worktrees"));
  const make = (name: string) =>
    manager.createWorktree(main, {
      path: join(root, "worktrees", "repo", name),
      branchName: `pi/${name}`,
    });
  const inUse = await make("in-use");
  const movedAway = await make("moved-away");
  await rename(movedAway.path, join(root, "moved"));

  const errors: unknown[] = [];
  const removed: string[] = [];
  let atWork: string | undefined = inUse.path;
  const owner = createWorkspaceOwner({
    initialize: async () => undefined,
    workspaceRefFromState: () => undefined,
    workspaceState: () => ({ workspaces: [] }),
    withError: async (error: unknown) => errors.push(error),
    withErrorHandling: (work: () => unknown) => work(),
    refreshState: async () => ({}),
    worktreeManager: manager,
    catalogStore: catalog,
    driver: {
      removeWorkspace: async (id: string) => removed.push(id),
      isWorkspaceAtWork: (id: string) => id === atWork,
    },
  } as never);

  // Git would delete the folder under a thread that still writes there.
  await owner.removeWorktree({ workspaceId: repo, worktreeId: inUse.worktreeId });
  expect(errors.splice(0)).toEqual(["A thread is still working in this worktree. Stop it first."]);
  expect(await pathExists(inUse.path)).toBe(true);
  expect(removed).toEqual([]);
  atWork = undefined;

  await owner.removeWorktree({ workspaceId: repo, worktreeId: inUse.worktreeId });
  expect(errors).toEqual([]);
  expect(await pathExists(inUse.path)).toBe(false);
  expect(await branchExists(repo, "pi/in-use")).toBe(false);
  // One whose folder was moved or deleted in Finder goes as well, and what was moved stays.
  await owner.removeWorktree({ workspaceId: repo, worktreeId: movedAway.worktreeId });
  expect(errors).toEqual([]);
  expect(removed).toEqual([inUse.path, movedAway.path]);
  expect(await pathExists(join(root, "moved", "seed.txt"))).toBe(true);
  expect(await git(repo, "worktree", "list", "--porcelain")).not.toContain("moved-away");

  // A worktree of another folder is not taken on the word of the window.
  const other = await make("other");
  await owner.removeWorktree({ workspaceId: join(root, "else"), worktreeId: other.worktreeId });
  expect(errors).toHaveLength(1);
  expect(await pathExists(other.path)).toBe(true);
  await rm(root, { recursive: true, force: true });
});
