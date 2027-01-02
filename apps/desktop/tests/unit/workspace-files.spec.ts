import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import fsPromises, { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { listWorkspaceFiles } from "../../electron/platform/files/app-store-files";

async function makeFolder(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-workspace-files-"));
  const workspacePath = join(root, name);
  await mkdir(workspacePath, { recursive: true });
  return workspacePath;
}

test("lists files in a folder that is not a git repository", async () => {
  const workspacePath = await makeFolder("plain-folder");
  await mkdir(join(workspacePath, "src"), { recursive: true });
  await writeFile(join(workspacePath, "README.md"), "# plain\n", "utf8");
  await writeFile(join(workspacePath, "src", "app.ts"), "export {}\n", "utf8");

  const files = await listWorkspaceFiles(workspacePath);
  expect(files).toEqual(["README.md", "src/app.ts"]);
});

test("lists files when .git exists but is not a usable git directory", async () => {
  const workspacePath = await makeFolder("broken-git");
  await writeFile(join(workspacePath, ".git"), "not a git dir\n", "utf8");
  await writeFile(join(workspacePath, "notes.md"), "hello\n", "utf8");

  const files = await listWorkspaceFiles(workspacePath);
  expect(files).toEqual(["notes.md"]);
});

test("skips node_modules and .git contents without a gitignore", async () => {
  const workspacePath = await makeFolder("skipped-dirs");
  await mkdir(join(workspacePath, "node_modules", "left-pad"), { recursive: true });
  await mkdir(join(workspacePath, ".git", "objects"), { recursive: true });
  await writeFile(
    join(workspacePath, "node_modules", "left-pad", "index.js"),
    "module.exports=1\n",
  );
  await writeFile(join(workspacePath, ".git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(workspacePath, "keep.txt"), "keep\n", "utf8");

  const files = await listWorkspaceFiles(workspacePath);
  expect(files).toEqual(["keep.txt"]);
});

test("omits files ignored by the workspace .gitignore", async () => {
  const workspacePath = await makeFolder("gitignore");
  await writeFile(join(workspacePath, ".gitignore"), "secret.txt\nbuild/\n", "utf8");
  await mkdir(join(workspacePath, "build"), { recursive: true });
  await writeFile(join(workspacePath, "secret.txt"), "nope\n", "utf8");
  await writeFile(join(workspacePath, "build", "out.js"), "console.log(1)\n", "utf8");
  await writeFile(join(workspacePath, "keep.ts"), "export {}\n", "utf8");

  const files = await listWorkspaceFiles(workspacePath);
  expect(files).toEqual([".gitignore", "keep.ts"]);
});

test("descends into directories un-ignored after a catch-all gitignore", async () => {
  const workspacePath = await makeFolder("star-gitignore");
  await writeFile(join(workspacePath, ".gitignore"), "*\n!src/\n!src/**\n!README.md\n", "utf8");
  await mkdir(join(workspacePath, "src"), { recursive: true });
  await writeFile(join(workspacePath, "README.md"), "# keep\n", "utf8");
  await writeFile(join(workspacePath, "secret.txt"), "nope\n", "utf8");
  await writeFile(join(workspacePath, "src", "app.ts"), "export {}\n", "utf8");

  const files = await listWorkspaceFiles(workspacePath);
  expect(files).toEqual(["README.md", "src/app.ts"]);
});

function gitIn(cwd: string) {
  return (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=pi", "-c", "user.email=pi@example.com", ...args], {
      cwd,
      stdio: "ignore",
    });
}

async function makeGitRepo(name: string): Promise<{ path: string; git: ReturnType<typeof gitIn> }> {
  const workspacePath = await makeFolder(name);
  const git = gitIn(workspacePath);
  git("init", "-q");
  return { path: workspacePath, git };
}

test("leaves out git worktrees checked out inside the repository", async () => {
  const { path: workspacePath, git } = await makeGitRepo("repo-with-worktrees");
  await writeFile(join(workspacePath, "app.ts"), "export {}\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "feature", ".worktrees/feature");

  expect(await listWorkspaceFiles(workspacePath)).toEqual(["app.ts"]);
  // Opened on its own, the worktree lists its own checkout.
  expect(await listWorkspaceFiles(join(workspacePath, ".worktrees", "feature"))).toEqual([
    "app.ts",
  ]);
});

test("honors every git ignore source, not only the root .gitignore", async () => {
  const { path: workspacePath, git } = await makeGitRepo("repo-ignore-sources");
  await mkdir(join(workspacePath, "local-scratch"), { recursive: true });
  await mkdir(join(workspacePath, "pkg", "dist"), { recursive: true });
  await writeFile(join(workspacePath, ".git", "info", "exclude"), "local-scratch/\n", "utf8");
  await writeFile(join(workspacePath, "local-scratch", "notes.md"), "x\n", "utf8");
  await writeFile(join(workspacePath, "pkg", ".gitignore"), "dist/\n", "utf8");
  await writeFile(join(workspacePath, "pkg", "dist", "out.js"), "x\n", "utf8");
  await writeFile(join(workspacePath, "pkg", "index.ts"), "export {}\n", "utf8");
  await writeFile(join(workspacePath, "untracked.ts"), "export {}\n", "utf8");

  expect(await listWorkspaceFiles(workspacePath)).toEqual([
    "pkg/.gitignore",
    "pkg/index.ts",
    "untracked.ts",
  ]);
});

test("omits tracked files deleted from disk and submodule gitlinks", async () => {
  const { path: workspacePath, git } = await makeGitRepo("repo-deleted-and-submodule");
  const library = await makeGitRepo("library");
  await writeFile(join(library.path, "lib.ts"), "export {}\n", "utf8");
  library.git("add", ".");
  library.git("commit", "-q", "-m", "lib");
  await writeFile(join(workspacePath, "keep.ts"), "export {}\n", "utf8");
  await writeFile(join(workspacePath, "gone.ts"), "export {}\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("-c", "protocol.file.allow=always", "submodule", "add", "-q", library.path, "vendor/lib");
  await rm(join(workspacePath, "gone.ts"));

  expect(await listWorkspaceFiles(workspacePath)).toEqual([".gitmodules", "keep.ts"]);
});

test("lists a folder its enclosing repository ignores from disk", async () => {
  const { path: repoPath } = await makeGitRepo("repo-ignoring-folder");
  await writeFile(join(repoPath, ".gitignore"), "*\n", "utf8");
  const workspacePath = join(repoPath, "projects", "app");
  await mkdir(workspacePath, { recursive: true });
  await writeFile(join(workspacePath, "main.ts"), "export {}\n", "utf8");

  expect(await listWorkspaceFiles(workspacePath)).toEqual(["main.ts"]);
});

async function withDeniedDirRead<T>(
  deniedPath: string,
  run: (getDeniedReads: () => number) => Promise<T>,
): Promise<T> {
  const originalOpendir = fsPromises.opendir;
  const originalReaddir = fsPromises.readdir;
  let deniedReads = 0;
  const deny = () => {
    deniedReads += 1;
    return Promise.reject(Object.assign(new Error("Cannot list folder"), { code: "EACCES" }));
  };
  fsPromises.opendir = ((...args: Parameters<typeof originalOpendir>) =>
    args[0] === deniedPath ? deny() : originalOpendir(...args)) as typeof originalOpendir;
  fsPromises.readdir = ((...args: Parameters<typeof originalReaddir>) =>
    args[0] === deniedPath ? deny() : originalReaddir(...args)) as typeof originalReaddir;
  syncBuiltinESMExports();
  try {
    return await run(() => deniedReads);
  } finally {
    fsPromises.opendir = originalOpendir;
    fsPromises.readdir = originalReaddir;
    syncBuiltinESMExports();
  }
}

test("rejects when the project folder is missing or moved", async () => {
  await expect(
    listWorkspaceFiles(join(tmpdir(), "pi-gui-missing-workspace-files")),
  ).rejects.toMatchObject({ code: "ENOENT" });

  const { path: repoPath, git } = await makeGitRepo("moved-git-repo");
  await writeFile(join(repoPath, "tracked.ts"), "export {}\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const movedPath = `${repoPath}-moved`;
  await rename(repoPath, movedPath);
  try {
    await expect(listWorkspaceFiles(repoPath)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rename(movedPath, repoPath);
  }
});

test("rejects when the project folder cannot be read", async () => {
  const workspacePath = await makeFolder("unreadable-root");
  await writeFile(join(workspacePath, "note.txt"), "hello\n", "utf8");

  await withDeniedDirRead(workspacePath, async (getDeniedReads) => {
    await expect(listWorkspaceFiles(workspacePath)).rejects.toMatchObject({ code: "EACCES" });
    expect(getDeniedReads()).toBeGreaterThan(0);
  });
});

test("rejects when a project folder inside a Git checkout cannot be read, while a readable empty one returns []", async () => {
  const { path: repoPath, git } = await makeGitRepo("unreadable-git-child");
  await writeFile(join(repoPath, "root.txt"), "tracked\n", "utf8");
  git("add", ".");
  git("commit", "-q", "-m", "init");

  const emptyReadable = join(repoPath, "empty-readable");
  const unreadableChild = join(repoPath, "unreadable-child");
  await mkdir(emptyReadable, { recursive: true });
  await mkdir(unreadableChild, { recursive: true });

  expect(await listWorkspaceFiles(emptyReadable)).toEqual([]);

  await withDeniedDirRead(unreadableChild, async (getDeniedReads) => {
    await expect(listWorkspaceFiles(unreadableChild)).rejects.toMatchObject({ code: "EACCES" });
    expect(getDeniedReads()).toBeGreaterThan(0);
  });
});

test("keeps readable siblings when a single subfolder cannot be read", async () => {
  const workspacePath = await makeFolder("unreadable-subfolder");
  await mkdir(join(workspacePath, "good"), { recursive: true });
  await mkdir(join(workspacePath, "blocked"), { recursive: true });
  await writeFile(join(workspacePath, "readable.txt"), "ok\n", "utf8");
  await writeFile(join(workspacePath, "good", "inside.txt"), "ok\n", "utf8");
  await writeFile(join(workspacePath, "blocked", "secret.txt"), "nope\n", "utf8");

  await withDeniedDirRead(join(workspacePath, "blocked"), async (getDeniedReads) => {
    expect(await listWorkspaceFiles(workspacePath)).toEqual(["good/inside.txt", "readable.txt"]);
    expect(getDeniedReads()).toBeGreaterThan(0);
  });
});

test("reads the folder anew each time", async () => {
  const workspacePath = await makeFolder("anew");
  await writeFile(join(workspacePath, "one.txt"), "1\n", "utf8");
  expect(await listWorkspaceFiles(workspacePath)).toEqual(["one.txt"]);
  await writeFile(join(workspacePath, "two.txt"), "2\n", "utf8");
  expect(await listWorkspaceFiles(workspacePath)).toEqual(["one.txt", "two.txt"]);
});

test("a list that is full still has the files at the top of the folder", async () => {
  const workspacePath = await makeFolder("very-many");
  await mkdir(join(workspacePath, "archive", "2020"), { recursive: true });
  for (const name of ["a.txt", "b.txt", "c.txt"])
    await writeFile(join(workspacePath, "archive", "2020", name), "", "utf8");
  await writeFile(join(workspacePath, "archive", "index.txt"), "", "utf8");
  await writeFile(join(workspacePath, "zebra.txt"), "", "utf8");

  expect(await listWorkspaceFiles(workspacePath, { maxFiles: 3 })).toEqual([
    "archive/2020/a.txt",
    "archive/index.txt",
    "zebra.txt",
  ]);
});

test("lists all of a folder with more than twenty thousand files", async () => {
  const workspacePath = await makeFolder("large");
  try {
    for (let folder = 0; folder < 21; folder += 1) {
      await mkdir(join(workspacePath, `area-${folder}`));
      for (let index = 0; index < 1_000; index += 1)
        writeFileSync(join(workspacePath, `area-${folder}`, `${index}.txt`), "");
    }
    await mkdir(join(workspacePath, "zoo"));
    await writeFile(join(workspacePath, "zoo", "new.txt"), "", "utf8");
    const files = await listWorkspaceFiles(workspacePath);
    expect(files).toHaveLength(21_001);
    expect(files.at(-1)).toBe("zoo/new.txt");
  } finally {
    await rm(workspacePath, { recursive: true });
  }
});

for (const kind of ["without Git", "as a Git repository"]) {
  test(`does not read what other apps keep in ~/Library, with a home folder ${kind}`, async () => {
    test.skip(process.platform !== "darwin", "Only a Mac has this folder");
    const home = await makeFolder("home");
    for (const folder of ["Library", join("Books", "Library")]) {
      await mkdir(join(home, folder), { recursive: true });
      await writeFile(join(home, folder, "inside.txt"), "", "utf8");
    }
    if (kind !== "without Git") execFileSync("git", ["init", "-q", home]);
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      expect(await listWorkspaceFiles(home)).toEqual(["Books/Library/inside.txt"]);
    } finally {
      process.env.HOME = before;
    }
  });
}
