import { EventEmitter } from "node:events";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { scheduleTaskWake } from "../../electron/scheduled-tasks/scheduled-task-timer";

// Relative time advances with tick. The wall clock can jump independently of it.
function clock(withMonitor = true) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  mock.method(Date, "now", () => now);
  const power = new EventEmitter();
  const calls: number[] = [];
  const at = new Date(3_600_000).toISOString();
  const wake = scheduleTaskWake(at, withMonitor ? power : undefined, () => calls.push(now));
  const moveTo = (time: number) => {
    now = time;
  };
  return { power, calls, wake, moveTo };
}

test.afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

test("a task missed during sleep fires on resume and never again", () => {
  const { power, calls, moveTo } = clock();
  moveTo(7_200_000);
  power.emit("resume");
  expect(calls).toEqual([7_200_000]);
  power.emit("resume");
  mock.timers.tick(3_600_000);
  expect(calls).toHaveLength(1);
});

test("resume uses the remaining wall time and replaces the old timer", () => {
  const { power, calls, moveTo } = clock();
  moveTo(3_599_000);
  power.emit("resume");
  mock.timers.tick(999);
  expect(calls).toEqual([]);
  moveTo(3_600_000);
  mock.timers.tick(1);
  expect(calls).toEqual([3_600_000]);
  expect(power.listenerCount("resume")).toBe(0);
});

test("a clock jump is noticed within a minute even without a power monitor", () => {
  const { calls, moveTo } = clock(false);
  moveTo(7_200_000);
  mock.timers.tick(60_000);
  expect(calls).toEqual([7_200_000]);
});

test("a clock set back cannot start a task early", () => {
  const { power, calls, moveTo } = clock();
  moveTo(3_599_000);
  power.emit("resume");
  moveTo(3_598_000);
  mock.timers.tick(1_000);
  expect(calls).toEqual([]);
  moveTo(3_600_000);
  mock.timers.tick(2_000);
  expect(calls).toEqual([3_600_000]);
});

test("cancelling a wake removes both ways of starting it", () => {
  const { power, calls, wake, moveTo } = clock();
  wake.cancel();
  expect(power.listenerCount("resume")).toBe(0);
  moveTo(7_200_000);
  power.emit("resume");
  mock.timers.tick(3_600_000);
  expect(calls).toEqual([]);
});
