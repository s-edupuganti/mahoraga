import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { detachImages } from "../helpers/disk-images";
import { emptyFolder, makeFolder, notOurs, useTemporaryFolder } from "../helpers/temporary-folder";

const exec = promisify(execFile);

/** The file functions that tests here replace. All of them come back after each test, however often
 * one was replaced, because the next spec of the worker uses them too. So does `process.chdir`. */
const { lstatSync, readdirSync: list, readFileSync: readText } = fs;
const { rmSync: remove } = fs;
const real = { lstatSync, readdirSync: list, readFileSync: readText, rmSync: remove };
const change = (functions: { [Name in keyof typeof real]?: unknown }) => {
  Object.assign(fs, functions);
  syncBuiltinESMExports();
};

const { chdir } = process;
const folderBefore = process.cwd();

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
  process.chdir = chdir;
  const folder = process.cwd();
  process.chdir(folderBefore);
  putBack?.();
  putBack = undefined;
  // Only those that did not end by themselves, each with the processes it started.
  for (const { pid, exitCode, signalCode } of running) {
    if (pid && exitCode === null && signalCode === null) process.kill(-pid, "SIGKILL");
  }
  running = [];
  await rm(own, { recursive: true, force: true });
  expect(folder, "the process is where it was").toBe(folderBefore);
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
/** For what can only be seen where something is removed. */
const skipOnWindows = () => test.skip(platform === "win32", "nothing is removed on Windows");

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
/** Another folder takes its place, with the same disk and number, and made this much later. */
const pretendSame = (path: string, later: bigint) => {
  const { dev, ino, birthtimeNs } = fs.lstatSync(path, { bigint: true });
  takesItsPlace(path);
  // The helper looks at it from outside and from inside.
  pretendStats((at, stats) => {
    if (at !== path && at !== ".") return;
    Object.assign(stats, { dev, ino, birthtimeNs: birthtimeNs + later });
  });
};
const read = (...parts: string[]) => readFileSync(join(...parts), "utf8");

test("on Windows nothing is removed", () => {
  const path = makeFull();
  pretendToBe("win32");
  expect(emptyFolder(path)).toBe("nothing is removed on Windows");
  expect(read(path, "file")).toBe("x");
});

test("all in a folder is removed, but not the folder, nor what its links lead to", () => {
  skipOnWindows();
  const path = makeFull();
  mkdirSync(join(path, "deep/er"), { recursive: true });
  writeFileSync(join(path, "deep/er/file"), "x");
  const elsewhere = join(own, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "theirs"), "x");
  symlinkSync(elsewhere, join(path, "link"));
  const { ino } = fs.lstatSync(path);
  expect(emptyFolder(path)).toBeUndefined();
  expect(fs.lstatSync(path).ino).toBe(ino);
  expect(readdirSync(path)).toEqual([]);
  expect(readdirSync(elsewhere)).toEqual(["theirs"]);
});

// The limit of the three: only who was told the path can have made this one, in the same step of the
// clock and after the first was gone. So it is taken for the test's own.
test("a folder that is the same in disk, number and time counts as the one that was made", () => {
  skipOnWindows();
  const path = makeFull();
  pretendSame(path, 0n);
  expect(emptyFolder(path)).toBeUndefined();
  expect(readdirSync(path)).toEqual([]);
  expect(read(own, "moved/file")).toBe("x");
});

