import { execFile } from "node:child_process";
import { open, opendir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import ignore from "ignore";
import type { WorkspaceFilePreview } from "../../../contracts/ipc";
import { hasNoGit } from "../worktrees/worktree-manager";
import { isolatedGitEnvironment } from "./git-environment";
import { resolveExistingWorkspacePath } from "./workspace-paths";

const MAX_PREVIEW_BYTES = 200 * 1024;
const DEFAULT_MAX_FILES = 100_000;
const ALWAYS_IGNORED_NAMES = new Set([".git", "node_modules", ".DS_Store"]);
const GIT_LIST_MAX_BUFFER = 64 * 1024 * 1024;
const GIT_LIST_TIMEOUT_MS = 15_000;
const execFileAsync = promisify(execFile);

export interface ListWorkspaceFilesOptions {
  readonly maxFiles?: number;
}

type IsIgnored = (relativePath: string, isDirectory: boolean) => boolean;

/** Reads the folder anew each time. When to read is up to the one who looks. */
export async function listWorkspaceFiles(
  workspacePath: string,
  options: ListWorkspaceFilesOptions = {},
): Promise<string[]> {
  await ensureDirectoryReadable(workspacePath);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const tracked = (await hasNoGit(workspacePath))
    ? undefined
    : await listGitCheckoutFiles(workspacePath, maxFiles);
  return tracked ?? walkWorkspaceFiles(workspacePath, maxFiles);
}

async function ensureDirectoryReadable(workspacePath: string): Promise<void> {
  let dir;
  try {
    dir = await opendir(workspacePath);
  } catch (error) {
    if (!isNotFound(error)) {
      console.error("[main] listWorkspaceFiles failed", workspacePath, error);
    }
    throw error;
  }
  await dir.close();
}

export async function readWorkspaceFile(
  workspacePath: string,
  filePath: string,
): Promise<WorkspaceFilePreview> {
  const resolved = await resolveExistingWorkspacePath(workspacePath, filePath);
  const handle = await open(resolved, "r");
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      return {
        path: filePath,
        content: "",
        truncated: false,
        binary: true,
        sizeBytes: stats.size,
      };
    }

    const readLength = Math.min(stats.size, MAX_PREVIEW_BYTES + 1);
    const buffer = Buffer.alloc(readLength);
    const { bytesRead } = await handle.read(buffer, 0, readLength, 0);
    const previewBytes = buffer.subarray(0, Math.min(bytesRead, MAX_PREVIEW_BYTES));
    const binary = previewBytes.includes(0);

    return {
      path: filePath,
      content: binary ? "" : new TextDecoder("utf-8", { fatal: false }).decode(previewBytes),
      truncated: bytesRead > MAX_PREVIEW_BYTES || stats.size > MAX_PREVIEW_BYTES,
      binary,
      sizeBytes: stats.size,
    };
  } finally {
    await handle.close();
  }
}

/**
 * Git's own view of the checkout: tracked files still on disk plus untracked files no ignore
 * source excludes (nested .gitignore, .git/info/exclude, core.excludesFile). Git does not
 * descend into nested repositories or linked worktrees, and submodules stay a single gitlink,
 * which is left out. Returns undefined when the folder is not usable as a Git checkout.
 */
