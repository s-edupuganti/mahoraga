import { EventEmitter } from "node:events";
import { expect, test } from "@playwright/test";
import { reopenCrashedPage } from "../../electron/windows/crashed-page";

const APP = "file:///app/index.html";

/** A window's page as Electron tells of it, on a clock the test moves. */
function open() {
  const contents = new EventEmitter();
  const state = { destroyed: false, leaving: false, clock: 1_000 };
  const opened: string[] = [];
  /** Fails each load that this opened, in their order. */
  const rejections: (() => Promise<void>)[] = [];
  const navigate = (url: string, how: object = {}) =>
    contents.emit("did-start-navigation", {
      url,
      isMainFrame: true,
      isSameDocument: false,
      ...how,
    });
  const page = reopenCrashedPage(
    Object.assign(contents, {
      isDestroyed: () => state.destroyed,
      loadURL: (url: string) => {
        opened.push(url);
        navigate(url);
        return new Promise((_resolve, reject) => {
          rejections.push(async () => {
            reject(new Error("the page went before it had loaded"));
            await Promise.resolve();
            await new Promise((resolve) => setImmediate(resolve));
          });
        });
      },
    }) as never,
    { url: APP, isLeaving: () => state.leaving, now: () => state.clock },
  );
  return {
    contents,
    state,
    opened,
    navigate,
    rejections,
    page: page.state,
    changes: (() => {
      const states: string[] = [];
      page.onChange((next) => states.push(next));
      return states;
    })(),
    crash: async (reason = "crashed") => {
      contents.emit("render-process-gone", {}, { reason, exitCode: 5 });
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const ONCE = `${APP}?crashed=once`;
const AGAIN = `${APP}?crashed=again`;

let errors: unknown[][] = [];
const { error } = console;
test.beforeEach(() => {
  errors = [];
  console.error = (...words: unknown[]) => errors.push(words);
});
test.afterEach(() => {
  console.error = error;
});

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
    const { opened, crash } = open();
    await crash(reason);
    expect(opened).toEqual([ONCE]);
  });

test("a second crash within a minute opens the sentence, and nothing after that", async () => {
  const { opened, crash, state } = open();
  await crash();
  state.clock += 59_999;
  await crash();
  await crash();
  state.clock += 600_000;
  await crash();
  expect(opened).toEqual([ONCE, AGAIN]);
});

test("a crash long after the last one is a first one", async () => {
  const { opened, crash, state } = open();
  await crash();
  state.clock += 60_000;
  await crash();
  expect(opened).toEqual([ONCE, ONCE]);
});

test("from the sentence a person opens the page, which then counts as the page again", async () => {
  const { opened, crash, navigate, state } = open();
  await crash();
  await crash();
  // The sentence's page tidies its address, and frames open their own. Neither opens the app.
  navigate(APP, { isSameDocument: true });
  navigate("pi-gui-extension://view/", { isMainFrame: false });
  await crash();
  expect(opened).toEqual([ONCE, AGAIN]);
  navigate(APP);
  await crash();
  expect(opened).toEqual([ONCE, AGAIN, AGAIN]);
  navigate(APP);
  state.clock += 60_000;
  await crash();
  expect(opened).toEqual([ONCE, AGAIN, AGAIN, ONCE]);
});

type Page = ReturnType<typeof open>;
const loaded = ({ contents }: Page) => contents.emit("did-finish-load");
const crashes = ({ crash }: Page) => crash();
const reloaded = ({ navigate }: Page) => navigate(APP);
const fails = ({ contents }: Page) =>
  contents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", APP, true);
const rejected = (load: number) => (page: Page) => page.rejections[load]!();
/** Electron rejects the load right before it tells of the crash that ended it. */
const crashesLoading = (load: number) => async (page: Page) => {
  const told = page.rejections[load]!();
  await Promise.resolve();
  await page.crash();
  await told;
};

// The table above PageState, row by row, and orders in which Electron can tell of the same thing.
for (const [what, steps, states] of [
  ["it loads, and is reloaded", [loaded, reloaded, loaded], []],
  ["it crashes and comes back", [loaded, crashes, loaded], ["returning", "app"]],
  ["it crashes while it loads for the first time", [crashes, loaded], ["returning", "app"]],
  ["it crashes again while it comes back", [crashes, crashes, loaded], ["returning", "sentence"]],
  [
    "its button is clicked",
    [crashes, crashes, loaded, reloaded, loaded],
    ["returning", "sentence", "returning", "app"],
  ],
  [
    "the page with the button crashes",
    [crashes, crashes, loaded, crashes],
    ["returning", "sentence", "nothing"],
  ],
  [
    "the page with the button crashes while it loads",
    [crashes, crashes, crashes],
    ["returning", "sentence", "nothing"],
  ],
  [
    "it is reloaded when nothing was left",
    [crashes, crashes, crashes, reloaded, loaded],
    ["returning", "sentence", "nothing", "returning", "app"],
  ],
  ["the load that brings it back is rejected", [crashes, rejected(0)], ["returning", "nothing"]],
  ["the load that brings it back fails", [crashes, fails, loaded], ["returning", "nothing"]],
  [
    "the page with the button is rejected",
    [crashes, crashes, rejected(1)],
    ["returning", "sentence", "nothing"],
  ],
  [
    "the page with the button is rejected, and is reloaded",
    [crashes, crashes, rejected(1), ({ navigate }) => navigate(AGAIN), loaded, reloaded, loaded],
    ["returning", "sentence", "nothing", "sentence", "returning", "app"],
  ],
  ["a reload fails", [loaded, reloaded, fails, loaded], ["nothing"]],
  [
    "it is reloaded after a load failed",
    [crashes, rejected(0), reloaded, loaded],
    ["returning", "nothing", "returning", "app"],
  ],
  [
    "a load is rejected after a newer one has loaded",
    [crashes, reloaded, loaded, rejected(0)],
    ["returning", "app"],
  ],
  [
    "a load is rejected while a newer one goes on",
    [crashes, reloaded, rejected(0), loaded],
    ["returning", "app"],
  ],
  [
    "it crashes while it comes back",
    [crashes, crashesLoading(0), loaded],
    ["returning", "sentence"],
  ],
  [
    "the page with the button crashes while it loads, and is reloaded",
    [crashes, crashesLoading(0), crashesLoading(1), reloaded, loaded],
    ["returning", "sentence", "nothing", "returning", "app"],
  ],
] as const satisfies readonly (readonly [string, readonly ((page: Page) => unknown)[], unknown])[])
  test(`what the window has when ${what}`, async () => {
    const page = open();
    for (const step of steps) await step(page);
    expect(page.changes).toEqual(states);
    expect(page.page()).toBe(states.at(-1) ?? "app");
  });

test("a load that was given up, and what a frame does, change nothing", () => {
  const { contents, navigate, changes } = open();
  contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", APP, true);
  contents.emit("did-fail-load", {}, -6, "ERR_FILE_NOT_FOUND", APP, false);
  navigate(AGAIN, { isMainFrame: false });
  navigate(AGAIN, { isSameDocument: true });
  expect(changes).toEqual([]);
});

test("a page that somebody reloads right after its crash is not opened twice", async () => {
  const { opened, crash, navigate, changes } = open();
  const crashed = crash();
  navigate(APP);
  await crashed;
  expect(opened).toEqual([]);
  expect(changes).toEqual(["returning"]);
});

for (const how of ["leaving", "destroyed"] as const)
  test(`nothing is opened in a window that is ${how}`, async () => {
    const { opened, crash, state } = open();
    // It can also start to close right after the crash.
    const crashed = crash();
    state[how] = true;
    await crashed;
    await crash();
    expect(opened).toEqual([]);
  });

test("a page that hangs is not a page that is gone", async () => {
  const { opened, contents } = open();
  contents.emit("unresponsive");
  await new Promise((resolve) => setImmediate(resolve));
  expect(opened).toEqual([]);
});

test("the page is opened after Electron has told everybody", () => {
  const { opened, contents } = open();
  contents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 5 });
  expect(opened).toEqual([]);
});
