import { execFileSync } from "node:child_process";
import { appendFileSync, rmSync, statfsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hdiutil = (...args: readonly string[]) => execFileSync("/usr/bin/hdiutil", args);

/** On a slow computer macOS can still be busy with a disk for a while after the app has ended. */
function detach(at: string) {
  for (let left = 20; ; left -= 1) {
    try {
      hdiutil("detach", "-quiet", "-force", at);
      return;
    } catch (error) {
      if (left === 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

/** A disk of its own that can really be full. It is not shown in Finder. */
export async function smallDisk(size = "80m") {
  const folder = await mkdtemp(join(tmpdir(), "full-disk-"));
  const image = join(folder, "small.dmg");
  const at = join(folder, "disk");
  hdiutil("create", "-quiet", "-size", size, "-fs", "HFS+", "-volname", "small", image);
  hdiutil("attach", "-quiet", "-nobrowse", "-mountpoint", at, image);
  const filler = join(at, "filler");
  let filling: NodeJS.Timeout | undefined;
  const fill = () => {
    const { bavail, bsize } = statfsSync(at);
    for (let size = bavail * bsize; size > 0; size -= bsize) {
      try {
        appendFileSync(filler, Buffer.alloc(size));
        return;
      } catch {
        // Not all of it can be used.
      }
    }
  };
  const free = () => {
    clearInterval(filling);
    rmSync(filler, { force: true });
  };
  return {
    at,
    /** It stays full: the app writes a new file before it drops the old one, which makes room. */
    fill: () => {
      fill();
      filling = setInterval(fill, 10);
    },
    free,
    close: () => {
      free();
      detach(at);
      rmSync(image, { force: true });
    },
  };
}
