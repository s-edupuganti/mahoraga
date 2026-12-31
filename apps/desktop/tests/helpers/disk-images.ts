import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { notOurs } from "../../../../scripts/temporary-folder.mjs";

/** The path without links. For a file that is gone, that of the nearest folder still there counts. */
async function withoutLinks(path: string): Promise<string> {
  const parent = dirname(path);
  return realpath(path).catch(async () =>
    parent === path ? path : join(await withoutLinks(parent), basename(path)),
  );
}

/**
 * Detaches what a test left mounted in the folder that it made with `temporaryFolder`. Only when
 * both the image and every place it is mounted at lie in that folder. Anything else is left alone.
 */
export async function detachImages(
  folder: string,
  run: (file: string, args: string[]) => Promise<{ stdout: string }> = promisify(execFile),
): Promise<void> {
  if (notOurs(folder)) return;
  const inside = `${await realpath(folder)}/`;
  const { stdout } = await run("/usr/bin/hdiutil", ["info"]);
  for (const image of stdout.split(/^=+$/m)) {
    const file = /^image-path\s*: (\/.*)$/m.exec(image)?.[1];
    const mounts = [...image.matchAll(/^\/dev\/disk\d.*\t(\/.*)$/gm)].map(([, at]) => at!);
    if (!file || !mounts.length) continue;
    const paths = await Promise.all([file, ...mounts].map(withoutLinks));
    // Another folder can have taken its place while the list was read.
    if (notOurs(folder) || !paths.every((path) => path.startsWith(inside))) continue;
    // By its place in the test's folder. The number of a disk can go to another one by now.
    await run("/usr/bin/hdiutil", ["detach", "-quiet", "-force", paths[1]!]);
  }
}
