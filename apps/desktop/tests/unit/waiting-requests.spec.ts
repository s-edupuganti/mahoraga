import { expect, test } from "@playwright/test";
import { WaitingRequests } from "../../electron/ipc/waiting-requests";
import { SerializedActionQueue } from "../../electron/windows/action-queue";

/** Requests of three pages behind something that goes on until `finish`. */
function behindSomething() {
  const queue = new SerializedActionQueue();
  const waiting = new WaitingRequests();
  const done: string[] = [];
  let finish = () => {};
  const isOver = new Promise<void>((resolve) => (finish = resolve));
  queue.run(() => isOver).catch(() => undefined);
  const gone = new Set<string>();
  const ask = (page: number, name: string, action = () => Promise.resolve(name)) =>
    waiting.add(
      page,
      () => !gone.has(name),
      (begin) =>
        queue.run(() => {
          begin();
          done.push(name);
          return action();
        }),
    );
  return { waiting, done, gone, ask, finish };
}

test("what is taken back ends at once and is never done, and the others go on", async () => {
  const { waiting, done, ask, finish } = behindSomething();
  const [first, second, third] = [ask(1, "first"), ask(2, "second"), ask(3, "third")];
  expect(waiting.takeBack(2)).toBe(true);
  // While the one before still goes on.
  expect(await second).toBeNull();
  expect(waiting.takeBack(2)).toBe(false);
  finish();
  expect(await first).toBe("first");
  expect(await third).toBe("third");
  expect(done).toEqual(["first", "third"]);
});

test("what has begun cannot be taken back", async () => {
  const { waiting, done, ask, finish } = behindSomething();
  let end = (_made: string) => {};
  const made = new Promise<string>((resolve) => (end = resolve));
  const first = ask(1, "first", () => made);
  finish();
  await expect.poll(() => done).toEqual(["first"]);
  expect(waiting.takeBack(1)).toBe(false);
  end("made");
  expect(await first).toBe("made");
});

test("a page can ask again after it took something back, and hears of a failure", async () => {
  const { waiting, done, ask, finish } = behindSomething();
  const first = ask(1, "first");
  waiting.takeBack(1);
  const again = ask(1, "again", () => Promise.reject(new Error("No room")));
  finish();
  expect(await first).toBeNull();
  await expect(again).rejects.toThrow("No room");
  expect(done).toEqual(["again"]);
});

test("the newest of a page is taken back first, and then the one before it", async () => {
  const { waiting, done, ask, finish } = behindSomething();
  const [first, second, third] = [ask(1, "first"), ask(1, "second"), ask(1, "third")];
  expect(waiting.takeBack(1)).toBe(true);
  expect(await third).toBeNull();
  expect(waiting.takeBack(1)).toBe(true);
  expect(await second).toBeNull();
  finish();
  expect(await first).toBe("first");
  expect(waiting.takeBack(1)).toBe(false);
  expect(done).toEqual(["first"]);
});

test("what asked and is gone when its turn comes is not done, and the next one is", async () => {
  const { waiting, done, gone, ask, finish } = behindSomething();
  const [first, second] = [ask(1, "first"), ask(1, "second")];
  gone.add("first");
  finish();
  expect(await first).toBeNull();
  expect(await second).toBe("second");
  expect(waiting.takeBack(1)).toBe(false);
  expect(done).toEqual(["second"]);
});
