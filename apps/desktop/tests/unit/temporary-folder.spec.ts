import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { makeFolder, notOurs, removeFolder } from "../../../../scripts/temporary-folder.mjs";
import { detachImages } from "../helpers/disk-images";
import { useTemporaryFolder } from "../helpers/temporary-folder";

const exec = promisify(execFile);

/** The file functions that tests here replace. All of them come back after each test, however often
 * one was replaced, because the next spec of the worker uses them too. */
const { lstatSync, mkdirSync: make, readdirSync: list, readFileSync: readText } = fs;
const { renameSync: move, rmSync: remove, writeSync: write } = fs;
const real = {
  ...{ lstatSync, mkdirSync: make, readdirSync: list, readFileSync: readText },
  ...{ renameSync: move, rmSync: remove, writeSync: write },
};
const change = (functions: { [Name in keyof typeof real]?: unknown }) => {
  Object.assign(fs, functions);
  syncBuiltinESMExports();
};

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
  change(real);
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

const { platform } = process;
/** Only for what the helper reads. Nothing is mounted in these tests. */
const pretendToBe = (name: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: name });
test.afterEach(() => pretendToBe(platform));

/** Changes what the helper reads about some paths. */
const pretendStats = (edit: (at: string, stats: fs.BigIntStats) => void) =>
  change({
    lstatSync: (at: string, options: { bigint: true }) => {
      const stats = lstatSync(at, options);
      edit(at, stats);
      return stats;
    },
  });

const makeFull = () => {
  const path = makeFolder("mine-");
  writeFileSync(join(path, "file"), "x");
  return path;
};
const takesItsPlace = (path: string) => {
  renameSync(path, join(own, "moved"));
  mkdirSync(path);
  writeFileSync(join(path, "theirs"), "x");
};
const read = (...parts: string[]) => readFileSync(join(...parts), "utf8");

test("a folder is removed with all in it, but not what its links lead to", () => {
  const path = makeFull();
  mkdirSync(join(path, "deep/er"), { recursive: true });
  writeFileSync(join(path, "deep/er/file"), "x");
  const elsewhere = join(own, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "theirs"), "x");
  symlinkSync(elsewhere, join(path, "link"));
  expect(removeFolder(path)).toBeUndefined();
  expect(readdirSync(own)).toEqual(["elsewhere"]);
  expect(readdirSync(elsewhere)).toEqual(["theirs"]);
});

