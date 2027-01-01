import { expect, test } from "@playwright/test";
import { reopenCrashedPage, type AppPage } from "../../electron/windows/crashed-page";
import {
  everyOrder,
  nextTick,
  openStandInWindow,
  randomChoices,
  settleWindow,
  stepsOf,
} from "../helpers/stand-in-window";

const APP = "file:///app/index.html";
const ONCE = `${APP}?crashed=once`;
const AGAIN = `${APP}?crashed=again`;

/** A window with the app on its way, on a clock the test moves. */
function open() {
  const page = openStandInWindow(APP);
  const state = { leaving: false, clock: 1_000 };
  const {
    state: now,
    app,
    ready: readyApp,
    onChange,
  } = reopenCrashedPage(page.window, {
    url: APP,
    isLeaving: () => state.leaving,
    now: () => state.clock,
  });
  const changes: string[] = [];
  onChange((next) => changes.push(next));
  const opened: string[] = [];
  page.events.on("did-start-navigation", ({ url }: { url: string }) => {
    if (url !== APP) opened.push(url);
  });
  return { ...page, state, now, app, readyApp, changes, opened };
}

let errors: unknown[][] = [];
const { error } = console;
test.beforeEach(() => {
  errors = [];
  console.error = (...words: unknown[]) => errors.push(words);
});
test.afterEach(() => {
  console.error = error;
});

type Page = ReturnType<typeof open>;
const loads = (page: Page) => {
  page.commit();
  page.ready();
  page.finish();
};
const crashes = async (page: Page) => {
  page.crash();
  await nextTick();
};
const reloads = (page: Page) => page.start(APP);
const breaksOff = async (page: Page) => {
  page.commit();
  page.breakOff();
  await nextTick();
};
const fails = async (page: Page) => {
  page.fail();
  page.ready();
  page.finish();
  await nextTick();
};

for (const reason of [
  "crashed",
  "oom",
  "killed",
  "abnormal-exit",
  "clean-exit",
  "launch-failed",
  "integrity-failure",
])
  test(`a page that is gone (${reason}) is opened again, once`, async () => {
    const page = open();
    page.events.emit("render-process-gone", {}, { reason, exitCode: 5 });
    await nextTick();
    expect(page.opened).toEqual([ONCE]);
  });

test("a second crash within a minute opens the sentence, and nothing after that", async () => {
  const page = open();
  await crashes(page);
  page.state.clock += 59_999;
  await crashes(page);
  await crashes(page);
  page.state.clock += 600_000;
  await crashes(page);
  expect(page.opened).toEqual([ONCE, AGAIN]);
});

test("a crash long after the last one is a first one", async () => {
  const page = open();
  await crashes(page);
  page.state.clock += 60_000;
  await crashes(page);
  expect(page.opened).toEqual([ONCE, ONCE]);
});

test("from the sentence a person opens the page, which then counts as the page again", async () => {
  const page = open();
  await crashes(page);
  await crashes(page);
  loads(page);
  // The sentence's page tidies its address, and frames open their own. Neither opens the app.
  for (const how of [
    { isMainFrame: true, isSameDocument: true },
    { isMainFrame: false, isSameDocument: false },
  ])
    page.events.emit("did-start-navigation", { url: APP, ...how });
  await crashes(page);
  expect(page.opened).toEqual([ONCE, AGAIN]);
  reloads(page);
  await crashes(page);
  expect(page.opened).toEqual([ONCE, AGAIN, AGAIN]);
  reloads(page);
  page.state.clock += 60_000;
  await crashes(page);
  expect(page.opened).toEqual([ONCE, AGAIN, AGAIN, ONCE]);
});

