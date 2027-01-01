import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { createQuitSteps } from "../../electron/platform/quit-steps";

const never = () => new Promise<void>(() => {});

function setUp() {
  const log: string[] = [];
  const steps = createQuitSteps((event, fields = {}) => {
    log.push([event, fields.step].join(" "));
  });
  return { log, ...steps };
}

test("a step that fails is written down, and the next ones are done", async () => {
  const { log, step } = setUp();
  const done: string[] = [];
  await step("drafts", () => {
    throw new Error("at once");
  });
  await step("messages", () => Promise.reject(new Error("later")));
  await step("state", async () => void done.push("state"));
  expect(done).toEqual(["state"]);
  expect(log).toEqual(["app.error drafts", "app.error messages"]);
});

test("what does not end is named, and nothing waits for it after its limit", async () => {
  const { log, step, within, notDone } = setUp();
  const work = async () => {
    await step("drafts", () => undefined);
    await Promise.all([step("state", never), step("extensions", never), step("shells", () => 1)]);
  };
  expect(await within(20, work())).toBe(false);
  expect(log).toEqual(["app.quit-late state,extensions"]);
  expect(notDone(["drafts", "state", "shells"])).toEqual(["state"]);
});

test("a step that failed, was late or never began does not count as done", async () => {
  const { log, step, notDone } = setUp();
  await step("drafts", () => Promise.reject(new Error("no")));
  await step("runs", never, 20);
  await step("messages", () => undefined, 60_000);
  expect(log).toEqual(["app.error drafts", "app.quit-late runs"]);
  expect(notDone(["drafts", "messages", "runs", "state"])).toEqual(["drafts", "runs", "state"]);
});

test("what comes to its end after the limit for all, and before it is asked, is done", async () => {
  const { step, within, notDone } = setUp();
  let finish!: () => void;
  const late = new Promise<void>((resolve) => (finish = resolve));
  const saving = step("state", () => late);
  expect(await within(20, saving)).toBe(false);
  expect(notDone(["state"])).toEqual(["state"]);
  finish();
  await saving;
  expect(notDone(["state"])).toEqual([]);
});

test("nothing secret of an error reaches what the app prints", async () => {
  const printed = mock.method(console, "error", () => {});
  try {
    const { step } = setUp();
    await step("state", () => Promise.reject(new Error("refused: token=abc-secret-of-the-test")));
    const said = printed.mock.calls.flatMap((call) => call.arguments).join(" ");
    expect(said).toContain("state failed");
    expect(said).not.toContain("abc-secret");
  } finally {
    printed.mock.restore();
  }
});

test("what ends in time is not called late", async () => {
  const { log, step } = setUp();
  const limit = 200;
  await step("leases", () => undefined, limit);
  await new Promise((resolve) => setTimeout(resolve, limit * 2));
  expect(log).toEqual([]);
});
