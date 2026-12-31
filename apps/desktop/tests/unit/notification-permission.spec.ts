import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import type { BrowserWindow } from "electron";
import { app, connections } from "../helpers/electron-stand-in";
import type { DesktopNotificationPermissionStatus as Status } from "../../contracts/ipc";
import { requestFromMacOs } from "../../electron/platform/macos-notification-request";
import {
  NotificationPermissionService,
  readNotificationPermissionStatus,
} from "../../electron/platform/notification-permission";

const turn = () => new Promise((resolve) => setImmediate(resolve));

/** The person answers while the app's own question is still waiting, and comes back to the app. */
async function answeredMeanwhile(options: {
  readonly answer: Status;
  readonly afterMs: number;
  /** What each look of the waiting question does. */
  readonly read: (truth: Status) => Promise<Status | undefined>;
  readonly ask: (service: NotificationPermissionService) => Promise<Status>;
}) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let known: Status = "default";
  let requests = 0;
  const service = new NotificationPermissionService(() => null, {
    read: () => Promise.resolve(known),
    request: async (_, look, closing) => {
      requests += 1;
      const status = await requestFromMacOs({
        ask: () => Promise.resolve("default"),
        connect: () => undefined,
        look: () => look(() => options.read(known)),
        pause: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        closing,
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
      if (ms === options.afterMs) {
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
  ["between two looks", 4_800, (truth: Status) => Promise.resolve(truth)],
  ["during a look that never comes back", 2_000, () => new Promise<undefined>(() => undefined)],
] as const;
const ASKS = [
  ["the Settings button", (service: NotificationPermissionService) => service.requestPermission()],
  [
    "work in the background",
    (service: NotificationPermissionService) => service.ensurePermission(),
  ],
] as const;

for (const [when, afterMs, read] of WAITS) {
  for (const [who, ask] of ASKS) {
    for (const answer of ["granted", "denied"] as const) {
      test(`${answer} is kept when the question asked by ${who} runs out ${when}`, async () => {
        const { returned, published, requests } = await answeredMeanwhile({
          answer,
          afterMs,
          read,
          ask,
        });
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
      expect(returned, "asking again would show nothing").toBe("asked");
      expect(published.filter((status) => status !== "default")).toEqual(["asked"]);
      expect(requests).toBe(1);
    });
  }
}

for (const [who, ask] of ASKS) {
  for (const answer of ["granted", "denied"] as const) {
    test(`${answer} still counts when that look ends after the question of ${who} ran out`, async () => {
      const looks: ((status: Status) => void)[] = [];
      let runOut: (status: Status) => void = () => undefined;
      let requests = 0;
      const service = new NotificationPermissionService(() => null, {
        read: () => new Promise((resolve) => looks.push(resolve)),
        request: () => {
          requests += 1;
          return new Promise((resolve) => (runOut = resolve));
        },
      });
      const published: Status[] = [];
      service.subscribe((status) => published.push(status));
      const asked = ask(service);
      if (who === "work in the background") {
        looks.shift()?.("default");
        await turn();
      }
      app.emit("activate");
      runOut("default");
      expect(await asked, "the question itself ends on time").toBe("default");
      looks[0]?.(answer);
      await turn();
      expect(published.at(-1)).toBe(answer);
      expect(requests).toBe(1);
      service.dispose();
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

test("what the question itself learns last beats a look that ended before it", async () => {
  let answer: (status: Status) => void = () => undefined;
  const service = new NotificationPermissionService(() => null, {
    read: () => Promise.resolve("denied"),
    request: () => new Promise((resolve) => (answer = resolve)),
  });
  const asked = service.requestPermission();
  expect(await service.getCurrentStatus()).toBe("denied");
  answer("granted");
  expect(await asked).toBe("granted");
  service.dispose();
});

for (const answer of ["granted", "denied"] as const) {
  test(`a look that cannot be read takes nothing away from ${answer}, and a real change still counts`, async () => {
    let truth: Status = answer;
    let runOut: (status: Status) => void = () => undefined;
    let requests = 0;
    const service = new NotificationPermissionService(() => null, {
      read: () => Promise.resolve(truth),
      request: () => {
        requests += 1;
        return new Promise((resolve) => (runOut = resolve));
      },
    });
    const published: Status[] = [];
    service.subscribe((status) => published.push(status));
    const asked = service.requestPermission();
    expect(await service.getCurrentStatus()).toBe(answer);
    truth = "unknown";
    expect(await service.getCurrentStatus()).toBe(answer);
    runOut("unknown");
    expect(await asked).toBe(answer);
    expect(published).toEqual([answer]);
    truth = "default";
    expect(await service.getCurrentStatus()).toBe("default");
    expect(published).toEqual([answer, "default"]);
    expect(requests).toBe(1);
    service.dispose();
  });
}

test("a status that cannot be read does not hide that nothing was decided", async () => {
  let truth: Status = "default";
  const service = new NotificationPermissionService(() => null, {
    read: () => Promise.resolve(truth),
    request: () => Promise.resolve("unknown"),
  });
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  await service.getCurrentStatus();
  truth = "unknown";
  expect(await service.getCurrentStatus()).toBe("default");
  expect(await service.requestPermission()).toBe("default");
  expect(published).toEqual(["default"]);
  service.dispose();
});

for (const answer of ["default", "granted", "denied"] as const) {
  for (const last of ["readable", "unreadable"] as const) {
    test(`with nothing known yet, a newer look that cannot be read does not hide ${answer}, ${last} look last`, async () => {
      const looks: ((status: Status) => void)[] = [];
      const service = new NotificationPermissionService(() => null, {
        read: () => new Promise((resolve) => looks.push(resolve)),
        request: () => Promise.reject(new Error("nobody asked")),
      });
      const published: Status[] = [];
      service.subscribe((status) => published.push(status));
      const older = service.getCurrentStatus();
      const newer = service.getCurrentStatus();
      const ends = [() => looks[1]?.("unknown"), () => looks[0]?.(answer)];
      if (last === "unreadable") ends.reverse();
      for (const end of ends) {
        end();
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await older).toBe(answer);
      expect(await newer).toBe(last === "unreadable" ? answer : "unknown");
      expect(published).toEqual([answer]);

      const changed = answer === "granted" ? "denied" : "granted";
      const change = service.getCurrentStatus();
      looks[2]?.(changed);
      expect(await change).toBe(changed);
      expect(published).toEqual([answer, changed]);
      service.dispose();
    });
  }
}

/** The real request for a Mac that refuses the helper, whose own looks end when the test says so. */
function fallback() {
  const looks: Record<"activation" | "poll", ((status: Status) => void)[]> = {
    activation: [],
    poll: [],
  };
  const pauses: (() => void)[] = [];
  let asked = 0;
  const service = new NotificationPermissionService(() => null, {
    read: () => new Promise((resolve) => looks.activation.push(resolve)),
    request: async (_, look, closing) =>
      (await requestFromMacOs({
        ask: () => {
          asked += 1;
          return Promise.resolve("default");
        },
        connect: () => undefined,
        look: () => look(() => new Promise((resolve) => looks.poll.push(resolve))),
        // The first pause is the one for the whole wait.
        pause: () => new Promise((resolve) => pauses.push(resolve)),
        closing,
      })) ?? "unknown",
  });
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  return {
    service,
    published,
    asked: () => asked,
    poll: async () => {
      await turn();
      pauses.at(-1)?.();
      await turn();
      return looks.poll.at(-1)!;
    },
    /** Ends the whole wait, and gives the last look that begins with it. */
    runOut: async () => {
      await turn();
      const before = looks.poll.length;
      pauses[0]?.();
      await turn();
      expect(looks.poll.length, "one last look").toBe(before + 1);
      return looks.poll.at(-1)!;
    },
    activate: () => {
      const status = service.getCurrentStatus();
      return { status, end: looks.activation.at(-1)! };
    },
  };
}

for (const [older, newer] of [
  ["granted", "denied"],
  ["denied", "granted"],
] as const) {
  test(`the question's own older look at ${older} does not undo the newer ${newer}`, async () => {
    const { service, published, asked, poll, activate } = fallback();
    const question = service.requestPermission();
    const endPoll = await poll();
    const activation = activate();
    activation.end(newer);
    expect(await activation.status).toBe(newer);
    endPoll(older);
    expect(await question).toBe(newer);
    expect(published).toEqual([newer]);
    expect(asked()).toBe(1);
    service.dispose();
  });

  for (const last of ["the look before it", "the question's own look"] as const) {
    test(`the question's own newer look at ${newer} counts after ${older}, ${last} ending last`, async () => {
      const { service, published, asked, poll, activate } = fallback();
      const question = service.requestPermission();
      await new Promise((resolve) => setImmediate(resolve));
      const activation = activate();
      const endPoll = await poll();
      const ends = [() => activation.end(older), () => endPoll(newer)];
      if (last === "the look before it") ends.reverse();
      for (const end of ends) {
        end();
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(await question).toBe(newer);
      expect(published).toEqual(last === "the look before it" ? [newer] : [older, newer]);
      expect(asked()).toBe(1);
      service.dispose();
    });
  }
}

for (const answer of ["granted", "denied"] as const) {
  for (const last of ["found nothing", "never came back"] as const) {
    test(`${answer} just before the end is found though nobody comes back to the app and the look before ${last}`, async () => {
      const { service, published, asked, poll, runOut } = fallback();
      const question = service.requestPermission();
      const endPoll = await poll();
      if (last === "found nothing") endPoll("default");
      const endLast = await runOut();
      expect(await question, "the question does not wait for the last look").toBe("asked");
      const before = last === "found nothing" ? ["default", "asked"] : ["asked"];
      endLast(answer);
      await turn();
      expect(published).toEqual([...before, answer]);
      endPoll("default");
      await turn();
      expect(published).toEqual([...before, answer]);
      expect(asked()).toBe(1);
      service.dispose();
    });
  }
}

for (const [first, stale] of [
  ["denied", "granted"],
  ["granted", "denied"],
  ["granted", "granted"],
] as const) {
  test(`after ${first} was reset, an older look that ends with ${stale} brings nothing back`, async () => {
    const looks: ((status: Status) => void)[] = [];
    const service = new NotificationPermissionService(() => null, {
      read: () => new Promise((resolve) => looks.push(resolve)),
      request: () => Promise.reject(new Error("nobody asked")),
    });
    const published: Status[] = [];
    service.subscribe((status) => published.push(status));
    const look = () => ({ status: service.getCurrentStatus(), end: looks.at(-1)! });
    const beforeAnswer = look();
    const answered = look();
    const beforeReset = look();
    answered.end(first);
    expect(await answered.status).toBe(first);
    const reset = look();
    reset.end("default");
    expect(await reset.status).toBe("default");
    for (const old of [beforeAnswer, beforeReset]) {
      old.end(stale);
      expect(await old.status).toBe("default");
    }
    expect(published).toEqual([first, "default"]);
    // The next answer counts again, also from a look that began before one that found nothing.
    const [slow, quick] = [look(), look()];
    quick.end("default");
    await quick.status;
    slow.end(stale);
    expect(await slow.status).toBe(stale);
    expect(published).toEqual([first, "default", stale]);
    service.dispose();
  });
}

/** Asks a Mac that refuses the helper, and lets time pass with the app in front all along. */
async function askedAt(
  answeredAt: number,
  answer: Status,
  { lookMs = 0, comesBackEveryMs = 0 } = {},
) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  let asked = 0;
  let comingBack = false;
  const looks: number[] = [];
  const truth = async (): Promise<Status> => {
    const found = ms >= answeredAt ? answer : "default";
    if (lookMs > 0) await new Promise((resolve) => setTimeout(resolve, lookMs));
    return found;
  };
  const service = new NotificationPermissionService(
    () => null,
    {
      read: () => {
        // The one that comes with a return to the app is not the poll's own.
        if (!comingBack) looks.push(ms);
        return truth();
      },
      request: async (_, look, closing) => {
        asked += 1;
        return (
          (await requestFromMacOs({
            ask: () => Promise.resolve("default"),
            connect: () => undefined,
            look: () => look(truth),
            pause: (length) => new Promise((resolve) => setTimeout(resolve, length)),
            closing,
          })) ?? "unknown"
        );
      },
    },
    () => ms,
  );
  const published: { readonly status: Status; readonly ms: number }[] = [];
  service.subscribe((status) => published.push({ status, ms }));
  try {
    let returned: { readonly status: Status; readonly ms: number } | undefined;
    const question = service.requestPermission().then((status) => (returned = { status, ms }));
    while (ms < 200_000) {
      await turn();
      if (comesBackEveryMs > 0 && ms % comesBackEveryMs === 0) {
        comingBack = true;
        app.emit("activate");
        comingBack = false;
      }
      ms += 100;
      mock.timers.tick(100);
    }
    await question;
    return { returned, published, asked, lastLook: looks.at(-1)! };
  } finally {
    service.dispose();
    mock.timers.reset();
  }
}

for (const answer of ["granted", "denied"] as const) {
  for (const seconds of [6, 30, 60]) {
    test(`${answer} after ${seconds} seconds is found without another question, though nobody left the app`, async () => {
      const { returned, published, asked, lastLook } = await askedAt(seconds * 1_000, answer);
      expect(returned?.status, "the question itself ends on time").toBe("asked");
      expect(returned?.ms).toBeLessThanOrEqual(5_200);
      expect(published.map(({ status }) => status)).toEqual(["default", "asked", answer]);
      expect(published[2]?.ms).toBeLessThanOrEqual(seconds * 1_000 + 700);
      expect(asked).toBe(1);
      expect(lastLook, "then nothing looks any more").toBeLessThanOrEqual(seconds * 1_000 + 700);
    });
  }
}

for (const [how, options] of [
  ["", {}],
  [", however long each look takes", { lookMs: 1_000 }],
  [", also with looks of 20 seconds", { lookMs: 20_000 }],
  [", however often the person comes back", { comesBackEveryMs: 2_000 }],
  [", with slow looks and a person who comes back", { lookMs: 1_500, comesBackEveryMs: 700 }],
] as const) {
  test(`a question that nobody answers is looked at for a minute more${how}, and no longer`, async () => {
    const never = Number.POSITIVE_INFINITY;
    const { returned, published, asked, lastLook } = await askedAt(never, "granted", options);
    expect(published.map(({ status }) => status).filter((status) => status !== "default")).toEqual([
      "asked",
    ]);
    expect(asked).toBe(1);
    // The last look begins as the minute ends.
    const end = (returned?.ms ?? Number.NaN) + 60_000;
    expect(lastLook).toBeGreaterThanOrEqual(end);
    expect(lastLook).toBeLessThanOrEqual(end + 200);
  });
}

test("coming back from System Settings is followed for ten seconds, once, however often the person comes back", async () => {
  // Notes that System Settings would open, and opens nothing.
  const folder = await mkdtemp(join(tmpdir(), "notification-settings-"));
  const opened = join(folder, "opened.log");
  process.env.PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH = opened;
  mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  let looks = 0;
  let asked = 0;
  const service = new NotificationPermissionService(
    () => null,
    {
      read: () => {
        looks += 1;
        return Promise.resolve("denied");
      },
      request: () => {
        asked += 1;
        return Promise.resolve("default");
      },
    },
    () => ms,
  );
  try {
    await service.openSystemSettings();
    expect((await readFile(opened, "utf8")).trim().split("\n")).toHaveLength(1);
    const perSecond: number[] = [];
    for (; ms < 30_000;) {
      if (ms % 1_000 === 0) {
        app.emit("activate");
        perSecond.push(0);
        looks = 0;
      }
      await turn();
      ms += 100;
      mock.timers.tick(100);
      await turn();
      perSecond[perSecond.length - 1] = looks;
    }
    // Coming back is one look by itself. The poll adds two in a second.
    expect(perSecond.slice(1, 9)).toEqual(Array.from({ length: 8 }, () => 2));
    expect(perSecond.slice(11)).toEqual(Array.from({ length: 19 }, () => 0));
    expect(asked).toBe(0);
  } finally {
    service.dispose();
    mock.timers.reset();
    delete process.env.PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH;
    await rm(folder, { recursive: true, force: true });
  }
});

test("a look that fails is tried again, and one that never comes back does not hold up a later question", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const logged = mock.method(console, "error", () => undefined);
  let ms = 0;
  let read: () => Promise<Status> = () => Promise.reject(new Error("no helper"));
  const service = new NotificationPermissionService(
    () => null,
    { read: () => read(), request: () => Promise.resolve("default") },
    () => ms,
  );
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  const pass = async (length: number) => {
    for (const end = ms + length; ms < end;) {
      ms += 100;
      mock.timers.tick(100);
      await turn();
    }
  };
  try {
    await service.requestPermission();
    await pass(2_000);
    expect(logged.mock.callCount(), "it is tried again").toBeGreaterThan(1);
    read = () => Promise.resolve("denied");
    await pass(600);
    expect(published, "one that failed is no answer").toEqual(["default", "denied"]);
    read = () => Promise.resolve("default");
    await service.getCurrentStatus();
    await service.requestPermission();
    read = () => new Promise(() => undefined);
    await pass(70_000);
    read = () => Promise.resolve("granted");
    await service.requestPermission();
    await pass(600);
    expect(published).toEqual(["default", "denied", "default", "granted"]);
  } finally {
    service.dispose();
    logged.mock.restore();
    mock.timers.reset();
  }
});

test("a look that hangs is not waited for, and what it finds later still counts in its order", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  const looks: { readonly at: number; readonly end: (status: Status) => void }[] = [];
  let asked = 0;
  const service = new NotificationPermissionService(
    () => null,
    {
      read: () => new Promise((end) => looks.push({ at: ms, end })),
      request: () => {
        asked += 1;
        return Promise.resolve("default");
      },
    },
    () => ms,
  );
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  const pass = async (length: number) => {
    for (const end = ms + length; ms < end;) {
      ms += 100;
      mock.timers.tick(100);
      await turn();
    }
  };
  try {
    await service.requestPermission();
    await pass(4_500);
    expect(
      looks.map(({ at }) => at),
      "the next one begins although the first hangs",
    ).toEqual([500, 4_000]);
    looks[1]!.end("denied");
    await turn();
    looks[0]!.end("default");
    await turn();
    expect(published, "the older one does not undo it").toEqual(["default", "denied"]);
    await pass(5_000);
    expect(looks, "an answer ends the wait").toHaveLength(2);
    expect(asked).toBe(1);
  } finally {
    service.dispose();
    mock.timers.reset();
  }
});

test("while every look hangs, the wait still ends after its minute", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  const looks: number[] = [];
  const service = new NotificationPermissionService(
    () => null,
    {
      read: () => {
        looks.push(ms);
        return new Promise(() => undefined);
      },
      request: () => Promise.resolve("default"),
    },
    () => ms,
  );
  try {
    await service.requestPermission();
    while (ms < 120_000) {
      ms += 100;
      mock.timers.tick(100);
      await turn();
    }
    expect(looks.length).toBeGreaterThan(15);
    expect(looks.at(-1), "one last look as it ends").toBe(60_000);
  } finally {
    service.dispose();
    mock.timers.reset();
  }
});

test("the app asks by itself once, the person as often as they want, and one that could not be asked is no ask", async () => {
  let asked = 0;
  let answer: Status = "unknown";
  const service = new NotificationPermissionService(() => null, {
    read: () => Promise.resolve("default"),
    request: () => {
      asked += 1;
      return Promise.resolve(answer);
    },
  });
  await service.ensurePermission();
  answer = "default";
  await service.ensurePermission();
  expect(asked, "the first one never reached the person").toBe(2);
  await service.ensurePermission();
  await service.ensurePermission();
  expect(asked).toBe(2);
  await service.requestPermission();
  expect(asked).toBe(3);
  service.dispose();
});

test("a second reason to ask while the question is being put joins it", async () => {
  let asked = 0;
  let runOut: (status: Status) => void = () => undefined;
  const service = new NotificationPermissionService(() => null, {
    read: () => Promise.resolve("default"),
    request: () => {
      asked += 1;
      return new Promise((resolve) => (runOut = resolve));
    },
  });
  const calls = [service.requestPermission(), service.ensurePermission()];
  await turn();
  calls.push(service.requestPermission(), service.ensurePermission());
  await turn();
  expect(asked).toBe(1);
  runOut("granted");
  expect(await Promise.all(calls)).toEqual(Array.from({ length: 4 }, () => "granted"));
  expect(asked).toBe(1);
  // One that ended can be followed by another.
  const again = service.requestPermission();
  await turn();
  expect(asked).toBe(2);
  runOut("granted");
  await again;
  service.dispose();
});

/** A service on a clock that only moves with `pass`, and that notes when each look began. */
function onClock(
  read: () => Promise<Status>,
  request: () => Promise<Status> = () => Promise.resolve("default"),
) {
  mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  let asked = 0;
  const looks: number[] = [];
  const service = new NotificationPermissionService(
    () => null,
    {
      read: () => {
        looks.push(ms);
        return read();
      },
      request: () => {
        asked += 1;
        return request();
      },
    },
    () => ms,
  );
  const published: string[] = [];
  service.subscribe((status) => published.push(`${status} at ${ms}`));
  return {
    service,
    looks,
    published,
    asked: () => asked,
    pass: async (length: number) => {
      for (const end = ms + length; ms < end;) {
        ms += 100;
        mock.timers.tick(100);
        await turn();
      }
    },
    /** The Mac sleeps: time goes on, and nothing runs. */
    sleep: (length: number) => (ms += length),
    end: () => {
      service.dispose();
      mock.timers.reset();
    },
  };
}

/** Where System Settings would open, it is only noted. */
async function settingsLog() {
  const folder = await mkdtemp(join(tmpdir(), "notification-settings-"));
  const file = join(folder, "opened.log");
  process.env.PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH = file;
  return {
    opened: () =>
      readFile(file, "utf8").then(
        (text) => text.trim().split("\n").length,
        () => 0,
      ),
    end: async () => {
      delete process.env.PI_APP_TEST_NOTIFICATION_SETTINGS_LOG_PATH;
      await rm(folder, { recursive: true, force: true });
    },
  };
}

test("an answer that takes longer than anybody waits for a look ends the minute", async () => {
  let truth: Status = "default";
  const clock = onClock(() => new Promise((resolve) => setTimeout(() => resolve(truth), 4_000)));
  try {
    await clock.service.requestPermission();
    await clock.pass(7_900);
    truth = "denied";
    await clock.pass(60_000);
    expect(clock.published).toEqual(["default at 0", "denied at 8000"]);
    expect(clock.looks, "nothing looks once it is known").toEqual([500, 4_000, 7_500]);
  } finally {
    clock.end();
  }
});

test("an answer from just before the Mac slept is found when it wakes, though the minute is over", async () => {
  let truth: Status = "default";
  const clock = onClock(() => Promise.resolve(truth));
  try {
    await clock.service.requestPermission();
    await clock.pass(3_000);
    truth = "granted";
    clock.sleep(3_600_000);
    await clock.pass(1_000);
    expect(clock.published.map((entry) => entry.split(" ")[0])).toEqual(["default", "granted"]);
    const looks = clock.looks.length;
    await clock.pass(5_000);
    expect(clock.looks, "then nothing looks any more").toHaveLength(looks);
  } finally {
    clock.end();
  }
});

test("a question after System Settings was opened is followed for its own minute", async () => {
  const settings = await settingsLog();
  let truth: Status = "denied";
  const clock = onClock(() => Promise.resolve(truth));
  try {
    await clock.service.openSystemSettings();
    expect(await settings.opened()).toBe(1);
    truth = "default";
    await clock.service.getCurrentStatus();
    await clock.service.requestPermission();
    await clock.pass(8_000);
    truth = "granted";
    await clock.pass(1_000);
    expect(clock.published.at(-1)).toMatch(/^granted/);
  } finally {
    clock.end();
    await settings.end();
  }
});

test("System Settings opens though the look before it hangs, and not once the app has closed", async () => {
  const settings = await settingsLog();
  try {
    for (const closes of [false, true]) {
      const clock = onClock(() => new Promise(() => undefined));
      try {
        const opening = clock.service.openSystemSettings();
        await clock.pass(2_900);
        expect(await settings.opened(), "it has waited").toBe(closes ? 1 : 0);
        if (closes) clock.service.dispose();
        await clock.pass(200);
        await opening;
        expect(await settings.opened()).toBe(1);
      } finally {
        clock.end();
      }
    }
  } finally {
    await settings.end();
  }
});

test("an app that closes during the look before the question does not ask", async () => {
  let answer: (status: Status) => void = () => undefined;
  const clock = onClock(() => new Promise((resolve) => (answer = resolve)));
  try {
    const question = clock.service.ensurePermission();
    clock.service.dispose();
    answer("default");
    expect(await question).toBe("default");
    expect(clock.asked()).toBe(0);
  } finally {
    clock.end();
  }
});

test("before a notification the person is asked unless they have decided, and only once", async () => {
  let truth: Status = "default";
  const clock = onClock(() => Promise.resolve(truth));
  try {
    await clock.service.askBeforeNotifying(() => true);
    await clock.service.askBeforeNotifying(() => true);
    expect(clock.asked()).toBe(1);
    truth = "granted";
    await clock.service.getCurrentStatus();
    const looks = clock.looks.length;
    await clock.service.askBeforeNotifying(() => true);
    expect(clock.looks, "a known answer holds nothing up").toHaveLength(looks);
  } finally {
    clock.end();
  }
});

test("nobody is asked when it is not wanted any more after the look before the question", async () => {
  const clock = onClock(() => Promise.resolve("default"));
  try {
    let wanted = true;
    const question = clock.service.ensurePermission(() => wanted);
    wanted = false;
    await question;
    await clock.service.askBeforeNotifying(() => false);
    expect(clock.asked()).toBe(0);
    await clock.service.askBeforeNotifying(() => true);
    expect(clock.asked()).toBe(1);
  } finally {
    clock.end();
  }
});

for (const [how, fails] of [
  ["fails", () => Promise.resolve<Status>("unknown")],
  ["hangs", () => new Promise<Status>(() => undefined)],
] as const)
  test(`a page that opens while the first look ${how} gets its status without anybody coming back or being asked`, async () => {
    let read: () => Promise<Status> = fails;
    const clock = onClock(() => read());
    try {
      const opened = clock.service.refresh();
      await clock.pass(4_000);
      expect(await opened).toBe("unknown");
      expect(clock.published).toEqual([]);
      read = () => Promise.resolve("default");
      await clock.pass(4_000);
      expect(clock.published).toHaveLength(1);
      expect(clock.published[0]).toMatch(/^default/);
      const looks = clock.looks.length;
      await clock.pass(5_000);
      expect(clock.looks, "then nothing looks any more").toHaveLength(looks);
      expect(clock.asked()).toBe(0);
    } finally {
      clock.end();
    }
  });

test("a status that can never be read is looked at for a minute from when a page was last opened", async () => {
  let status: Status = "unknown";
  const clock = onClock(() => Promise.resolve(status));
  try {
    await clock.service.refresh();
    await clock.pass(30_000);
    await clock.service.refresh();
    await clock.pass(120_000);
    expect(clock.looks.at(-1), "a minute after the second").toBe(90_000);
    // Two looks in a second, never twice as many, and one by each page.
    expect(clock.looks.length).toBeLessThanOrEqual(2 * 90 + 2);
    // Nothing looks any more now, so it is up to the person to check again.
    status = "default";
    expect(await clock.service.refresh()).toBe("default");
    expect(clock.asked()).toBe(0);
  } finally {
    clock.end();
  }
});

test("nothing looks any more once the service is closed, also when its question ends after that", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  let runOut: (status: Status) => void = () => undefined;
  let looks = 0;
  const service = new NotificationPermissionService(() => null, {
    read: () => {
      looks += 1;
      return Promise.resolve("default");
    },
    request: () => new Promise((resolve) => (runOut = resolve)),
  });
  try {
    const question = service.requestPermission();
    service.dispose();
    runOut("default");
    await question;
    mock.timers.tick(2_000);
    expect(looks).toBe(0);
  } finally {
    mock.timers.reset();
  }
});

test("a page that is closed while it is asked holds up no later question", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  // Electron never ends what a page was asked once its window is closed.
  let answer: () => Promise<string> = () => new Promise(() => undefined);
  const webContents = { isDestroyed: () => false, executeJavaScript: () => answer() };
  const window = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  const service = new NotificationPermissionService(() => window);
  try {
    const ended: unknown[] = [];
    for (const work of [
      service.getCurrentStatus(),
      service.requestPermission(),
      service.askBeforeNotifying(() => true),
    ])
      work.then(
        (status) => ended.push(status),
        (error: unknown) => ended.push(error),
      );
    for (let ms = 0; ms < 30_000; ms += 1_000) {
      await turn();
      mock.timers.tick(1_000);
    }
    await turn();
    expect(ended).toHaveLength(3);
    answer = () => Promise.resolve("granted");
    expect(await service.requestPermission()).toBe("granted");
  } finally {
    service.dispose();
    mock.timers.reset();
  }
});

test("in the packaged app only macOS says what the person chose, also while its helper is missing", async () => {
  test.skip(process.platform !== "darwin", "Only the Mac app has the helper");
  const contents = join(await mkdtemp(join(tmpdir(), "notification-helper-")), "Contents");
  const helper = join(contents, "MacOS", "pi-gui-notification-status-helper");
  const answer = join(contents, "MacOS", "answer.json");
  await mkdir(join(contents, "MacOS"), { recursive: true });
  await writeFile(helper, `#!/bin/sh\nexec cat "$(dirname "$0")/answer.json"\n`, { mode: 0o755 });
  const says = (status: Status) => writeFile(answer, JSON.stringify({ status }));
  await says("default");
  // A page says this whatever the person chose.
  const webContents = {
    isDestroyed: () => false,
    executeJavaScript: () => Promise.resolve("granted"),
  };
  const window = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  const before = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  Object.defineProperty(process, "resourcesPath", {
    configurable: true,
    value: join(contents, "Resources"),
  });
  app.isPackaged = true;
  mock.timers.enable({ apis: ["setTimeout"] });
  let asked = 0;
  let ms = 0;
  const reads: Promise<Status>[] = [];
  const service = new NotificationPermissionService(
    () => window,
    {
      read: (from) => {
        const read = readNotificationPermissionStatus(from);
        reads.push(read);
        return read;
      },
      request: () => {
        asked += 1;
        return Promise.resolve("default");
      },
    },
    () => ms,
  );
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  /** Lets the next look begin, and gives what the real helper said when it has ended. */
  const nextLook = async () => {
    const before = reads.length;
    ms += 500;
    mock.timers.tick(500);
    expect(reads.length, "a look has begun").toBe(before + 1);
    const status = await reads.at(-1);
    await turn();
    return status;
  };
  try {
    expect(await service.requestPermission()).toBe("default");
    await rm(answer);
    for (let look = 0; look < 4; look += 1) expect(await nextLook()).toBe("unknown");
    expect(published, "a missing answer is no answer").toEqual(["default"]);
    await says("denied");
    expect(await nextLook()).toBe("denied");
    expect(published).toEqual(["default", "denied"]);
    expect(asked).toBe(1);
  } finally {
    service.dispose();
    mock.timers.reset();
    app.isPackaged = false;
    if (before) Object.defineProperty(process, "resourcesPath", before);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
});

/** The packaged app with a helper program of the test's own, and a page that says "granted". */
async function withHelper(
  script: string,
  use: (all: {
    readonly service: NotificationPermissionService;
    readonly published: readonly Status[];
    readonly asks: () => Promise<number>;
    readonly folder: string;
    readonly restore: () => Promise<void>;
  }) => Promise<void>,
) {
  const contents = join(await mkdtemp(join(tmpdir(), "notification-helper-")), "Contents");
  const folder = join(contents, "MacOS");
  await mkdir(folder, { recursive: true });
  const restore = () =>
    writeFile(
      join(folder, "pi-gui-notification-status-helper"),
      `#!/bin/sh\ncd "$(dirname "$0")"\n${script}\n`,
      { mode: 0o755 },
    );
  await restore();
  await writeFile(join(folder, "status"), "default");
  connections.length = 0;
  const webContents = {
    isDestroyed: () => false,
    executeJavaScript: () => Promise.resolve("granted"),
  };
  const window = { isDestroyed: () => false, webContents } as unknown as BrowserWindow;
  const before = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  Object.defineProperty(process, "resourcesPath", {
    configurable: true,
    value: join(contents, "Resources"),
  });
  app.isPackaged = true;
  const service = new NotificationPermissionService(() => window);
  const published: Status[] = [];
  service.subscribe((status) => published.push(status));
  const asks = () =>
    readFile(join(folder, "asks"), "utf8").then(
      (text) => text.split("\n").filter(Boolean).length,
      () => 0,
    );
  try {
    await use({ service, published, asks, folder, restore });
  } finally {
    service.dispose();
    app.isPackaged = false;
    if (before) Object.defineProperty(process, "resourcesPath", before);
    else Reflect.deleteProperty(process, "resourcesPath");
  }
}
const SAY_STATUS = `printf '{"status":"%s"}' "$(cat status)"`;

test("a question that is open for longer than the helper waits is put once, and its answer is found", async () => {
  test.skip(process.platform !== "darwin", "Only the Mac app has the helper");
  // As the real one does when nobody has answered after its five seconds.
  const script = `if [ "$1" = --request ]; then echo asked >> asks; echo '{"status":"unknown"}'; else ${SAY_STATUS}; fi`;
  await withHelper(script, async ({ service, published, asks, folder }) => {
    expect(await service.ensurePermission()).toBe("default");
    expect(await service.ensurePermission(), "work moves to the background again").toBe("default");
    expect(await asks()).toBe(1);
    await writeFile(join(folder, "status"), "denied");
    await expect.poll(() => published.at(-1)).toBe("denied");
    expect(published).toEqual(["default", "denied"]);
    expect(await asks()).toBe(1);
    expect(connections, "the question was open, so the app did not connect too").toEqual([]);
  });
});

test("when macOS refuses the helper, the app connects once, which makes macOS ask", async () => {
  test.skip(process.platform !== "darwin", "Only the Mac app has the helper");
  // Refused, it finds "default". The person answers what comes up after that.
  const script = `${SAY_STATUS}; if [ "$1" = --request ]; then echo asked >> asks; printf denied > status; fi`;
  await withHelper(script, async ({ service, published, asks }) => {
    expect(await service.ensurePermission()).toBe("denied");
    expect(connections).toEqual(["isSupported"]);
    expect(await asks()).toBe(1);
    expect(published).toEqual(["default", "denied"]);
  });
});

test("an app that closes while the helper is asking does not connect", async () => {
  test.skip(process.platform !== "darwin", "Only the Mac app has the helper");
  const script = `[ "$1" = --request ] && { echo asked >> asks; until [ -e go ]; do sleep 0.05; done; }; ${SAY_STATUS}`;
  await withHelper(script, async ({ service, asks, folder }) => {
    const question = service.requestPermission();
    await expect.poll(asks).toBe(1);
    service.dispose();
    await writeFile(join(folder, "go"), "");
    await question;
    expect(connections).toEqual([]);
  });
});

test("a helper that hangs is ended, a slow one is not, and a question that hung is not put again", async () => {
  test.skip(process.platform !== "darwin", "Only the Mac app has the helper");
  const script = `hang() { echo $$ >> hung; exec sleep 30; }
if [ "$1" = --request ]; then echo asked >> asks; hang; fi
case "$(cat mode 2>/dev/null)" in hang) hang ;; slow) echo >> slow; sleep 4 ;; esac
${SAY_STATUS}`;
  await withHelper(script, async ({ service, published, asks, folder }) => {
    const lines = (file: string) =>
      readFile(join(folder, file), "utf8").then(
        (text) => text.trim().split("\n"),
        () => [],
      );
    const mode = (now: string) => writeFile(join(folder, "mode"), now);
    // All three at the same time, since they take as long as in the real app.
    const question = service.ensurePermission();
    await expect.poll(asks).toBe(1);
    await mode("slow");
    const slow = readNotificationPermissionStatus(null);
    await expect.poll(() => lines("slow")).toHaveLength(1);
    await mode("hang");
    const hanging = readNotificationPermissionStatus(null);
    await expect.poll(() => lines("hung")).toHaveLength(2);
    await mode("quick");

    expect(await slow, "longer than anybody waits for a look").toBe("default");
    expect(await hanging).toBe("unknown");
    expect(await question, "it may have asked").toBe("default");
    for (const pid of await lines("hung"))
      expect(() => process.kill(Number(pid), 0)).toThrow(/ESRCH/);
    await service.ensurePermission();
    expect(await asks()).toBe(1);
    await writeFile(join(folder, "status"), "denied");
    await expect.poll(() => published.at(-1)).toBe("denied");
    expect(published).toEqual(["default", "denied"]);
    expect(connections).toEqual([]);
  });
});

for (const [how, breaks, asksAfterwards] of [
  ["cannot be started", "rm pi-gui-notification-status-helper", 1],
  ["fails after it has started", "touch broken", 0],
] as const) {
  test(`when the helper ${how}, the page's own yes does not count, and it asks ${asksAfterwards ? "the next time" : "no second time"}`, async () => {
    test.skip(process.platform !== "darwin", "Only the Mac app has the helper");
    // The look before the question still works.
    const script = `if [ "$1" = --request ]; then [ -e broken ] && exit 3; echo asked >> asks; echo '{"status":"unknown"}'; else ${SAY_STATUS}; [ -e fixed ] || ${breaks}; fi`;
    await withHelper(script, async ({ service, published, asks, folder, restore }) => {
      expect(await service.ensurePermission()).toBe("default");
      expect(await asks()).toBe(0);
      expect(published, "nobody said yes").toEqual(["default"]);
      await writeFile(join(folder, "fixed"), "");
      await rm(join(folder, "broken"), { force: true });
      await restore();
      await writeFile(join(folder, "status"), "default");
      await service.ensurePermission();
      expect(await asks()).toBe(asksAfterwards);
      await service.ensurePermission();
      expect(await asks()).toBe(asksAfterwards);
      expect(published).toEqual(["default"]);
    });
  });
}

/** What looks that overlap come to, from what was known before they began. */
function settle(before: Status, found: readonly Status[]): Status {
  const readable = found.filter((status) => status !== "unknown");
  const answers = readable.filter((status) => status !== "default");
  // With an answer known, the look that began last counts. Otherwise any answer beats finding none.
  const known = before === "granted" || before === "denied";
  return (known ? undefined : answers.at(-1)) ?? readable.at(-1) ?? before;
}

for (const before of ["unknown", "default", "granted", "denied"] as const) {
  test(`with ${before} known, what three overlapping looks come to does not depend on which ends first`, async () => {
    const all: readonly Status[] = ["unknown", "default", "granted", "denied"];
    const wrong: string[] = [];
    for (const found of all.flatMap((a) => all.flatMap((b) => all.map((c) => [a, b, c])))) {
      for (const order of orders([["0"], ["1"], ["2"]])) {
        const looks: ((status: Status) => void)[] = [];
        const service = new NotificationPermissionService(() => null, {
          read: () => new Promise((resolve) => looks.push(resolve)),
          request: () => Promise.reject(new Error("nobody asked")),
        });
        const first = service.getCurrentStatus();
        looks[0]?.(before);
        await first;
        const running = found.map(() => service.getCurrentStatus());
        for (const index of order.map(Number)) {
          looks[index + 1]?.(found[index]!);
          await running[index];
        }
        const last = service.getCurrentStatus();
        looks.at(-1)?.("unknown");
        const came = await last;
        const expected = settle(before, found);
        if (came !== expected)
          wrong.push(`${found.join(", ")} ending as ${order.join("")}: ${came}, not ${expected}`);
        service.dispose();
      }
    }
    expect(wrong.slice(0, 5), `${wrong.length} of 384`).toEqual([]);
  });
}

for (const before of ["unknown", "default", "granted", "denied"] as const) {
  test(`with ${before} known, looks that begin after another one ended do not depend on which ends first either`, async () => {
    const all: readonly Status[] = ["default", "granted", "denied"];
    const wrong: string[] = [];
    // One and two begin together. Three and four begin once one has ended.
    for (const found of all.flatMap((a) =>
      all.flatMap((b) => all.flatMap((c) => all.map((d) => [a, b, c, d]))),
    )) {
      const came = new Map<Status, string>();
      for (const order of orders([["1"], ["2"], ["3"]])) {
        const looks: ((status: Status) => void)[] = [];
        const service = new NotificationPermissionService(() => null, {
          read: () => new Promise((resolve) => looks.push(resolve)),
          request: () => Promise.reject(new Error("nobody asked")),
        });
        const first = service.getCurrentStatus();
        looks[0]?.(before);
        await first;
        const running = [service.getCurrentStatus(), service.getCurrentStatus()];
        looks[1]?.(found[0]!);
        await running[0];
        running.push(service.getCurrentStatus(), service.getCurrentStatus());
        for (const index of order.map(Number)) {
          looks[index + 1]?.(found[index]!);
          await running[index];
        }
        const last = service.getCurrentStatus();
        looks.at(-1)?.("unknown");
        came.set(await last, order.join(""));
        service.dispose();
      }
      if (came.size > 1)
        wrong.push(
          `${found.join(", ")}: ${[...came].map(([s, o]) => `${s} after ${o}`).join("; ")}`,
        );
    }
    expect(wrong.slice(0, 5), `${wrong.length} of 81`).toEqual([]);
  });
}

/** Every order of these steps in which each list keeps its own. */
function orders(lists: readonly (readonly string[])[]): readonly (readonly string[])[] {
  if (lists.every((list) => list.length === 0)) return [[]];
  return lists.flatMap(([next, ...rest], index) =>
    next === undefined
      ? []
      : orders([...lists.slice(0, index), rest, ...lists.slice(index + 1)]).map((order) => [
          next,
          ...order,
        ]),
  );
}

for (const answer of ["granted", "denied"] as const) {
  for (const [which, unreadable] of [
    ["both looks readable", []],
    ["one look unreadable", ["one"]],
    ["the other unreadable", ["two"]],
  ] as const)
    test(`in every order of one question, two looks and the person's ${answer}, an answer that was seen stays, ${which}`, async () => {
      const looks = ["one", "two"].map((name) =>
        ["begin", "read", "end"].map((step) => `${name} ${step}`),
      );
      const wrong: string[] = [];
      for (const order of orders([...looks, ["ask", "run out"], ["answer"]])) {
        const begun: { readonly end: (status: Status) => void; saw?: Status }[] = [];
        let runOut: (status: Status) => void = () => undefined;
        const service = new NotificationPermissionService(() => null, {
          read: () => new Promise((end) => begun.push({ end })),
          request: () => new Promise((resolve) => (runOut = resolve)),
        });
        const published: Status[] = [];
        service.subscribe((status) => published.push(status));
        const calls: Promise<Status>[] = [];
        let truth: Status = "default";
        const own = new Map<string, (typeof begun)[number]>();
        for (const step of order) {
          const [name = "", action] = step.split(" ");
          if (step === "answer") truth = answer;
          else if (step === "ask") calls.push(service.requestPermission());
          else if (step === "run out") runOut("default");
          else if (action === "begin") {
            calls.push(service.getCurrentStatus());
            own.set(name, begun.at(-1)!);
          } else if (action === "read")
            own.get(name)!.saw = (unreadable as readonly string[]).includes(name)
              ? "unknown"
              : truth;
          else own.get(name)!.end(own.get(name)!.saw!);
          for (let wait = 0; wait < 4; wait += 1) await Promise.resolve();
        }
        await Promise.all(calls);
        const seen = begun.some(({ saw }) => saw === answer);
        const undone = published.includes(answer) && published.at(-1) !== answer;
        const known = begun.some(({ saw }) => saw !== undefined && saw !== "unknown");
        if (undone || (seen && published.at(-1) !== answer) || (known && published.length === 0))
          wrong.push(order.join(", "));
        service.dispose();
      }
      expect(wrong.slice(0, 3), `${wrong.length} orders lose the answer`).toEqual([]);
    });
}
