import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { DesktopNotificationPermissionStatus } from "../../contracts/ipc";
import {
  requestFromMacOs,
  type RequestResult,
} from "../../electron/platform/macos-notification-request";

type Status = DesktopNotificationPermissionStatus | undefined;
const soon = (status: Status) => () => Promise.resolve(status);
const after = (ms: number, status: Status) => () =>
  new Promise<Status>((resolve) => setTimeout(() => resolve(status), ms));
const never = () => new Promise<Status>(() => undefined);
const broken = () => Promise.reject(new Error("the helper could not start"));

/** Runs on a clock the test moves. Each read of the status takes the next of `reads`; the last stays. */
async function request(
  answer: Status,
  reads: readonly (() => Promise<Status>)[] = [],
  closesAt = Number.POSITIVE_INFINITY,
) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const did: string[] = [];
    let read = 0;
    const closing = new AbortController();
    if (closesAt === 0) closing.abort();
    let done: { readonly status: RequestResult | undefined; readonly ms: number } | undefined;
    let ms = 0;
    const asking = requestFromMacOs({
      ask: () => {
        did.push("ask");
        return Promise.resolve(answer);
      },
      connect: () => did.push("connect"),
      look: () => {
        did.push("look");
        return (reads[Math.min(read++, reads.length - 1)] ?? never)();
      },
      pause: (length) => new Promise((resolve) => setTimeout(resolve, length)),
      closing: closing.signal,
    }).then((status) => (done = { status, ms }));
    for (; !done && ms <= 60_000; ms += 100) {
      await new Promise((resolve) => setImmediate(resolve));
      if (ms >= closesAt) closing.abort();
      mock.timers.tick(100);
    }
    await asking;
    return { ...done!, did };
  } finally {
    mock.timers.reset();
  }
}

test("when macOS refuses the helper, the app connects itself so that macOS asks", async () => {
  const { status, did } = await request("default", [
    soon("default"),
    soon("default"),
    soon("granted"),
  ]);
  expect(status).toBe("seen");
  expect(did).toEqual(["ask", "connect", "look", "look", "look"]);
});

for (const decision of ["granted", "denied"] as const) {
  test(`a status that cannot be read for a moment does not end the wait for ${decision}`, async () => {
    const reads = [soon(undefined), soon("unknown"), broken, soon("default"), soon(decision)];
    const { status, did } = await request("default", reads);
    expect(status).toBe("seen");
    expect(did.filter((step) => step === "look")).toHaveLength(reads.length);
  });
}

const UNDECIDED: readonly (readonly [string, readonly (() => Promise<Status>)[]])[] = [
  ["nobody answers", [soon("default")]],
  ["the status can never be read", [soon(undefined)]],
  ["every read takes the helper's five seconds", [after(5_000, "unknown")]],
  ["a read never comes back", [never]],
  ["the answer comes too late", [after(4_600, "granted")]],
];
for (const [when, reads] of UNDECIDED) {
  test(`when ${when}, it ends as undecided within about five seconds and asks once`, async () => {
    const { status, ms, did } = await request("default", reads);
    expect(status, "asking again would show nothing").toBe("asked");
    expect(ms).toBeGreaterThanOrEqual(4_900);
    expect(ms).toBeLessThanOrEqual(5_200);
    expect(did.filter((step) => step === "ask")).toHaveLength(1);
    expect(did.filter((step) => step === "connect")).toHaveLength(1);
  });
}

test("one last look begins as the wait ends, and nobody waits for it", async () => {
  const { status, ms, did } = await request("default", [never]);
  expect(status).toBe("asked");
  expect(ms).toBeLessThanOrEqual(5_200);
  expect(did, "the look that hangs, and the last one").toEqual(["ask", "connect", "look", "look"]);
});

test("once an answer was found, nothing looks again", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let looks = 0;
    const asking = requestFromMacOs({
      ask: () => Promise.resolve("default"),
      connect: () => undefined,
      look: () => {
        looks += 1;
        return Promise.resolve("granted");
      },
      pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      closing: new AbortController().signal,
    });
    for (let ms = 0; ms < 10_000; ms += 100) {
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(100);
    }
    expect(await asking).toBe("seen");
    expect(looks).toBe(1);
  } finally {
    mock.timers.reset();
  }
});

for (const [when, closesAt, done] of [
  ["the helper is still asking", 0, ["ask"]],
  ["it waits for the answer", 1_200, ["ask", "connect", "look", "look"]],
] as const)
  test(`when the app closes while ${when}, nothing new begins`, async () => {
    const { did } = await request("default", [soon("default")], closesAt);
    expect(did).toEqual(done);
  });

test("when the helper ends before the person answers, the question is open and is not put twice", async () => {
  const { status, did } = await request("unknown");
  expect(status).toBe("default");
  expect(did).toEqual(["ask"]);
});

for (const answer of ["granted", "denied", undefined] as const) {
  test(`an answer of ${answer ?? "nothing"} is final, and the app does not connect`, async () => {
    const { status, did } = await request(answer);
    expect(status).toBe(answer);
    expect(did).toEqual(["ask"]);
  });
}