test.describe("a folder stays", () => {
  /** What happens to a folder, and why it then stays. `kept` is what must be left. */
  type Case = (path: string) => { why: string; kept?: string } | Promise<{ why: string }>;
  const cases: Record<string, Case> = {
    "when a link has taken its place": (path) => {
      renameSync(path, join(own, "moved"));
      symlinkSync(join(own, "moved"), path);
      return { why: "it is not a folder", kept: join(own, "moved/file") };
    },
    "when another folder has taken its place": (path) => {
      takesItsPlace(path);
      return { why: "it is another folder", kept: join(path, "theirs") };
    },
    "when it was removed and another one was made in its place": async (path) => {
      rmSync(path, { recursive: true });
      // Some disks count the time in steps of a few milliseconds.
      await delay(50);
      mkdirSync(path);
      writeFileSync(join(path, "file"), "x");
      return { why: "it is another folder" };
    },
    "when that other one even has the same number": (path) => {
      const { dev, ino } = fs.lstatSync(path, { bigint: true });
      takesItsPlace(path);
      // Also where it is looked at again before the removal.
      const same = (at: string) => basename(at) === basename(path);
      pretendStats((at, stats) => same(at) && Object.assign(stats, { dev, ino }));
      return { why: "it is another folder", kept: join(path, "theirs") };
    },
    "when it is on another disk": (path) => {
      pretendStats((at, stats) => at === path && (stats.dev += 1n));
      return { why: "it is another folder" };
    },
    "when it lies outside the temporary folder": () => {
      mkdirSync(join(own, "now-this-one"));
      useTemporaryFolder(join(own, "now-this-one"));
      return { why: "it is not in the temporary folder" };
    },
    "when it is gone": (path) => {
      renameSync(path, join(own, "moved"));
      return { why: "ENOENT", kept: join(own, "moved/file") };
    },
  };
  for (const [name, happens] of Object.entries(cases)) {
    test(name, async () => {
      const path = makeFull();
      const { why, kept = join(path, "file") } = { kept: undefined, ...(await happens(path)) };
      expect(removeFolder(path)).toContain(why);
      expect(read(kept)).toBe("x");
    });
  }

  test("when another process made it", async () => {
    const script = `process.stdout.write(require("fs").mkdtempSync(${JSON.stringify(join(own, "mine-"))}))`;
    const { stdout: path } = await exec(process.execPath, ["-e", script]);
    expect(removeFolder(path)).toBe("it was not made here");
    expect(existsSync(path)).toBe(true);
  });

  test("when the system does not know when it was made", () => {
    pretendStats((_at, stats) => (stats.birthtimeNs = 0n));
    const path = makeFull();
    expect(removeFolder(path)).toBe("it was not made here");
    expect(read(path, "file")).toBe("x");
  });

  /** Lets something happen right before the helper first does something to the folder, after its last look
   * at it there. */
  const rightBefore = (path: string, happens: () => void) =>
    change({
      renameSync: (from: string, to: string) => {
        if (from === path) {
          change({ renameSync: move });
          happens();
        }
        move(from, to);
      },
    });

  test("when another one takes its place right before the removal, and that one stays too", () => {
    const path = makeFull();
    let theirs: number | undefined;
    rightBefore(path, () => {
      takesItsPlace(path);
      theirs = fs.lstatSync(path).ino;
    });
    expect(removeFolder(path)).toBe("it is another folder");
    expect(fs.lstatSync(path).ino).toBe(theirs);
    expect(read(path, "theirs")).toBe("x");
    expect(read(own, "moved/file")).toBe("x");
    expect(readdirSync(own).sort()).toEqual([basename(path), "moved"].sort());
  });

  const cannotGoBack: Record<string, (path: string) => void> = {
    "because a third one is there": (path) => {
      takesItsPlace(path);
      change({
        mkdirSync: (at: string) => {
          make(at);
          writeFileSync(join(at, "third"), "x");
          make(at);
        },
      });
    },
    // For these two there is no way back that surely replaces nothing.
    "because it is a file": (path) => {
      renameSync(path, join(own, "moved"));
      writeFileSync(path, "x");
    },
    "because it is a link": (path) => {
      renameSync(path, join(own, "moved"));
      symlinkSync(join(own, "moved"), path);
    },
  };
  for (const [name, takePlace] of Object.entries(cannotGoBack)) {
    test(`where the helper says, when what took its place cannot go back ${name}`, () => {
      const said: string[] = [];
      change({
        writeSync: (_to: number, text: string) => {
          said.push(text);
          throw new Error("EAGAIN");
        },
      });
      const path = makeFull();
      rightBefore(path, () => takePlace(path));
      const at = / It is now in (.*)$/.exec(removeFolder(path)!)![1]!;
      expect(said).toEqual([expect.stringContaining(at)]);
      if (name.endsWith("third one is there")) {
        expect(read(at, "theirs")).toBe("x");
        expect(readdirSync(path)).toEqual(["third"]);
      } else {
        const stats = fs.lstatSync(at);
        expect(name.endsWith("file") ? stats.isFile() : stats.isSymbolicLink()).toBe(true);
        expect(existsSync(path)).toBe(false);
        expect(read(own, "moved/file")).toBe("x");
      }
    });
  }

  for (const step of ["renameSync", "rmSync"] as const) {
    test(`when ${step} fails`, () => {
      const path = makeFull();
      change({
        [step]: () => {
          change({ [step]: real[step] });
          throw new Error("EACCES");
        },
      });
      expect(removeFolder(path)).toBe("EACCES");
      expect(read(path, "file")).toBe("x");
      expect(readdirSync(own)).toEqual([basename(path)]);
    });
  }

  test.describe("when something is mounted in it", () => {
    /** A folder with one in it that stands for a mount. */
    const makeWithMount = () => {
      const path = makeFolder("mine-");
      mkdirSync(join(path, "with space/theirs"), { recursive: true });
      return path;
    };
    /** Where that is now: in its place, or in the folder where it is removed. */
    const mount = (path: string) =>
      ["", ...readdirSync(own)]
        .map((apart) => join(fs.realpathSync(own), apart, basename(path), "with space"))
        .find((at) => existsSync(at))!;
    const line = (at: string) =>
      `36 35 98:0 /theirs ${at.replaceAll(" ", "\\040")} rw,noatime master:1 - ext4 /dev/root rw\n`;
    /** Makes up the list of mounts on Linux. */
    const pretendMounts = (mounts: () => string) => {
      pretendToBe("linux");
      change({
        readFileSync: (at: string, options: "utf8") =>
          at === "/proc/self/mountinfo" ? mounts() : readText(at, options),
      });
    };
    /** The folders that the helper lists from here on, by their last names. */
    const listed = () => {
      const seen: string[] = [];
      change({
        readdirSync: (at: string) => {
          seen.push(basename(at));
          return list(at);
        },
      });
      return seen;
    };

    test("which shows in the number of the disk, and nothing below it is read", () => {
      pretendToBe("darwin");
      const path = makeWithMount();
      pretendStats((at, stats) => at.includes("with space") && (stats.dev += 1n));
      const seen = listed();
      expect(removeFolder(path)).toBe("something is mounted in it");
      expect(seen).toEqual([basename(path)]);
      expect(existsSync(join(path, "with space/theirs"))).toBe(true);
    });

    test("which shows in the system's list, and nothing in the folder is read", () => {
      const path = makeWithMount();
      const looked: string[] = [];
      pretendStats((at) => looked.push(at));
      for (const at of [fs.realpathSync(path), mount(path)]) {
        pretendMounts(() => line("/") + line(at));
        const seen = listed();
        expect(removeFolder(path)).toBe("something is mounted in it");
        expect(seen).toEqual([]);
      }
      expect(looked.filter((at) => at !== path)).toEqual([]);
      // A neighbour whose name only begins the same does not count.
      const neighbour = line(`${fs.realpathSync(path)}-other`);
      pretendMounts(() => line("/") + neighbour);
      expect(removeFolder(path)).toBeUndefined();
    });

    test("only once it was looked at in its place", () => {
      const path = makeWithMount();
      let times = 0;
      pretendMounts(() => (++times === 1 ? line("/") : line(mount(path))));
      expect(removeFolder(path)).toBe("something is mounted in it");
      expect(times).toBe(2);
      expect(existsSync(join(path, "with space/theirs"))).toBe(true);
      expect(readdirSync(own)).toEqual([basename(path)]);
    });

    test("or that cannot be found out", () => {
      const path = makeWithMount();
      pretendMounts(() => {
        throw new Error("EACCES");
      });
      expect(removeFolder(path)).toBe("EACCES");
      expect(existsSync(join(path, "with space/theirs"))).toBe(true);
    });
  });
});

