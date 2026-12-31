import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  inspectFolder,
  makeFolder,
  notOurs,
  releaseFolder,
  removeFolder,
  removeQuietFolders,
} from "../../../../scripts/temporary-folder.mjs";
import { detachImages } from "../helpers/disk-images";
import { useTemporaryFolder } from "../helpers/temporary-folder";

const exec = promisify(execFile);
const root = resolve(__dirname, "../../../..");

// The temporary folder of these tests is one of their own, so that whatever the helper removes, it
// is something they made. They remove that one themselves.
let own: string;
let putBack: (() => void) | undefined;
let running: ChildProcess[] = [];
test.beforeEach(async () => {
  own = await mkdtemp(join(tmpdir(), "clean-up-"));
  putBack = useTemporaryFolder(own);
});
test.afterEach(async () => {
  mock.restoreAll();
  syncBuiltinESMExports();
  putBack?.();
  putBack = undefined;
  // Only those that did not end by themselves, each with the processes it started.
  for (const { pid, exitCode, signalCode } of running) {
    if (pid && exitCode === null && signalCode === null) process.kill(-pid, "SIGKILL");
  }
  running = [];
  await rm(own, { recursive: true, force: true });
});

test("the tests' own temporary folder is the only one, and what was there comes back", async () => {
  const names = ["TMPDIR", "TEMP", "TMP"];
  const now = () => names.map((name) => process.env[name]);
  expect(now()).toEqual([own, own, own]);
  const script = `process.stdout.write(JSON.stringify([require("os").tmpdir(), ...${JSON.stringify(names)}.map((name) => process.env[name])]))`;
  const { stdout } = await exec(process.execPath, ["-e", script]);
  expect(JSON.parse(stdout)).toEqual([own, own, own, own]);

  delete process.env.TEMP;
  process.env.TMP = "theirs";
  const back = useTemporaryFolder(join(own, "other"));
  expect(now()).toEqual(names.map(() => join(own, "other")));
  back();
  expect(now()).toEqual([own, undefined, "theirs"]);
});

/** Another program that writes to the folder. */
const writeFromOutside = (path: string) =>
  exec(process.execPath, ["-e", `require("fs").appendFileSync(${JSON.stringify(path)}, "more")`]);

test("a folder nobody uses any more is removed with all in it, but not what its links lead to", () => {
  const folder = makeFolder("done-");
  mkdirSync(join(folder.path, "deep/er"), { recursive: true });
  writeFileSync(join(folder.path, "deep/er/file"), "x");
  const elsewhere = join(own, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "theirs"), "x");
  symlinkSync(elsewhere, join(folder.path, "link"));
  const start = performance.now();
  removeQuietFolders([folder]);
  expect(existsSync(folder.path)).toBe(false);
  // It looks twice, with time in between for anyone who still writes.
  expect(performance.now() - start).toBeGreaterThan(95);
  expect(readdirSync(elsewhere)).toEqual(["theirs"]);
});

