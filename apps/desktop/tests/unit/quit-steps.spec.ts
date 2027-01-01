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
  const { log, step, within } = setUp();
  let told = 0;
  const work = async () => {
    await step("drafts", () => undefined);
    await Promise.all([step("state", never), step("extensions", never), step("shells", () => 1)]);
  };
  await within(20, work(), () => (told += 1));
  expect(log).toEqual(["app.quit-late state,extensions"]);
  expect(told).toBe(1);
});

test("what ends in time is not called late", async () => {
  const { log, step, within } = setUp();
  const limit = 200;
  await within(
    limit,
    step("leases", () => undefined),
  );
  await new Promise((resolve) => setTimeout(resolve, limit * 2));
  expect(log).toEqual([]);
});
