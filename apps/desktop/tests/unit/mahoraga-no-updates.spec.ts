import { expect, test } from "@playwright/test";
import { initUpdateChecker } from "../../electron/platform/update-checker";

test("starting the update checker schedules no update request", () => {
  const { setTimeout, setInterval } = globalThis;
  const scheduledDelays: unknown[] = [];
  const record = (_run: unknown, delay?: number) => {
    scheduledDelays.push(delay);
    return 0;
  };
  let stop: () => void;
  try {
    Object.assign(globalThis, { setTimeout: record, setInterval: record });
    stop = initUpdateChecker();
  } finally {
    Object.assign(globalThis, { setTimeout, setInterval });
  }

  expect(scheduledDelays).toEqual([]);
  stop();
});