async function listGitCheckoutFiles(
  workspacePath: string,
  maxFiles: number,
): Promise<string[] | undefined> {
  // Somebody can keep the whole home folder in Git. An excluded folder is not even opened; a path
  // that is only filtered out would be.
  const leaveOut = isPrivateToApps(workspacePath, "Library") ? ["--exclude=/Library"] : [];
  let outputs: string[];
  try {
    const [ignoredFolder, ...listings] = await Promise.all([
      // A folder its enclosing repository ignores (e.g. inside a dotfiles repo) is not part of
      // that checkout; list it from disk instead.
      gitText(workspacePath, ["check-ignore", "-q", "."]).then(
        () => true,
        () => false,
      ),
      ...[
        ["ls-files", "-z", "--stage"],
        ["ls-files", "-z", "--deleted"],
        ["ls-files", "-z", "--others", "--exclude-standard", ...leaveOut],
      ].map((args) => gitText(workspacePath, args)),
    ]);
    if (ignoredFolder) return undefined;
    outputs = listings;
  } catch {
    return undefined;
  }
  const [staged = "", deleted = "", others = ""] = outputs;
  const missing = new Set(nulRecords(deleted));
  const files = new Set<string>();
  for (const entry of nulRecords(staged)) {
    // "<mode> <object> <stage>\t<path>"; mode 160000 is a submodule gitlink, not a file.
    const tab = entry.indexOf("\t");
    const filePath = entry.slice(tab + 1);
    if (tab < 0 || entry.startsWith("160000 ") || missing.has(filePath)) continue;
    files.add(filePath);
  }
  // A trailing slash marks a nested repository or worktree, which belongs to another checkout.
  for (const filePath of nulRecords(others)) {
    if (!filePath.endsWith("/")) files.add(filePath);
  }
  return [...files]
    .filter((filePath) => !filePath.split("/").some((name) => ALWAYS_IGNORED_NAMES.has(name)))
    .sort((left, right) => left.localeCompare(right))
    .slice(0, maxFiles);
}

async function gitText(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: isolatedGitEnvironment(),
    maxBuffer: GIT_LIST_MAX_BUFFER,
    timeout: GIT_LIST_TIMEOUT_MS,
    windowsHide: true,
  });
  return stdout;
}

function nulRecords(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

async function walkWorkspaceFiles(workspacePath: string, maxFiles: number): Promise<string[]> {
  let isIgnored: IsIgnored = () => false;
  try {
    const rules = ignore().add(await readFile(path.join(workspacePath, ".gitignore"), "utf8"));
    isIgnored = (relativePath, isDirectory) =>
      rules.ignores(isDirectory ? `${relativePath}/` : relativePath);
  } catch (error) {
    if (!isNotFound(error)) {
      console.error("[main] Failed to read workspace .gitignore", workspacePath, error);
    }
  }

  const files: string[] = [];
  await walkDirectory(workspacePath, "", isIgnored, files, maxFiles);
  files.sort((left, right) => left.localeCompare(right));
  return files;
}

/** The files of a folder come before those in its folders, so a full list still has them all. */
async function walkDirectory(
  absoluteDir: string,
  relativeDir: string,
  isIgnored: IsIgnored,
  files: string[],
  maxFiles: number,
): Promise<void> {
  if (files.length >= maxFiles) {
    return;
  }

  let entries;
  try {
    entries = await readdir(absoluteDir, { withFileTypes: true });
  } catch (error) {
    if (relativeDir === "") {
      if (!isNotFound(error)) {
        console.error("[main] listWorkspaceFiles failed", absoluteDir, error);
      }
      throw error;
    }
    return;
  }

  entries.sort((left, right) => left.name.localeCompare(right.name));
  const folders: string[] = [];
  for (const entry of entries) {
    const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (
      ALWAYS_IGNORED_NAMES.has(entry.name) ||
      isIgnored(relativePath, entry.isDirectory()) ||
      isPrivateToApps(absoluteDir, entry.name)
    ) {
      continue;
    }
    if (entry.isDirectory()) folders.push(entry.name);
    else if (files.length < maxFiles) files.push(relativePath);
  }
  for (const name of folders) {
    await walkDirectory(
      path.join(absoluteDir, name),
      relativeDir ? `${relativeDir}/${name}` : name,
      isIgnored,
      files,
      maxFiles,
    );
  }
}

/** ~/Library is hidden on a Mac, and macOS asks the person when an app reads what others keep there. */
function isPrivateToApps(absoluteDir: string, name: string): boolean {
  return name === "Library" && process.platform === "darwin" && absoluteDir === homedir();
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