test.describe("a folder stays as it is", () => {
  skipOnWindows();
  /** What happens to a folder, and why it then stays. `kept` is what must be left. */
  type Case = (path: string) => { why: string; kept?: string };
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
    "when it was removed and another one was made in its place": (path) => {
      const time = () => fs.lstatSync(path, { bigint: true }).birthtimeNs;
      const first = time();
      // Some disks count the time in steps of a few milliseconds, so until it is a later one.
      do {
        rmSync(path, { recursive: true });
        mkdirSync(path);
      } while (time() === first);
      writeFileSync(join(path, "file"), "x");
      return { why: "it is another folder" };
    },
    "when only its time tells that it is another one": (path) => {
      pretendSame(path, 1n);
      return { why: "it is another folder", kept: join(path, "theirs") };
    },
    "when only its number tells that it is another one": (path) => {
      pretendStats((at, stats) => at === path && (stats.ino += 1n));
      return { why: "it is another folder" };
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
    test(name, () => {
      const path = makeFull();
      const { why, kept = join(path, "file") } = happens(path);
      expect(emptyFolder(path)).toContain(why);
      expect(read(kept)).toBe("x");
    });
  }

  test("when another process made it", async () => {
    const script = `process.stdout.write(require("fs").mkdtempSync(${JSON.stringify(join(own, "mine-"))}))`;
    const { stdout: path } = await exec(process.execPath, ["-e", script]);
    expect(emptyFolder(path)).toBe("it was not made here");
    expect(existsSync(path)).toBe(true);
  });

  test("when the system does not know when it was made", () => {
    pretendStats((_at, stats) => (stats.birthtimeNs = 0n));
    const path = makeFull();
    expect(emptyFolder(path)).toBe("it was not made here");
    expect(read(path, "file")).toBe("x");
  });

  /** Lets something happen right before the helper goes into a folder. */
  const rightBefore = (path: string, happens: () => void) => {
    process.chdir = (to) => {
      if (to === path) {
        process.chdir = chdir;
        happens();
      }
      chdir(to);
    };
  };

  /** What can take its place. None of them may be touched. */
  const others: Record<string, (path: string) => void> = {
    "an empty folder": (path) => mkdirSync(path),
    "another folder": (path) => {
      mkdirSync(path);
      writeFileSync(join(path, "theirs"), "x");
    },
    "a file": (path) => writeFileSync(path, "x"),
    "a link": (path) => {
      const elsewhere = join(own, "elsewhere");
      mkdirSync(elsewhere);
      writeFileSync(join(elsewhere, "theirs"), "x");
      symlinkSync(elsewhere, path);
    },
  };
  /** When that can happen, and whether the folder itself is emptied then, wherever it is. */
  const moments: Record<
    string,
    { at: (path: string, happens: () => void) => void; empties: boolean }
  > = {
    "before it is entered": { at: rightBefore, empties: false },
    "while it is emptied": {
      at: (_path, happens) =>
        change({
          rmSync: (...args: Parameters<typeof remove>) => {
            change({ rmSync: remove });
            happens();
            remove(...args);
          },
        }),
      empties: true,
    },
    "once it is empty": {
      at: (_path, happens) => rightBefore(folderBefore, happens),
      empties: true,
    },
  };
  for (const [when, { at, empties }] of Object.entries(moments)) {
    for (const [name, appear] of Object.entries(others)) {
      test(`when it is ${name} that took the place of the test's own ${when}`, () => {
        const path = makeFull();
        let theirs: number | undefined;
        at(path, () => {
          renameSync(path, join(own, "moved"));
          appear(path);
          theirs = fs.lstatSync(path).ino;
        });
        const reason = emptyFolder(path);
        if (empties) expect(reason).toBeUndefined();
        else expect(reason).toMatch(/it is another folder|ENOTDIR/);
        expect(theirs).toBeDefined();
        expect(fs.lstatSync(path).ino).toBe(theirs);
        if (name === "a file") expect(read(path)).toBe("x");
        else expect(readdirSync(path)).toEqual(name === "an empty folder" ? [] : ["theirs"]);
        expect(readdirSync(join(own, "moved"))).toEqual(empties ? [] : ["file"]);
      });
    }
  }

  test("when it cannot be entered", () => {
    const path = makeFull();
    rightBefore(path, () => {
      throw new Error("EACCES");
    });
    expect(emptyFolder(path)).toBe("EACCES");
    expect(read(path, "file")).toBe("x");
  });

  test("or keeps what is left in it, when the removal fails", () => {
    const path = makeFull();
    change({
      rmSync: () => {
        throw new Error("EACCES");
      },
    });
    expect(emptyFolder(path)).toBe("EACCES");
    expect(read(path, "file")).toBe("x");
    expect(readdirSync(own)).toEqual([basename(path)]);
  });

  test.describe("when something is mounted in it", () => {
    /** A folder with one in it that stands for a mount. */
    const makeWithMount = () => {
      const path = makeFolder("mine-");
      mkdirSync(join(path, "with space/theirs"), { recursive: true });
      return path;
    };
    const mount = (path: string) => join(fs.realpathSync(path), "with space");
    const line = (at: string) =>
      `36 35 98:0 /theirs ${at.replaceAll(" ", "\\040")} rw,noatime master:1 - ext4 /dev/root rw\n`;
    /** Makes up the list of mounts on Linux. */
    const pretendMounts = (...mounts: string[]) => {
      pretendToBe("linux");
      change({
        readFileSync: (at: string, options: "utf8") =>
          at === "/proc/self/mountinfo" ? mounts.map(line).join("") : readText(at, options),
      });
    };
    /** The folders that the helper lists from here on, seen from the one it removes. */
    const listed = () => {
      const seen: string[] = [];
      change({
        readdirSync: (at: string) => {
          seen.push(at);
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
      expect(emptyFolder(path)).toBe("something is mounted in it");
      expect(seen).toEqual(["."]);
      expect(existsSync(join(path, "with space/theirs"))).toBe(true);
    });

    test("which shows in the system's list, and nothing in the folder is read", () => {
      const path = makeWithMount();
      const looked: string[] = [];
      pretendStats((at) => looked.push(at));
      for (const at of [fs.realpathSync(path), mount(path)]) {
        pretendMounts("/", at);
        const seen = listed();
        expect(emptyFolder(path)).toBe("something is mounted in it");
        expect(seen).toEqual([]);
      }
      expect(looked.filter((at) => at !== path && at !== ".")).toEqual([]);
      // A neighbour whose name only begins the same does not count.
      pretendMounts("/", `${fs.realpathSync(path)}-other`);
      expect(emptyFolder(path)).toBeUndefined();
    });

    test("or that cannot be found out", () => {
      const path = makeWithMount();
      pretendToBe("linux");
      change({
        readFileSync: () => {
          throw new Error("EACCES");
        },
      });
      expect(emptyFolder(path)).toBe("EACCES");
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

/** The names of the folders that the helper made, without what mkdtemp added: those that still have
 * what the test put there, and those that are empty. Each test here puts something in its own. */
const folders = () => {
  const found = { left: [] as string[], emptied: [] as string[] };
  for (const name of readdirSync(own).sort()) {
    const kind = /^([a-z]+)-\w{6}$/.exec(name)?.[1];
    if (kind) found[readdirSync(join(own, name)).length ? "left" : "emptied"].push(kind);
  }
  return found;
};
/** For the small tests: makes a folder with something in it. */
const MAKE = `const fill = (path) => { writeFileSync(path + "/file", "x"); return path + "/file"; };
  const make = (prefix) => fill(temporaryFolder(prefix));`;
const KEEP = { PI_APP_TEST_KEEP_FOLDERS: "1" };

/** Runs small specs with Playwright, in a process of its own. */
function playwright(
  files: Record<string, string>,
  env: NodeJS.ProcessEnv = {},
  args: string[] = [],
) {
  const specs = join(own, "specs");
  mkdirSync(specs, { recursive: true });
  const helper = JSON.stringify(join(__dirname, "../helpers/temporary-folder"));
  const library = JSON.stringify(require.resolve("@playwright/test"));
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(
      join(specs, `${name}.spec.ts`),
      `import { existsSync, writeFileSync } from "node:fs";
       import { connect } from "node:net";
       import { expect, test } from ${library};
       import { sharedFolder, temporaryFolder } from ${helper};
       ${MAKE}
       ${body}`,
    );
  }
  writeFileSync(
    join(specs, "playwright.config.ts"),
    `export default { testDir: ".", workers: 1, outputDir: "results" };`,
  );
  const cli = require.resolve("@playwright/test/cli");
  const child = spawn(process.execPath, [cli, "test", "-c", specs, "--reporter=line", ...args], {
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
  a: `let first;
      test("passes", () => { first = make("passed-"); });
      test("is meant to fail", () => { test.fail(); make("expected-"); expect(1).toBe(2); });
      test("is skipped halfway", () => { make("skipped-"); test.skip(); });
      test("still has the folders of its own file", () => {
        make("later-");
        expect(existsSync(first)).toBe(true);
      });
      test("fails", () => { make("failed-"); expect(1).toBe(2); });`,
  b: `test("passes", () => { make("other-"); });`,
};

test("in Playwright, only the folders of tests that passed are emptied", async () => {
  skipOnWindows();
  expect(await playwright(SPECS).ended).toBe(1);
  expect(folders()).toEqual({
    left: ["expected", "failed", "skipped"],
    emptied: ["later", "other", "passed"],
  });
});

/** Every other way in which a test can end. The name of a folder is that of its test. */
const ENDINGS = `
  const failing = test.extend({ broken: async ({}, use) => { await use(); throw new Error("end"); } });
  test.skip("before", () => { make("before-"); });
  test("fixme", () => { make("fixme-"); test.fixme(); });
  test("unexpected", () => { test.fail(); make("unexpected-"); });
  test("soft", () => { make("soft-"); expect.soft(1).toBe(2); });
  test("caught", () => { make("caught-"); try { test.skip(); } catch {} });
  test("slow", async () => { test.setTimeout(300); make("slow-"); await new Promise(() => undefined); });
  failing("fixture", ({ broken }) => { make("fixture-"); });
  for (const [hook, name, end] of [
    ["beforeEach", "skippedfirst", () => test.skip()],
    ["afterEach", "skippedlast", () => test.skip()],
    ["afterEach", "failedlast", () => expect(1).toBe(2)],
    ["afterEach", "softlast", () => expect.soft(1).toBe(2)],
    ["afterEach", "slowlast", () => { test.setTimeout(300); return new Promise(() => undefined); }],
    ["afterAll", "failedafterall", () => expect(1).toBe(2)],
  ])
    test.describe(name, () => {
      if (hook === "beforeEach") test.beforeEach(() => { make(name + "-"); return end(); });
      else test[hook](end);
      test(name, () => { if (hook !== "beforeEach") make(name + "-"); });
    });
  test.describe("again", () => {
    test.describe.configure({ retries: 1 });
    test("again", ({}, { retry }) => { make(retry ? "second-" : "first-"); expect(retry).toBe(1); });
  });
  test.describe.serial("in a row", () => {
    test("one", () => { make("rowpassed-"); });
    test("two", () => { make("rowfailed-"); expect(1).toBe(2); });
    test("three", () => { make("rowskipped-"); });
  });`;

test("in Playwright, whatever did not surely pass keeps its files", async () => {
  test.setTimeout(120_000);
  skipOnWindows();
  expect(await playwright({ a: ENDINGS }).ended).toBe(1);
  expect(folders()).toEqual({
    left: [
      ...["caught", "failedafterall", "failedlast", "first", "fixme", "fixture", "rowfailed"],
      ...["skippedfirst", "skippedlast", "slow", "slowlast", "soft", "softlast", "unexpected"],
    ],
    emptied: ["rowpassed", "second"],
  });
});

test("in Playwright, each time a test is repeated counts for itself", async () => {
  skipOnWindows();
  const body = `test("repeated", ({}, { repeatEachIndex }) => {
    make(["good-", "bad-", "fine-"][repeatEachIndex]);
    expect(repeatEachIndex).not.toBe(1);
  });`;
  expect(await playwright({ a: body }, {}, ["--repeat-each=3"]).ended).toBe(1);
  expect(folders()).toEqual({ left: ["bad"], emptied: ["fine", "good"] });
});

test("in Playwright, all folders are left after an error that came once its test was over", async () => {
  // It counts for no test, and only the run fails.
  const body = (fail: string) => `test("passes", () => {
    make("late-");
    const look = () => {
      try { test.info(); } catch { ${fail}; return; }
      setImmediate(look);
    };
    look();
  });`;
  expect(await playwright({ a: body(`throw new Error("late")`) }).ended).toBe(1);
  expect(await playwright({ a: body(`void Promise.reject(new Error("late"))`) }).ended).toBe(1);
  expect(folders()).toEqual({ left: ["late", "late"], emptied: [] });
});

test("in Playwright, all folders are left when someone wants to look at them", async () => {
  await playwright(SPECS, KEEP).ended;
  const left = ["expected", "failed", "later", "other", "passed", "skipped"];
  expect(folders()).toEqual({ left, emptied: [] });
});

test("in Playwright, the folders of tests that took no time are emptied too", async () => {
  skipOnWindows();
  const body = `for (let i = 0; i < 15; i += 1) test("fast " + i, () => { make("fast-"); });`;
  expect(await playwright({ a: body }).ended).toBe(0);
  expect(folders()).toEqual({ left: [], emptied: Array<string>(15).fill("fast") });
});

test("in Playwright, a folder that several tests share stays as it is", async () => {
  skipOnWindows();
  const body = `test.beforeAll(() => { fill(sharedFolder("shared-")); });
    test("passes", () => { make("passed-"); });
    test("fails", () => { expect(1).toBe(2); });`;
  expect(await playwright({ a: body }).ended).toBe(1);
  expect(folders()).toEqual({ left: ["shared"], emptied: ["passed"] });
});

test("every folder that a spec makes before all its tests is a shared one", () => {
  const tests = join(root, "apps/desktop/tests");
  const specs = readdirSync(tests, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".spec.ts") && !name.endsWith("temporary-folder.spec.ts"))
    .map((name) => ({ name, text: read(tests, name) }));
  const makes = /\b(?:make\w*(?:Dir|Workspace)|temporaryFolder)\(.*/g;
  const wrong = specs.flatMap(({ name, text }) =>
    [...text.matchAll(/^( *)test\.beforeAll\([\s\S]*?^\1\}\);/gm)]
      .flatMap(([block]) => block.match(makes) ?? [])
      .filter((call) => !call.includes("sharedFolder"))
      .map((call) => `${name}: ${call}`),
  );
  expect(wrong).toEqual([]);
});

/** Runs a test that passes and then one that hangs, and ends it there. */
async function cutOff(hangs: string, end: (child: ChildProcess) => void) {
  // The worker connects here. The system closes that when the worker ends, however it ends, so
  // nothing has to be asked about a process.
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { child } = playwright(
    {
      a: `test("passes", () => { make("passed-"); });
          test("hangs", async () => {
            ${hangs}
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
    end(child);
    await gone;
  } finally {
    // This ends the worker too, should it still be there.
    worker?.destroy();
    server.close();
  }
}

test("a run that is killed leaves its folders as they are", async () => {
  test.setTimeout(120_000);
  await cutOff(`make("cut-");`, (child) => child.kill("SIGKILL"));
  expect(folders()).toEqual({ left: ["cut", "passed"], emptied: [] });
});

test("a run that is interrupted leaves its folders as they are", async () => {
  test.setTimeout(120_000);
  test.skip(platform === "win32", "there is no such signal, and nothing is removed anyway");
  // Like Ctrl+C in a terminal, which reaches all of its processes.
  await cutOff("", ({ pid }) => process.kill(-pid!, "SIGINT"));
  expect(folders()).toEqual({ left: ["passed"], emptied: [] });
  // And like a program that only ends the one it started.
  await cutOff(`make("cut-");`, (child) => child.kill("SIGINT"));
  expect(folders()).toEqual({ left: ["cut", "passed", "passed"], emptied: [] });
});

test.describe("a process that ends in the middle leaves the folder as it is", () => {
  const wait = `await new Promise((done) => setTimeout(done, 20));`;
  const ends: Record<string, string> = {
    "in a test": `test("ends", () => { make("cut-"); process.exit(0); });`,
    "in a hook after a test": `test.afterEach(() => process.exit(0));
      test("ends", async () => { make("cut-"); ${wait} });`,
    "in a hook after all tests": `test.afterAll(() => process.exit(0));
      test("ends", async () => { make("cut-"); ${wait} });`,
  };
  for (const [name, body] of Object.entries(ends)) {
    test(name, async () => {
      await playwright({ a: body }).ended;
      expect(folders()).toEqual({ left: ["cut"], emptied: [] });
    });
  }
});
