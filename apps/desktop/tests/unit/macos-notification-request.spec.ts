import { expect, test } from "@playwright/test";
import type { DesktopNotificationPermissionStatus } from "../../contracts/ipc";
import { requestFromMacOs } from "../../electron/platform/macos-notification-request";

type Status = DesktopNotificationPermissionStatus | undefined;

async function request(answer: Status, statuses: readonly Status[] = []) {
  const did: string[] = [];
  const left = [...statuses];
  const status = await requestFromMacOs({
    ask: () => {
      did.push("ask");
      return Promise.resolve(answer);
    },
    connect: () => did.push("connect"),
    status: () => {
      did.push("status");
      return Promise.resolve(left.length > 1 ? left.shift() : left[0]);
    },
    pause: () => Promise.resolve(),
  });
  return { status, did };
}

test("when macOS refuses the helper, the app connects itself so that macOS asks", async () => {
  expect(await request("default", ["default", "default", "granted"])).toEqual({
    status: "granted",
    did: ["ask", "connect", "status", "status", "status"],
  });
});

test("a question nobody answers ends as undecided, and the app connected only once", async () => {
  const { status, did } = await request("default", ["default"]);
  expect(status).toBe("default");
  expect(did.filter((step) => step === "connect")).toHaveLength(1);
});

for (const decision of ["granted", "denied"] as const) {
  test(`a status that cannot be read for a moment does not end the wait for ${decision}`, async () => {
    expect(await request("default", [undefined, "unknown", "default", decision])).toEqual({
      status: decision,
      did: ["ask", "connect", "status", "status", "status", "status"],
    });
  });
}

test("a status that can never be read ends as undecided, so nothing asks a second time", async () => {
  const { status, did } = await request("default", [undefined]);
  expect(status).toBe("default");
  expect(did).toEqual(["ask", "connect", ...Array<string>(10).fill("status")]);
});

for (const answer of ["granted", "denied", "unknown", undefined] as const) {
  test(`an answer of ${answer ?? "nothing"} is final, and the app does not connect`, async () => {
    expect(await request(answer)).toEqual({ status: answer, did: ["ask"] });
  });
}