test("a folder that is gone gives a reason, and nothing is detached for it", async () => {
  const path = makeFolder("gone-");
  rmSync(path, { recursive: true });
  expect(notOurs(path)).toContain("ENOENT");
  await detachImages(path, () => {
    throw new Error("asked about disk images");
  });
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
       import { connect } from "node:net";
       import { expect, test } from ${library};
       import { temporaryFolder } from ${helper};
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
};

test("in Playwright, only the folder of the test that failed is left", async () => {
  expect(await playwright(SPECS).ended).toBe(1);
  expect(left()).toEqual(["failed"]);
});

test("in Playwright, all folders are left when someone wants to look at them", async () => {
  await playwright(SPECS, KEEP).ended;
  expect(left()).toEqual(["expected", "failed", "later", "other", "passed"]);
});

test("in Playwright, the folders of tests that took no time go too", async () => {
  const body = `for (let i = 0; i < 15; i += 1) test("fast " + i, () => { temporaryFolder("fast-"); });`;
  expect(await playwright({ a: body }).ended).toBe(0);
  expect(left()).toEqual([]);
});

test("a run that is killed leaves the folder it was using", async () => {
  test.setTimeout(120_000);
  // The worker connects here. The system closes that when the worker ends, however it ends, so
  // nothing has to be asked about a process.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { child } = playwright(
    {
      a: `test("hangs", async () => {
            temporaryFolder("cut-");
            connect(Number(process.env.PORT), "127.0.0.1").on("close", () => process.exit(1));
            await new Promise(() => undefined);
          });`,
    },
    { PORT: String((server.address() as AddressInfo).port) },
  );
  let worker: Socket | undefined;
  try {
    [worker] = (await once(server, "connection")) as [Socket];
    const gone = once(worker.on("error", () => undefined).resume(), "close");
    child.kill("SIGKILL");
    await gone;
    expect(left()).toEqual(["cut"]);
  } finally {
    // This ends the worker too, should it still be there.
    worker?.destroy();
    server.close();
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
