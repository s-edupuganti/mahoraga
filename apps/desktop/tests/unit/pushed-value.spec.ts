import { expect, test } from "@playwright/test";
import type { PiDesktopApi } from "../../contracts/ipc";
import { stoppedStep } from "../../src/features/conversation/stopped-screen-notice";

type Push = (callId: string | null) => void;

/** The preload's side: counts what the page asks and who listens. */
function standIn() {
  const listeners = new Set<Push>();
  const reads: ((callId: string | null) => void)[] = [];
  const api = {
    getStoppedScreenStep: () => new Promise<string | null>((resolve) => void reads.push(resolve)),
    onStoppedScreenStepChanged: (listener: Push) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as unknown as PiDesktopApi;
  Object.assign(globalThis, { window: { piApp: api } });
  return {
    listeners,
    reads,
    push: (callId: string | null) => listeners.forEach((listener) => listener(callId)),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test.afterEach(() => Reflect.deleteProperty(globalThis, "window"));

test("many notices of a stopped Freefall share one listener and one read", async () => {
  const main = standIn();
  const told = [0, 0, 0];
  const leave = told.map((_, index) => stoppedStep.subscribe(() => void (told[index]! += 1)));
  expect(main.listeners.size).toBe(1);
  expect(main.reads).toHaveLength(1);

  main.reads[0]?.("c1");
  await settle();
  expect(stoppedStep.current()).toBe("c1");
  expect(told).toEqual([1, 1, 1]);

  leave[0]?.();
  main.push("c2");
  expect(told).toEqual([1, 2, 2]);
  expect(stoppedStep.current()).toBe("c2");
  leave[1]?.();
  expect(main.listeners.size).toBe(1);
  leave[2]?.();
  expect(main.listeners.size).toBe(0);
  expect(stoppedStep.current()).toBeNull();
});

test("the next notice asks again, and a late answer never replaces newer news", async () => {
  const main = standIn();
  stoppedStep.subscribe(() => undefined)();
  const leave = stoppedStep.subscribe(() => undefined);
  expect(main.reads).toHaveLength(2);
  main.reads[0]?.("from before");
  await settle();
  expect(stoppedStep.current()).toBeNull();
  main.push("c2");
  main.reads[1]?.("c1");
  await settle();
  expect(stoppedStep.current()).toBe("c2");
  leave();
});
