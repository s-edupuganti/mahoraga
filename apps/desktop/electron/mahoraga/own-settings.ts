import { readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** The folders whose files decide what the agent may do. */
export interface OwnFolders {
  readonly app: string;
  readonly agent: string;
}

export interface OwnSettingsHit {
  readonly owner: "Mahoraga" | "Pi";
  readonly path: string;
}

const MAX_LINKS = 40;
const MAX_PATH_LENGTH = 4096;
/** Where tools name a file they change. The source counts because a move takes it away. */
const PATH_KEYS = [
  ...["path", "paths", "file_path", "filePath", "filename", "dir", "directory"],
  ...["target", "destination", "dest", "source", "src"],
];

/** The path a write would land on: links followed, also where the file does not exist yet. */
function writeTarget(path: string, links = 0): string {
  try {
    return realpathSync.native(path).replace(/^\/System\/Volumes\/Data(?=\/)/, "");
  } catch {
    const parent = dirname(path);
    if (parent === path) return path;
    const realParent = writeTarget(parent, links);
    try {
      if (links < MAX_LINKS) {
        return writeTarget(resolve(realParent, readlinkSync(path)), links + 1);
      }
    } catch {
      // Not a link, so the file itself is new.
    }
    return join(realParent, basename(path));
  }
}

function isInside(path: string, folder: string): boolean {
  const rest = relative(folder, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

function fromUrl(path: string): string {
  if (!path.startsWith("file://")) return path;
  try {
    return fileURLToPath(path);
  } catch {
    return path;
  }
}

/**
 * The files that a path argument can name. Pi's file tools take it as it is written, and then look for
 * a file with plain spaces. Before version 1.12 they left out an `@` at its start, as other tools may.
 */
export function toolPaths(path: string): readonly string[] {
  return [path, path.replace(/^@/, "")]
    .map(fromUrl)
    .flatMap((written) => [
      written,
      written.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " "),
    ]);
}

export function fullPath(cwd: string, path: string): string {
  return resolve(cwd, path.replace(/^~(?=\/|$)/, homedir()));
}

const SHELL_WORD = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\;|&<>(),`]+)+/g;
const SHELL_BREAK = /[\s'"\\;|&<>(),`]/;

function unquote(word: string): string {
  return word.replace(
    /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g,
    (_, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\([\s\S])/g, "$1") ?? escaped ?? "",
  );
}

/**
 * The words of a shell command that may be paths, with quoted scripts opened up.
 *
 * This is a tripwire, not a wall. It sees paths written out in the command; it does not see one
 * built from a variable, a glob or a substitution, reached by an earlier `cd`, or used inside a
 * script or program the command runs.
 */
function pathWords(command: string, found = new Set<string>()): ReadonlySet<string> {
  for (const [quoted] of command.replace(/\\\n/g, "").matchAll(SHELL_WORD)) {
    const word = unquote(quoted);
    if (SHELL_BREAK.test(word)) pathWords(word, found);
    for (const path of [word, word.replace(/^[^=]*=/, ""), word.replace(/^-+\w+/, "")]) {
      if (path && path.length <= MAX_PATH_LENGTH) {
        found.add(path.replace(/^\$(?:HOME\b|\{HOME\})/, "~"));
      }
    }
  }
  return found;
}

function ownFolderHits(
  cwd: string,
  folders: OwnFolders,
): (path: string) => OwnSettingsHit | undefined {
  const agent = writeTarget(folders.agent);
  const app = writeTarget(folders.app);
  const workingFolder = writeTarget(cwd);
  // The app keeps the worktrees it makes in its own folder; the session's one is a project.
  const worktree = isInside(workingFolder, join(app, "worktrees")) ? workingFolder : undefined;

  return (path) => {
    const full = fullPath(workingFolder, path);
    // No file has such a path, so this is some other text.
    if (full.length > MAX_PATH_LENGTH) return undefined;
    const target = writeTarget(full);
    if (isInside(target, agent)) return { owner: "Pi", path: target };
    if (worktree && isInside(target, worktree)) return undefined;
    return isInside(target, app) ? { owner: "Mahoraga", path: target } : undefined;
  };
}

/** Whether a path, taken as it is written, is inside Mahoraga's or Pi's own folder. */
export function ownFolderHit(
  path: string,
  cwd: string,
  folders: OwnFolders,
): OwnSettingsHit | undefined {
  return ownFolderHits(cwd, folders)(path);
}

/** The file inside Mahoraga's or Pi's own folder that a writing step names, if it names one. */
export function ownSettingsHit(
  input: Readonly<Record<string, unknown>>,
  cwd: string,
  folders: OwnFolders,
): OwnSettingsHit | undefined {
  const hit = ownFolderHits(cwd, folders);

  if (typeof input.command === "string") {
    const fromInside = hit(".");
    if (fromInside) return fromInside;
    for (const word of pathWords(input.command)) {
      const found = hit(word);
      if (found) return found;
    }
  }
  for (const value of PATH_KEYS.flatMap((key) => input[key])) {
    for (const path of typeof value === "string" ? new Set(toolPaths(value)) : []) {
      const found = hit(path);
      if (found) return found;
    }
  }
  return undefined;
}
