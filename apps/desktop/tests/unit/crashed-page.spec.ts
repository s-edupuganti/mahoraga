import { EventEmitter } from "node:events";
import { expect, test } from "@playwright/test";
import { reopenCrashedPage } from "../../electron/windows/crashed-page";

const APP = "file:///app/index.html";

/** A window's page as Electron tells of it, on a clock the test moves. */
function open() {
  const contents = new EventEmitter();
  const state = { destroyed: false, leaving: false, clock: 1_000 };
  const opened: string[] = [];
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
        return Promise.reject(new Error("the page went before it had loaded"));
      },
    }) as never,
    { url: APP, isLeaving: () => state.leaving, now: () => state.clock },
  );
  return {
    contents,
    state,
    opened,
    navigate,
    shows: page.shows,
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
    expect(errors).toHaveLength(1);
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

test("it tells a page that comes back from one that does not", async () => {
  const { crash, navigate, shows } = open();
  expect(shows()).toBe("app");
  await crash();
  expect(shows()).toBe("app");
  await crash();
  expect(shows()).toBe("sentence");
  navigate(APP, { isSameDocument: true });
  navigate("pi-gui-extension://view/", { isMainFrame: false });
  expect(shows()).toBe("sentence");
  await crash();
  expect(shows()).toBe("nothing");
  // View > Reload.
  navigate(APP);
  expect(shows()).toBe("app");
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
