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
async function request(answer: Status, reads: readonly (() => Promise<Status>)[] = []) {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const did: string[] = [];
    let read = 0;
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
    }).then((status) => (done = { status, ms }));
    for (; !done && ms <= 60_000; ms += 100) {
      await new Promise((resolve) => setImmediate(resolve));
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
    expect(status).toBe("default");
    expect(ms).toBeGreaterThanOrEqual(4_900);
    expect(ms).toBeLessThanOrEqual(5_200);
    expect(did.filter((step) => step === "ask")).toHaveLength(1);
    expect(did.filter((step) => step === "connect")).toHaveLength(1);
  });
}

for (const answer of ["granted", "denied", "unknown", undefined] as const) {
  test(`an answer of ${answer ?? "nothing"} is final, and the app does not connect`, async () => {
    const { status, did } = await request(answer);
    expect(status).toBe(answer);
    expect(did).toEqual(["ask"]);
  });
}
