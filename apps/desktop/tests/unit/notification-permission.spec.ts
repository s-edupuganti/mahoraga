import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { app } from "../helpers/electron-stand-in";
import type { DesktopNotificationPermissionStatus as Status } from "../../contracts/ipc";
import { requestFromMacOs } from "../../electron/platform/macos-notification-request";
import { NotificationPermissionService } from "../../electron/platform/notification-permission";

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The person answers while the app's own question is still waiting, and comes back to the app. */
async function answeredMeanwhile(options: {
  readonly answer: Status;
  /** What each read of the waiting question does. */
  readonly read: () => Promise<Status | undefined>;
  readonly ask: (service: NotificationPermissionService) => Promise<Status>;
}) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let known: Status = "default";
  let requests = 0;
  const service = new NotificationPermissionService(() => null, {
    read: () => Promise.resolve(known),
    request: async () => {
      requests += 1;
      const status = await requestFromMacOs({
        ask: () => Promise.resolve("default"),
        connect: () => undefined,
        status: options.read,
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      return status ?? "unknown";
    },
  });
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  try {
    let returned: Status | undefined;
    void options.ask(service).then(
      (status) => (returned = status),
      () => undefined,
    );
    for (let ms = 0; ms <= 6_000 && returned === undefined; ms += 100) {
      await turn();
      if (ms === 2_000) {
        known = options.answer;
        app.emit("activate");
      }
      mock.timers.tick(100);
    }
    await turn();
    return { returned, published, requests };
  } finally {
    service.dispose();
    mock.timers.reset();
  }
}

const WAITS = [
  ["between two reads", () => Promise.resolve("default" as const)],
  ["during a read that never comes back", () => new Promise<undefined>(() => undefined)],
] as const;
const ASKS = [
  ["the Settings button", (service: NotificationPermissionService) => service.requestPermission()],
  [
    "work in the background",
    (service: NotificationPermissionService) => service.ensurePermission(),
  ],
] as const;

for (const [when, read] of WAITS) {
  for (const [who, ask] of ASKS) {
    for (const answer of ["granted", "denied"] as const) {
      test(`${answer} is kept when the question asked by ${who} runs out ${when}`, async () => {
        const { returned, published, requests } = await answeredMeanwhile({ answer, read, ask });
        expect(returned).toBe(answer);
        expect(published.slice(published.indexOf(answer)), "nothing follows it").toEqual([answer]);
        expect(requests).toBe(1);
      });
    }
    test(`no answer to ${who} stays undecided ${when}, and is not asked again`, async () => {
      const { returned, published, requests } = await answeredMeanwhile({
        answer: "default",
        read,
        ask,
      });
      expect(returned).toBe("default");
      expect(published).toEqual(["default"]);
      expect(requests).toBe(1);
    });
  }
}

for (const answer of ["granted", "denied"] as const) {
  test(`an older look that ends last does not undo ${answer}`, async () => {
    const looks: ((status: Status) => void)[] = [];
    const service = new NotificationPermissionService(() => null, {
      read: () => new Promise((resolve) => looks.push(resolve)),
      request: () => Promise.resolve("unknown"),
    });
    const published: Status[] = [];
    service.subscribe((status) => published.push(status));
    const older = service.getCurrentStatus();
    const newer = service.getCurrentStatus();
    looks[1]?.(answer);
    expect(await newer).toBe(answer);
    looks[0]?.("default");
    expect(await older).toBe(answer);
    expect(published).toEqual([answer]);
    service.dispose();
  });
}