// The table above PageState, row by row, and orders in which Electron tells of the same thing.
for (const [what, steps, states] of [
  ["it loads, and is reloaded", [loads, reloads, loads], ["app", "returning", "app"]],
  ["it crashes and comes back", [loads, crashes, loads], ["app", "returning", "app"]],
  ["it crashes while it loads for the first time", [crashes, loads], ["app"]],
  [
    "it crashes again while it comes back",
    [loads, crashes, ({ commit }) => commit(), crashes, loads],
    ["app", "returning", "sentence"],
  ],
  [
    "its button is clicked",
    [crashes, crashes, loads, reloads, loads],
    ["sentence", "returning", "app"],
  ],
  [
    "its button is clicked, and the load is given up",
    [crashes, crashes, loads, reloads, ({ giveUp }) => giveUp()],
    ["sentence"],
  ],
  [
    "the page with the button crashes",
    [crashes, crashes, loads, crashes],
    ["sentence", "returning", "nothing"],
  ],
  [
    "the page with the button crashes while it loads",
    [crashes, crashes, ({ commit }) => commit(), crashes],
    ["nothing"],
  ],
  [
    "it is reloaded when nothing was left",
    [crashes, crashes, loads, crashes, reloads, loads],
    ["sentence", "returning", "nothing", "returning", "app"],
  ],
  ["the load that brings it back fails", [crashes, fails], ["nothing"]],
  [
    "the load that brings it back ends without a page",
    [crashes, ({ giveUp }) => giveUp()],
    ["nothing"],
  ],
  [
    "the page with the button does not load, and is reloaded",
    [crashes, crashes, fails, ({ start }) => start(AGAIN), loads, reloads, loads],
    ["nothing", "returning", "sentence", "returning", "app"],
  ],
  ["the first load fails", [fails], ["nothing"]],
  ["a reload fails", [loads, reloads, fails], ["app", "returning", "nothing"]],
  ["a reload is given up", [loads, reloads, ({ giveUp }) => giveUp()], ["app"]],
  [
    "the page of a reload breaks off halfway, and is reloaded",
    [loads, reloads, breaksOff, reloads, loads],
    ["app", "returning", "nothing", "returning", "app"],
  ],
  [
    "it is reloaded after a load failed",
    [crashes, fails, reloads, loads],
    ["nothing", "returning", "app"],
  ],
  [
    "a load fails while a newer one goes on",
    [
      crashes,
      reloads,
      async (page) => {
        page.failOlder();
        page.ready();
        page.finish();
        await nextTick();
      },
      loads,
    ],
    ["app"],
  ],
  [
    "a load of the same address fails while a newer one goes on",
    [
      loads,
      reloads,
      reloads,
      ({ failOlder }) => failOlder(),
      nextTick,
      ({ ready, finish }) => (ready(), finish()),
      loads,
    ],
    ["app", "returning", "app"],
  ],
  [
    "a page of the same address breaks off, which is told after a newer one took its place",
    [
      loads,
      reloads,
      reloads,
      ({ commitOlder, commit }) => (commitOlder(), commit()),
      ({ breakOffReplaced }) => breakOffReplaced(),
      nextTick,
      ({ ready, finish }) => (ready(), finish()),
    ],
    ["app", "returning", "app"],
  ],
  [
    "the same is told once the newer one is ready",
    [
      crashes,
      reloads,
      ({ commitOlder, commit, ready }) => (commitOlder(), commit(), ready()),
      ({ breakOffReplaced }) => breakOffReplaced(),
      ({ finish }) => finish(),
    ],
    ["app"],
  ],
  [
    "the failure of an older load is told after a newer one has loaded",
    [
      crashes,
      reloads,
      loads,
      nextTick,
      ({ events }) => events.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", ONCE, true),
    ],
    ["app"],
  ],
] as const satisfies readonly (readonly [string, readonly ((page: Page) => unknown)[], unknown])[])
  test(`what the window has when ${what}`, async () => {
    const page = open();
    for (const step of steps) await step(page);
    await nextTick();
    expect(page.changes).toEqual(states);
    expect(page.now()).toBe(states.at(-1));
    expect(page.app()).toBe(page.readyApp());
    expect(page.app() !== undefined).toBe(page.now() === "app");
  });

test("the app is there before its pictures are", async () => {
  const page = open();
  await crashes(page);
  page.commit();
  page.ready();
  expect(page.changes).toEqual(["app"]);
});

test("a page is ready when its own scripts have run, not those of the page before", async () => {
  const page = open();
  loads(page);
  reloads(page);
  // Until the next one takes its place, the page before is the one a person sees.
  expect(page.readyApp()).toBe(page.app());
  reloads(page);
  page.commitOlder();
  page.commit();
  page.readyReplaced();
  expect(page.now()).toBe("returning");
  expect(page.app()?.isThere()).toBe(true);
  expect(page.readyApp()).toBeUndefined();
  page.ready();
  expect(page.readyApp()).toBe(page.app());
  expect(page.changes).toEqual(["app", "returning", "app"]);
});

test("the page with the button does not count as the app when it finishes after the click", async () => {
  const page = open();
  await crashes(page);
  await crashes(page);
  page.commit();
  reloads(page);
  page.ready();
  page.finish();
  await nextTick();
  expect(page.now()).toBe("sentence");
  expect(page.app()).toBeUndefined();
  loads(page);
  expect(page.now()).toBe("app");
});

test("a window has nothing when the load that brings it back is refused before it begins", async () => {
  const page = open();
  loads(page);
  page.contents.loadURL = () => Promise.reject(new Error("ERR_INVALID_URL"));
  await crashes(page);
  await nextTick();
  expect(page.changes).toEqual(["app", "returning", "nothing"]);
});

test("a load that was given up, and what a frame does, change nothing", async () => {
  const page = open();
  loads(page);
  const app = page.app();
  page.events.emit("did-fail-load", {}, -3, "ERR_ABORTED", APP, true);
  page.events.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", APP, false);
  for (const how of [
    { isMainFrame: false, isSameDocument: false },
    { isMainFrame: true, isSameDocument: true },
  ])
    page.events.emit("did-start-navigation", { url: AGAIN, ...how });
  await nextTick();
  expect(page.changes).toEqual(["app"]);
  expect(page.readyApp()).toBe(app);
});

test("a page that somebody reloads right after its crash is not opened twice", async () => {
  const page = open();
  loads(page);
  page.crash();
  reloads(page);
  await nextTick();
  expect(page.opened).toEqual([]);
  expect(page.changes).toEqual(["app", "returning"]);
});

