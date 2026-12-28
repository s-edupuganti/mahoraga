/** Downloads the one Freefall release Mahoraga is made for, and puts it in Applications. */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, rename, rm, rmdir } from "node:fs/promises";
import { release as osRelease, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { FREEFALL_VERSION } from "../../contracts/setup";
import { freefallPython } from "./host";

const execFileAsync = promisify(execFile);
/** How long the download may bring nothing before it counts as lost. */
const STALL_MS = 30_000;
/** Darwin 23 is macOS 14, the oldest Freefall runs on. */
const OLDEST_DARWIN = 23;

export interface FreefallRelease {
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** Freefall is not signed by Apple's rules, so its checksum is what says the file is theirs. */
export const FREEFALL_RELEASE: FreefallRelease = {
  url: `https://github.com/walidboulanouar/freefall/releases/download/v${FREEFALL_VERSION}/Freefall-macOS.dmg`,
  bytes: 152_021_639,
  sha256: "bc37dc6cbb36a2012c6d833a562198d22c6b5311a3845b37b33a27eaf754af58",
};

export interface FreefallInstaller {
  /** How much of the download is here, from 0 to 100, while an install runs. */
  percent(): number | undefined;
  /** Never replaces a copy that is already there. */
  install(): Promise<void>;
}

export function createFreefallInstaller(options: {
  readonly release: FreefallRelease;
  readonly destination: string;
  readonly fetch: (url: string, init: { readonly signal: AbortSignal }) => Promise<Response>;
  readonly darwin?: number;
  readonly exec?: (file: string, args: readonly string[]) => Promise<unknown>;
}): FreefallInstaller {
  const { release, destination, exec = execFileAsync } = options;
  let percent: number | undefined;
  let running: Promise<void> | undefined;

  const refuseIfThere = () => {
    if (existsSync(destination)) {
      throw new Error("Freefall is already in Applications, so nothing was changed.");
    }
  };

  const download = async (file: string): Promise<void> => {
    const stalled = new AbortController();
    let timer = setTimeout(() => stalled.abort(), STALL_MS);
    const target = await open(file, "wx");
    try {
      const response = await options.fetch(release.url, { signal: stalled.signal });
      if (!response.ok || !response.body) {
        throw new Error(`The download failed: the server answered ${response.status}.`);
      }
      const hash = createHash("sha256");
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        clearTimeout(timer);
        timer = setTimeout(() => stalled.abort(), STALL_MS);
        received += value.byteLength;
        if (received > release.bytes) {
          stalled.abort();
          break;
        }
        hash.update(value);
        await target.writeFile(value);
        percent = Math.floor((received / release.bytes) * 100);
      }
      if (received !== release.bytes || hash.digest("hex") !== release.sha256) {
        throw new Error(
          "The download is not the file Freefall's makers published, so it was thrown away. Nothing was installed.",
        );
      }
    } catch (error) {
      if (stalled.signal.aborted && error instanceof Error && error.name === "AbortError") {
        throw new Error("The download stopped. Check your connection and try again.");
      }
      throw error;
    } finally {
      clearTimeout(timer);
      await target.close();
    }
  };

  const run = async (): Promise<void> => {
    if ((options.darwin ?? Number.parseInt(osRelease(), 10)) < OLDEST_DARWIN) {
      throw new Error("Freefall needs macOS 14 or later.");
    }
    refuseIfThere();
    const work = await mkdtemp(path.join(tmpdir(), "mahoraga-freefall-"));
    const image = path.join(work, "Freefall.dmg");
    const mount = path.join(work, "mount");
    // Beside its final place, so the last step is one rename and never half a copy.
    const staged = path.join(path.dirname(destination), `.Freefall-new-${randomUUID()}.app`);
    try {
      await download(image);
      await mkdir(mount);
      await exec("/usr/bin/hdiutil", [
        ...["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint", mount],
        image,
      ]);
      let copied = false;
      try {
        await exec("/usr/bin/ditto", [path.join(mount, "Freefall.app"), staged]);
        copied = true;
      } finally {
        await exec("/usr/bin/hdiutil", ["detach", "-force", mount]).catch((error: unknown) => {
          // After a failed copy, that failure is the one to report.
          if (copied) throw error;
          console.error("[freefall] unmounting the download failed", error);
        });
      }
      if (!existsSync(freefallPython(staged))) {
        throw new Error("The download has no Freefall in it. Nothing was installed.");
      }
      refuseIfThere();
      await rename(staged, destination);
    } finally {
      await rm(staged, { recursive: true, force: true });
      await rm(image, { force: true });
      // Not recursive: if the image is still mounted, its folder stays.
      await rmdir(mount).catch(() => undefined);
      await rmdir(work).catch(() => undefined);
    }
  };

  return {
    percent: () => percent,
    install: () => {
      if (!running) {
        percent = 0;
        running = run().finally(() => {
          running = undefined;
          percent = undefined;
        });
      }
      return running;
    },
  };
}

/**
 * The installer for this launch. Automated runs never touch Applications: they install a stand-in
 * the test names, or nothing.
 */
export function freefallInstallerFor(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly automated: boolean;
  readonly fetch: (url: string, init: { readonly signal: AbortSignal }) => Promise<Response>;
}): FreefallInstaller {
  const { env, automated, fetch } = options;
  if (!automated) {
    return createFreefallInstaller({
      release: FREEFALL_RELEASE,
      destination: "/Applications/Freefall.app",
      fetch,
    });
  }
  const { MAHORAGA_FREEFALL_APP: destination, MAHORAGA_FREEFALL_RELEASE: release } = env;
  if (!destination || !release) {
    return {
      percent: () => undefined,
      install: () => Promise.reject(new Error("Automated runs do not install Freefall.")),
    };
  }
  return createFreefallInstaller({
    release: JSON.parse(release) as FreefallRelease,
    destination,
    fetch,
  });
}
