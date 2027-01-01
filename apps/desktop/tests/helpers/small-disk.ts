import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";

/** Never -quiet, which hides why something failed. */
const hdiutil = (...args: readonly string[]) =>
  execFileSync("/usr/bin/hdiutil", args, { encoding: "utf8" });

/** On a slow computer macOS can still be busy with another disk, or with this one. */
function patiently(action: () => unknown) {
  for (let left = 20; ; left -= 1) {
    try {
      action();
      return;
    } catch (error) {
      if (left === 0) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    }
  }
}

/** The device of an image, for as long as macOS has it. */
function deviceOf(image: string): string | undefined {
  const own = hdiutil("info")
    .split(/^=+$/m)
    .find((each) => each.includes(image));
  return own && /^\/dev\/disk\d+/m.exec(own)?.[0];
}

/**
 * macOS can take the disk out of its folder and then be too busy to let go of its device. From then
 * on it is not known by its folder any more.
 */
function giveBack(image: string) {
  patiently(() => {
    const device = deviceOf(image);
    if (device) hdiutil("detach", "-force", device);
  });
}

/** A disk of its own that can really be full. It is not shown in Finder. */
export async function smallDisk(size = "80m") {
  const folder = await mkdtemp(join(tmpdir(), "full-disk-"));
  const image = join(folder, "small.dmg");
  const at = join(folder, "disk");
  patiently(() =>
    hdiutil("create", "-ov", "-size", size, "-fs", "HFS+", "-volname", "small", image),
  );
  patiently(() => hdiutil("attach", "-nobrowse", "-mountpoint", at, image));
  /**
   * What fills the disk. It is opened once, so that this never writes to the disk of the computer,
   * which has the same folder when the small one is gone.
   */
  let filler: number | undefined = openSync(join(at, "filler"), "a");
  let filling: NodeJS.Timeout | undefined;
  const fillUp = () => {
    if (filler === undefined) throw new Error("The small disk is given back.");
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
  const taken = join(at, "taken");
  /** The app drops the file of what waits without a new one, and the room of it would be free. */
  const keepRoomOfWaiting = () => {
    const sessions = join(at, "app", "agent", "sessions");
    if (!existsSync(sessions)) return;
    const files = readdirSync(sessions, { recursive: true }).map(String);
    mkdirSync(taken, { recursive: true });
    for (const [index, file] of files.filter((name) => name.endsWith(".queue")).entries())
      linkSync(join(sessions, file), join(taken, String(index)));
  };
  const free = () => {
    clearInterval(filling);
    if (filler === undefined) return;
    ftruncateSync(filler);
    rmSync(taken, { recursive: true, force: true });
  };
  return {
    at,
    /** It stays full: the app writes a new file before it drops the old one, which makes room. */
    fill: () => {
      clearInterval(filling);
      keepRoomOfWaiting();
      fillUp();
      filling = setInterval(fillUp, 10);
    },
    free,
    close: () => {
      free();
      if (filler !== undefined) closeSync(filler);
      filler = undefined;
      try {
        giveBack(image);
        rmSync(image, { force: true });
      } catch (error) {
        // Told beside what the test found, and not instead of it.
        expect.soft(error, "The small disk is not given back").toBeUndefined();
      }
    },
  };
}
