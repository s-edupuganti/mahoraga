/** What says why an app did not end after it was told to quit. */
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The app's own log: it names an error that nothing caught, and how far quitting came. */
export async function lastLogs(userDataDir: string | undefined): Promise<string> {
  if (!userDataDir) return "(its log folder is not known)";
  const folder = join(userDataDir, "logs");
  const names = (await readdir(folder).catch(() => [])).sort().slice(-2);
  const ends = names.map(async (name) => {
    const text = await readFile(join(folder, name), "utf8");
    return `${name}:\n${text.split("\nBinary Images:")[0]!.split("\n").slice(-200).join("\n")}`;
  });
  return `Its own logs:\n${(await Promise.all(ends)).join("\n")}`;
}

/** The stacks of an app that does not end: the only thing that says what it waits for. */
export async function whereItStands(pid: number | undefined): Promise<string> {
  if (!pid || process.platform !== "darwin") return "(only on a Mac)";
  try {
    const { stdout } = await execFileAsync("sample", [String(pid), "1", "-mayDie"], {
      timeout: 20_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    // The list of loaded libraries comes after the stacks and is long.
    return stdout.slice(stdout.indexOf("Call graph:")).split("\nBinary Images:")[0] ?? stdout;
  } catch (error) {
    return `(sample failed: ${String(error)})`;
  }
}