test("nothing is opened while the app quits", async () => {
  const page = open();
  loads(page);
  // It can also start to quit right after the crash.
  page.crash();
  page.state.leaving = true;
  await nextTick();
  await crashes(page);
  expect(page.opened).toEqual([]);
  expect(page.changes).toEqual(["app", "returning"]);
});

test("a window that closes is not opened again and has nothing more to tell", async () => {
  // Its contents live on for a moment, so each step can still be told of.
  for (const last of [
    "before the crash",
    "after the crash",
    "the rejection",
    "the moment after it",
  ] as const) {
    const page = open();
    loads(page);
    if (last === "before the crash") {
      page.close();
      page.crash();
    } else if (last === "after the crash") {
      page.crash();
      page.close();
    } else {
      await crashes(page);
      page.fail();
      page.ready();
      if (last === "the rejection") page.close();
      page.finish();
      if (last === "the moment after it") {
        await Promise.resolve();
        page.close();
      }
    }
    const before = [...page.changes];
    await nextTick();
    page.destroyContents();
    await nextTick();
    expect([last, page.changes, page.opened.length]).toEqual([
      last,
      before,
      last.endsWith("crash") ? 0 : 1,
    ]);
    expect(before).toEqual(last === "before the crash" ? ["app"] : ["app", "returning"]);
  }
});

test("a page that hangs is not a page that is gone", async () => {
  const page = open();
  page.events.emit("unresponsive");
  await nextTick();
  expect(page.opened).toEqual([]);
});

test("the page is opened after Electron has told everybody", () => {
  const page = open();
  page.crash();
  expect(page.opened).toEqual([]);
});

test("each page is another one, and what comes late for one before it stays unsent", async () => {
  const page = open();
  expect(page.app()).toBeUndefined();
  loads(page);
  const first = page.app()!;
  first.send("a", 1);
  reloads(page);
  // The page before is there until the next one takes its place.
  first.send("a", 2);
  page.commit();
  const second = page.app()!;
  first.send("a", 3);
  second.send("a", 4);
  page.crash();
  second.send("a", 5);
  await nextTick();
  loads(page);
  second.send("a", 6);
  page.app()!.send("a", 7);
  page.close();
  expect([first, second].map((each) => each.isThere())).toEqual([false, false]);
  expect(page.app()).toBeUndefined();
  expect(page.sent.map(({ value }) => value)).toEqual([1, 2, 4, 7]);
});

/**
 * Takes a window through some steps, and holds what the class says against what is in the window:
 * at each change, and once everything has arrived.
 */
async function follow(choose: (count: number) => number, length: number): Promise<void> {
  const page = open();
  const told: string[] = [];
  const pages: AppPage[] = [];
  let wrong = "";
  page.events.prependListener("render-process-gone", () => told.push("(gone)"));
  const check = (what: string, ok: boolean) => {
    if (!ok) wrong ||= what;
  };
  const onlyTheNewestIsThere = () => {
    const app = page.app();
    if (app && !pages.includes(app)) pages.push(app);
    check("an app that is not there", (app !== undefined) <= (page.here()?.kind === "app"));
    check(
      "two pages at once",
      pages.every((each) => each === app || !each.isThere()),
    );
  };
  let closedAt: number | undefined;
  for (let step = 0; step < length; step += 1) {
    const steps = [...stepsOf(page, APP), ["tick", nextTick] as [string, () => unknown]];
    const [name, take] = steps[choose(steps.length)]!;
    told.push(name);
    const before = page.changes.length;
    await take();
    for (const change of page.changes.slice(before)) {
      told.push(`=${change}`);
      if (change === "nothing")
        check("nothing too early", page.shows() === "nothing" && !page.isLoading());
    }
    // At every moment, and not only in the end: the app counts exactly while it runs, and a window
    // counts as empty only while nothing is on its way.
    if (!page.is.closed) {
      const what = `${page.now()} while the app ${page.runsApp() ? "runs" : "does not run"}`;
      check(what, (page.now() === "app") === page.runsApp());
      check("nothing while a page is on its way", page.now() !== "nothing" || !page.isLoading());
    }
    if (page.is.closed) closedAt ??= page.changes.length;
    onlyTheNewestIsThere();
  }
  await settleWindow(page);
  onlyTheNewestIsThere();
  if (page.is.closed) check("a change after the window closed", page.changes.length === closedAt);
  else {
    check(`${page.now()} at the end`, page.now() === page.shows());
    check("no app at the end", (page.app() !== undefined) === (page.shows() === "app"));
  }
  if (wrong) throw new Error(`${wrong}: ${told.join(", ")}`);
}

test("what it says is true in every order of five steps", async () => {
  test.setTimeout(120_000);
  const runs = await everyOrder((choose) => follow(choose, 5));
  expect(runs).toBeGreaterThan(5_000);
});

test("what it says is true in long random orders", async () => {
  test.setTimeout(120_000);
  for (let seed = 1; seed <= 3_000; seed += 1) await follow(randomChoices(seed), 16);
});