test.describe("a folder stays", () => {
  /** What a test does to its folder, and why the folder then stays. `kept` is what must be left. */
  const cases: Record<string, (path: string) => { why: string; prefix?: string; kept?: string }> = {
    "when a link has taken its place": (path) => {
      renameSync(path, join(own, "moved"));
      symlinkSync(join(own, "moved"), path);
      return { why: "it is not a folder", kept: join(own, "moved/file") };
    },
    "when another folder has taken its place": (path) => {
      renameSync(path, join(own, "moved"));
      mkdirSync(path);
      writeFileSync(join(path, "theirs"), "x");
      return { why: "it is another folder", kept: join(path, "theirs") };
    },
    "when another folder was made in its place after it was removed": (path) => {
      rmSync(path, { recursive: true });
      mkdirSync(path);
      writeFileSync(join(path, "theirs"), "x");
      return { why: "it is another folder", kept: join(path, "theirs") };
    },
    "when that other folder even has the same number": (path) => {
      const { lstatSync } = fs;
      const { dev, ino } = lstatSync(path, { bigint: true });
      rmSync(path, { recursive: true });
      mkdirSync(path);
      writeFileSync(join(path, "theirs"), "x");
      mock.method(fs, "lstatSync", ((at: string, options: { bigint: true }) => {
        const stats = lstatSync(at, options);
        return at === path ? Object.assign(stats, { dev, ino }) : stats;
      }) as typeof lstatSync);
      syncBuiltinESMExports();
      return { why: "it is another folder", kept: join(path, "theirs") };
    },
    "when it is on another disk": (path) => {
      const { lstatSync } = fs;
      mock.method(fs, "lstatSync", ((at: string, options: { bigint: true }) => {
        const stats = lstatSync(at, options);
        if (at === path) stats.dev += 1n;
        return stats;
      }) as typeof lstatSync);
      syncBuiltinESMExports();
      return { why: "it is another folder" };
    },
    "when another disk is mounted in it": (path) => {
      const { lstatSync } = fs;
      mock.method(fs, "lstatSync", ((at: string, options: { bigint: true }) => {
        const stats = lstatSync(at, options);
        if (at === join(path, "file")) stats.dev += 1n;
        return stats;
      }) as typeof lstatSync);
      syncBuiltinESMExports();
      return { why: "another disk is mounted in it" };
    },
    "when it lies outside the temporary folder": () => {
      mkdirSync(join(own, "now-this-one"));
      useTemporaryFolder(join(own, "now-this-one"));
      return { why: "it is not in the temporary folder" };
    },
    "when it does not have the expected name": () => ({
      why: "it has another name",
      prefix: "other-",
    }),
    "when the name only begins like the expected one": () => ({
      why: "it has another name",
      prefix: "mi-",
    }),
    "when it is gone": (path) => {
      renameSync(path, join(own, "moved"));
      return { why: "ENOENT", kept: join(own, "moved/file") };
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    test(name, () => {
      const folder = makeFolder("mi-ne-");
      writeFileSync(join(folder.path, "file"), "x");
      const before = inspectFolder(folder);
      expect(before).toHaveProperty("state");
      const { why, prefix = folder.prefix, kept = join(folder.path, "file") } = change(folder.path);
      expect(removeFolder({ ...folder, prefix }, before)).toContain(why);
      // Also when it was like that from the start.
      removeQuietFolders([{ ...folder, prefix }]);
      expect(readFileSync(kept, "utf8")).toBe("x");
    });
  }

  test("when another process made it", async () => {
    const script = `process.stdout.write(require("fs").mkdtempSync(${JSON.stringify(join(own, "mine-"))}))`;
    const { stdout: path } = await exec(process.execPath, ["-e", script]);
    const folder = { path, prefix: "mine-" };
    expect(removeFolder(folder, { state: "" })).toBe("it was not made here");
    removeQuietFolders([folder]);
    expect(existsSync(path)).toBe(true);
  });

  test("while something still writes to it: a new file, or more in an old one", async () => {
    for (const name of ["new", "file"]) {
      const folder = makeFolder("mine-");
      writeFileSync(join(folder.path, "file"), "x");
      const before = inspectFolder(folder);
      await writeFromOutside(join(folder.path, name));
      expect(removeFolder(folder, before)).toBe("something still writes to it");
      expect(readFileSync(join(folder.path, name), "utf8")).toContain("more");
      // The same once it is quiet.
      expect(removeFolder(folder, inspectFolder(folder))).toBeUndefined();
    }
  });

  test("when a file came and went between the two looks", () => {
    for (const inner of ["", "deep"]) {
      const folder = makeFolder("mine-");
      const at = join(folder.path, inner);
      mkdirSync(at, { recursive: true });
      // Long ago, so that the change shows however coarse the clock of the disk is.
      utimesSync(at, 1, 1);
      const before = inspectFolder(folder);
      writeFileSync(join(at, "lock"), "x");
      rmSync(join(at, "lock"));
      expect(removeFolder(folder, before), inner).toBe("something still writes to it");
      expect(existsSync(at)).toBe(true);
    }
  });

  test("while a program keeps on writing at the end of the run", () => {
    const folder = makeFolder("mine-");
    const file = join(folder.path, "log");
    // It writes in the time between the two looks.
    mock.method(Atomics, "wait", () => {
      writeFileSync(file, "more");
      return "timed-out";
    });
    removeQuietFolders([folder]);
    expect(readFileSync(file, "utf8")).toBe("more");
  });

  test("when another one takes its place while it is looked through", () => {
    const folder = makeFolder("mine-");
    const before = inspectFolder(folder);
    const { readdirSync: list } = fs;
    mock.method(fs, "readdirSync", ((at: string) => {
      const entries = list(at);
      renameSync(at, join(own, "moved"));
      mkdirSync(at);
      writeFileSync(join(at, "theirs"), "x");
      return entries;
    }) as typeof list);
    syncBuiltinESMExports();
    expect(removeFolder(folder, before)).toBe("it is another folder");
    expect(readFileSync(join(folder.path, "theirs"), "utf8")).toBe("x");
  });

  /** Runs `change` right before the helper first does something to the folder, after its last look
   * at it there. */
  const rightBefore = (path: string, change: () => void) => {
    const { renameSync: move, rmSync: remove } = fs;
    let changed = false;
    const first = (at: unknown) => {
      if (at !== path || changed) return;
      changed = true;
      change();
    };
    mock.method(fs, "renameSync", ((from, to) => {
      first(from);
      move(from, to);
    }) as typeof move);
    mock.method(fs, "rmSync", ((at, options) => {
      first(at);
      remove(at, options);
    }) as typeof remove);
    syncBuiltinESMExports();
  };
  const takesItsPlace = (path: string) => {
    renameSync(path, join(own, "moved"));
    mkdirSync(path);
    writeFileSync(join(path, "theirs"), "x");
  };

  test("when another one takes its place right before the removal, and that one stays too", () => {
    const folder = makeFolder("mine-");
    writeFileSync(join(folder.path, "file"), "x");
    let theirs: number | undefined;
    rightBefore(folder.path, () => {
      takesItsPlace(folder.path);
      theirs = fs.lstatSync(folder.path).ino;
    });
    expect(removeFolder(folder, inspectFolder(folder))).toBe("it is another folder");
    expect(fs.lstatSync(folder.path).ino).toBe(theirs);
    expect(readFileSync(join(folder.path, "theirs"), "utf8")).toBe("x");
    expect(readFileSync(join(own, "moved/file"), "utf8")).toBe("x");
    expect(readdirSync(own).sort()).toEqual([basename(folder.path), "moved"].sort());
  });

  test("where the helper says, when what took its place cannot go back", () => {
    const { mkdirSync: make } = fs;
    const elsewhere = join(own, "elsewhere");
    make(elsewhere);
    const ways: Record<string, (path: string) => void> = {
      folder: (path) => {
        takesItsPlace(path);
        // By the time it could go back, a third one is there.
        mock.method(fs, "mkdirSync", ((at: string) => {
          make(at);
          writeFileSync(join(at, "third"), "x");
          make(at);
        }) as typeof make);
        syncBuiltinESMExports();
      },
      // For these two there is no way back that surely replaces nothing.
      file: (path) => {
        renameSync(path, join(own, "moved-2"));
        writeFileSync(path, "x");
      },
      link: (path) => {
        renameSync(path, join(own, "moved-3"));
        symlinkSync(elsewhere, path);
      },
    };
    for (const [what, takePlace] of Object.entries(ways)) {
      const folder = makeFolder("mine-");
      const said: string[] = [];
      mock.method(fs, "writeSync", (_to: number, text: string) => {
        said.push(text);
        throw new Error("EAGAIN");
      });
      rightBefore(folder.path, () => takePlace(folder.path));
      const reason = removeFolder(folder, inspectFolder(folder))!;
      const at = / It is now in (.*)$/.exec(reason)![1]!;
      expect(said).toEqual([expect.stringContaining(at)]);
      if (what === "folder") {
        expect(readFileSync(join(at, "theirs"), "utf8")).toBe("x");
        expect(readdirSync(folder.path)).toEqual(["third"]);
      } else {
        const stats = fs.lstatSync(at);
        expect(what === "file" ? stats.isFile() : stats.isSymbolicLink()).toBe(true);
        expect(existsSync(folder.path)).toBe(false);
      }
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    expect(existsSync(elsewhere)).toBe(true);
  });

  test("when it cannot be moved out of reach, or not removed there", () => {
    for (const step of ["renameSync", "rmSync"] as const) {
      const folder = makeFolder("mine-");
      writeFileSync(join(folder.path, "file"), "x");
      const before = inspectFolder(folder);
      const { [step]: works } = fs;
      let failed = false;
      mock.method(fs, step, (...args: Parameters<typeof renameSync>) => {
        if (failed) return (works as typeof renameSync)(...args);
        failed = true;
        throw new Error("EACCES");
      });
      syncBuiltinESMExports();
      expect(removeFolder(folder, before)).toBe("EACCES");
      expect(readFileSync(join(folder.path, "file"), "utf8")).toBe("x");
      expect(readdirSync(own)).toEqual([basename(folder.path)]);
      mock.restoreAll();
      syncBuiltinESMExports();
      rmSync(folder.path, { recursive: true });
    }
  });

  /** What of the folder and in it the helper reads from here on. */
  const reads = () => {
    const seen: string[] = [];
    const { readdirSync: list, lstatSync: look } = fs;
    mock.method(fs, "readdirSync", ((at: string) => {
      seen.push(at);
      return list(at);
    }) as typeof list);
    mock.method(fs, "lstatSync", ((at: string, options: { bigint: true }) => {
      seen.push(at);
      return look(at, options);
    }) as typeof look);
    syncBuiltinESMExports();
    return seen;
  };

  test("with nothing read below a mount that has a disk number of its own", () => {
    const folder = makeFolder("mine-");
    const mount = join(folder.path, "mount");
    mkdirSync(join(mount, "theirs"), { recursive: true });
    const { lstatSync } = fs;
    mock.method(fs, "lstatSync", ((at: string, options: { bigint: true }) => {
      const stats = lstatSync(at, options);
      if (at.startsWith(mount)) stats.dev += 1n;
      return stats;
    }) as typeof lstatSync);
    const seen = reads();
    expect(inspectFolder(folder)).toEqual({ refusal: "another disk is mounted in it" });
    // Its number is what tells, so the place itself is looked at once, and not listed.
    expect(seen.filter((at) => at.startsWith(mount))).toEqual([mount]);
  });

  test.describe("on Linux, where a mount can have the number of the same disk", () => {
    const { platform } = process;
    test.afterEach(() => Object.defineProperty(process, "platform", { value: platform }));
    /** Only what the helper reads is made up. Nothing is mounted. */
    const pretend = (mountinfo: () => string) => {
      Object.defineProperty(process, "platform", { value: "linux" });
      const { readFileSync: read } = fs;
      mock.method(fs, "readFileSync", ((at: string, options: "utf8") =>
        at === "/proc/self/mountinfo" ? mountinfo() : read(at, options)) as typeof read);
      syncBuiltinESMExports();
    };
    const line = (at: string) =>
      `36 35 98:0 /theirs ${at.replaceAll(" ", "\\040")} rw,noatime master:1 - ext4 /dev/root rw\n`;

    test("when a folder is mounted in it, or on it", () => {
      const folder = makeFolder("mine-");
      mkdirSync(join(folder.path, "with space"));
      writeFileSync(join(folder.path, "with space/theirs"), "x");
      const real = fs.realpathSync(folder.path);
      let mounts = line("/");
      pretend(() => mounts);
      const before = inspectFolder(folder);
      expect(before).toHaveProperty("state");
      for (const at of [real, join(real, "with space")]) {
        mounts = line("/") + line(at);
        expect(removeFolder(folder, before)).toBe("something is mounted in it");
        removeQuietFolders([folder]);
        expect(readFileSync(join(folder.path, "with space/theirs"), "utf8")).toBe("x");
      }
      // A neighbour whose name only begins the same does not count.
      mounts = line("/") + line(`${real}-other`);
      expect(removeFolder(folder, before)).toBeUndefined();
    });

    test("with nothing in it read when something is mounted there", () => {
      const folder = makeFolder("mine-");
      mkdirSync(join(folder.path, "mount/theirs"), { recursive: true });
      pretend(() => line(join(fs.realpathSync(folder.path), "mount")));
      const seen = reads();
      expect(inspectFolder(folder)).toEqual({ refusal: "something is mounted in it" });
      expect(seen.filter((at) => at.startsWith(`${folder.path}/`))).toEqual([]);
      expect(seen).not.toContain(fs.realpathSync(folder.path));
    });

    test("when something is mounted during a look, or while it is moved", () => {
      const folder = makeFolder("mine-");
      mkdirSync(join(folder.path, "mount"));
      writeFileSync(join(folder.path, "mount/theirs"), "x");
      const name = basename(folder.path);
      /** Where it is now: in its place, or in the folder where it is removed. */
      const place = () =>
        [name, ...readdirSync(own).map((other) => join(other, name))]
          .map((at) => join(fs.realpathSync(own), at, "mount"))
          .find((at) => existsSync(at))!;
      let from = Infinity;
      let times = 0;
      pretend(() => (++times >= from ? line(place()) : line("/")));
      const before = inspectFolder(folder);
      const perLook = times;
      expect(perLook).toBe(2);
      // One look in its place, and one where it is removed.
      for (from = 1; from <= 2 * perLook; from += 1) {
        times = 0;
        expect(removeFolder(folder, before), `${from}`).toBe("something is mounted in it");
        expect(readFileSync(join(folder.path, "mount/theirs"), "utf8")).toBe("x");
        expect(readdirSync(own)).toEqual([name]);
      }
      times = 0;
      expect(removeFolder(folder, before)).toBeUndefined();
      expect(readdirSync(own)).toEqual([]);
    });

    test("when the mounts cannot be read", () => {
      const folder = makeFolder("mine-");
      pretend(() => {
        throw new Error("EACCES");
      });
      expect(inspectFolder(folder)).toEqual({ refusal: "EACCES" });
      removeQuietFolders([folder]);
      expect(existsSync(folder.path)).toBe(true);
    });
  });

  test("once its handle was released", () => {
    const folder = makeFolder("mine-");
    const before = inspectFolder(folder);
    releaseFolder(folder);
    releaseFolder(folder);
    expect(removeFolder(folder, before)).toBe("it was not made here");
    expect(existsSync(folder.path)).toBe(true);
  });

  test("when the system gave no handle on it", () => {
    mock.method(fs, "openSync", () => {
      throw new Error("EMFILE");
    });
    syncBuiltinESMExports();
    const folder = makeFolder("mine-");
    expect(removeFolder(folder, { state: "" })).toBe("it was not made here");
    expect(existsSync(folder.path)).toBe(true);
  });
});

test("a folder that is gone gives a reason, and nothing is detached for it", async () => {
  const folder = makeFolder("gone-");
  rmSync(folder.path, { recursive: true });
  expect(notOurs(folder.path)).toContain("ENOENT");
  await detachImages(folder.path, () => {
    throw new Error("asked about disk images");
  });
});

test("no handle is open any more when the folder is removed", () => {
  const { openSync, closeSync, rmSync: remove } = fs;
  const steps: string[] = [];
  mock.method(fs, "openSync", ((...args: Parameters<typeof openSync>) => {
    steps.push("open");
    return openSync(...args);
  }) as typeof openSync);
  mock.method(fs, "closeSync", (handle: number) => {
    steps.push("close");
    closeSync(handle);
  });
  mock.method(fs, "rmSync", ((...args: Parameters<typeof remove>) => {
    steps.push("remove");
    remove(...args);
  }) as typeof remove);
  syncBuiltinESMExports();
  const folder = makeFolder("mine-");
  expect(removeFolder(folder, inspectFolder(folder))).toBeUndefined();
  expect(steps).toEqual(["open", "close", "remove"]);
});

test("a name that leads elsewhere is refused before anything is made", () => {
  for (const prefix of ["", "-", "../up-", "a/b-", "/abs-", "no-dash", "*-"]) {
    expect(() => makeFolder(prefix), prefix).toThrow("Not a name for a temporary folder");
  }
  expect(readdirSync(own)).toEqual([]);
});

/** The names of the folders that the helper made and left, without what mkdtemp added. One it left
 * where it removes folders would count too. */
const left = () =>
  readdirSync(own)
    .flatMap((name) => /^([a-z]+)-\w{6}(?:-\w{6})?$/.exec(name)?.[1] ?? [])
    .sort();
const KEEP = { PI_APP_TEST_KEEP_FOLDERS: "1" };

/** Runs small specs with Playwright, in a process of its own. */
function playwright(files: Record<string, string>, env: NodeJS.ProcessEnv = {}) {
  const specs = join(own, "specs");
  mkdirSync(specs, { recursive: true });
  const helper = JSON.stringify(join(__dirname, "../helpers/temporary-folder"));
  const library = JSON.stringify(require.resolve("@playwright/test"));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(
      join(specs, `${name}.spec.ts`),
      `import { existsSync, readdirSync, writeFileSync } from "node:fs";
       import { expect, test } from ${library};
       import { sharesFolder, temporaryFolder } from ${helper};
       ${body}`,
    );
  }
  writeFileSync(
    join(specs, "playwright.config.ts"),
    `export default { testDir: ".", workers: 1, outputDir: "results" };`,
  );
  const cli = require.resolve("@playwright/test/cli");
  const child = spawn(process.execPath, [cli, "test", "-c", specs, "--reporter=line"], {
    cwd: root,
    env: { ...process.env, PI_APP_TEST_KEEP_FOLDERS: "", ...env },
    stdio: "ignore",
    // A group of its own, so that all of it can be ended. Windows ends it with its parent.
    detached: process.platform !== "win32",
  });
  running.push(child);
  return { child, ended: once(child, "exit").then(([code]) => code as number | null) };
}

const SPECS = {
  a: `test("passes", () => { writeFileSync(temporaryFolder("passed-") + "/file", "x"); });
      test("is as it should be", () => { test.fail(); temporaryFolder("expected-"); expect(1).toBe(2); });
      test("still has the folders of its own file", () => {
        temporaryFolder("later-");
        expect(readdirSync(process.env.TMPDIR).some((name) => name.startsWith("passed-"))).toBe(true);
      });
      test("fails", () => { writeFileSync(temporaryFolder("failed-") + "/file", "x"); expect(1).toBe(2); });`,
  b: `test("passes", () => { temporaryFolder("other-"); });`,
  c: `test("finds those of files that are done gone", async () => {
        temporaryFolder("one-");
        await new Promise((done) => setTimeout(done, 150));
        temporaryFolder("two-");
        expect(readdirSync(process.env.TMPDIR).filter((name) => /^(passed|other)-/.test(name))).toEqual([]);
      });`,
};

test("in Playwright, only the folder of the test that failed is left", async () => {
  expect(await playwright(SPECS).ended).toBe(1);
  expect(left()).toEqual(["failed"]);
});

test("in Playwright, all folders are left when someone wants to look at them", async () => {
  const { a, b } = SPECS;
  await playwright({ a, b }, KEEP).ended;
  expect(left()).toEqual(["expected", "failed", "later", "other", "passed"]);
});

test("in Playwright, the folders of tests that took no time go too", async () => {
  const body = `for (let i = 0; i < 15; i += 1) test("fast " + i, () => { temporaryFolder("fast-"); });`;
  expect(await playwright({ a: body }).ended).toBe(0);
  expect(left()).toEqual([]);
});

test("in Playwright, a folder that tests share stays when any of them failed", async () => {
  const body = `let shared;
    test.beforeAll(() => { shared = temporaryFolder("shared-"); });
    test.beforeEach(() => sharesFolder(shared));
    test("passes", () => { writeFileSync(shared + "/log", "x"); });
    test("fails", () => { if (process.env.FAILS) expect(existsSync(shared + "/log")).toBe(false); });
    test("passes in a new worker, with a folder of its own", () => {});`;
  expect(await playwright({ a: body }, { FAILS: "1" }).ended).toBe(1);
  const [kept, ...others] = readdirSync(own).filter((name) => name.startsWith("shared-"));
  expect(others).toEqual([]);
  expect(readFileSync(join(own, kept!, "log"), "utf8")).toBe("x");
  rmSync(join(own, kept!), { recursive: true });
  expect(await playwright({ a: body }).ended).toBe(0);
  expect(left()).toEqual([]);
});

test.describe("folders that stay do not keep their handles", () => {
  test.skip(process.platform === "win32", "Counts the open files in /dev/fd");
  const count = `const open = () => readdirSync("/dev/fd").length;`;
  const make = `const before = open();
    const paths = Array.from({ length: 20 }, () => temporaryFolder("stays-"));`;
  const first = `${count} test("makes them", () => { ${make} process.env.BEFORE = before; process.env.PATHS = paths; });`;
  const few = `expect(open() - Number(process.env.BEFORE)).toBeLessThan(10);`;

  test("in Playwright, when all are kept", async () => {
    const second = `${count} test("counts", () => { temporaryFolder("next-"); ${few} });`;
    expect(await playwright({ a: first, b: second }, KEEP).ended).toBe(0);
    expect(left()).toEqual(["next", ...Array<string>(20).fill("stays")]);
  });

  test("in Playwright, when something still writes to them", async () => {
    const second = `${count} test("counts", async () => {
      temporaryFolder("next-");
      for (const path of process.env.PATHS.split(",")) writeFileSync(path + "/late", "x");
      await new Promise((done) => setTimeout(done, 150));
      temporaryFolder("next-");
      ${few}
    });`;
    expect(await playwright({ a: first, b: second }).ended).toBe(0);
    expect(left()).toEqual(Array<string>(20).fill("stays"));
  });

  test("in node --test, when all are kept", async () => {
    const body = `import { readdirSync } from "node:fs";
      ${count} test("counts", () => { ${make} if (open() - before > 9) throw new Error("open"); });`;
    expect(await nodeTest(body, KEEP)).toEqual({
      folders: Array<string>(20).fill("stays"),
      passed: 1,
      failed: 0,
    });
  });
});

/** Waits for the whole number of a process, which ends with a line break. The file can be there
 * before what is in it, and an empty one would read as 0: that means this process and its group. */
async function readWorker(find: () => string | undefined): Promise<number> {
  let worker: number | undefined;
  const look = () => {
    const file = find();
    const text = file && existsSync(file) ? readFileSync(file, "utf8") : "";
    const whole = /^([1-9]\d*)\n$/.exec(text)?.[1];
    return (worker = whole ? Number(whole) : undefined);
  };
  // Playwright starts first, which takes seconds on a busy Mac.
  await expect.poll(look, { timeout: 40_000 }).toBeDefined();
  return worker!;
}

test("the number of a worker counts only once all of it is there", async () => {
  const file = join(own, "worker");
  let read: number | undefined;
  const reading = readWorker(() => file).then((worker) => (read = worker));
  for (const part of ["", "0\n", "-12\n", "12"]) {
    writeFileSync(file, part);
    await delay(300);
    expect(read, JSON.stringify(part)).toBeUndefined();
  }
  writeFileSync(file, "1234\n");
  expect(await reading).toBe(1234);
});

test("a run that is killed leaves the folder it was using", async () => {
  test.setTimeout(120_000);
  const { child, ended } = playwright({
    a: `test("hangs", async () => {
          writeFileSync(temporaryFolder("cut-") + "/worker", process.pid + "\\n");
          await new Promise(() => undefined);
        });`,
  });
  const cut = () => readdirSync(own).find((name) => name.startsWith("cut-"));
  const worker = await readWorker(() => cut() && join(own, cut()!, "worker"));
  const alive = () => {
    try {
      return process.kill(worker, 0);
    } catch {
      return false;
    }
  };
  try {
    child.kill("SIGKILL");
    await ended;
    await expect.poll(alive, { timeout: 40_000 }).toBe(false);
    expect(cut()).toBeDefined();
  } finally {
    if (alive()) process.kill(worker, "SIGKILL");
  }
});

test.describe("a process that ends in the middle leaves the folder", () => {
  const wait = `await new Promise((done) => setTimeout(done, 20));`;
  const ends: Record<string, string> = {
    "in a test": `test("ends", () => { temporaryFolder("cut-"); process.exit(0); });`,
    "in a hook after a test": `test.afterEach(() => process.exit(0));
      test("ends", async () => { temporaryFolder("cut-"); ${wait} });`,
    "in a hook after all tests": `test.afterAll(() => process.exit(0));
      test("ends", async () => { temporaryFolder("cut-"); ${wait} });`,
  };
  for (const [name, body] of Object.entries(ends)) {
    test(name, async () => {
      await playwright({ a: body }).ended;
      expect(left()).toEqual(["cut"]);
    });
  }
  test("in a test of node --test", async () => {
    const body = `test("ends", () => { temporaryFolder("cut-"); process.exit(0); });`;
    expect((await nodeTest(body)).folders).toEqual(["cut"]);
  });
});

/** Runs one file with `node --test`, and says what it left and how many of its tests ran. */
async function nodeTest(body: string, env: NodeJS.ProcessEnv = {}) {
  const file = join(own, "x.test.mjs");
  const helper = JSON.stringify(pathToFileURL(join(root, "scripts/temporary-folder.mjs")).href);
  writeFileSync(
    file,
    `import test from "node:test";
     import { temporaryFolder } from ${helper};
     ${body}`,
  );
  // A test that itself runs under `node --test` would report to that one.
  const { NODE_TEST_CONTEXT: _, ...outer } = process.env;
  const clean = { ...outer, PI_APP_TEST_KEEP_FOLDERS: "", ...env };
  const { stdout } = await exec(process.execPath, ["--test", "--test-reporter=tap", file], {
    env: clean,
  }).catch((error: { stdout: string }) => error);
  const total = (name: string) => Number(new RegExp(`^# ${name} (\\d+)$`, "m").exec(stdout)?.[1]);
  return { folders: left(), passed: total("pass"), failed: total("fail") };
}

test("in node --test, the folders go when the whole file passed", async () => {
  const good = `test("a", () => { temporaryFolder("first-"); }); test("b", () => { temporaryFolder("second-"); });`;
  const bad = `${good} test("c", () => { throw new Error("no"); });`;
  expect(await nodeTest(good)).toEqual({ folders: [], passed: 2, failed: 0 });
  const both = ["first", "second"];
  expect(await nodeTest(good, KEEP)).toEqual({ folders: both, passed: 2, failed: 0 });
  for (const name of readdirSync(own)) rmSync(join(own, name), { recursive: true });
  expect(await nodeTest(bad)).toEqual({ folders: both, passed: 2, failed: 1 });
});
