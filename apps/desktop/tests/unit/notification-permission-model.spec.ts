import { mock } from "node:test";
import { expect, test } from "@playwright/test";
import { app } from "../helpers/electron-stand-in";
import type { DesktopNotificationPermissionStatus as Status } from "../../contracts/ipc";
import { requestFromMacOs } from "../../electron/platform/macos-notification-request";
import { NotificationPermissionService } from "../../electron/platform/notification-permission";

const STEP_MS = 250;
const LAUNCHES = 25;
const HELPER_LIMIT_MS = 10_000;

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * One launch of the app on a Mac of the test's own, with a clock that only the test moves: work goes
 * to the background, the person presses the button, comes back, answers soon, late or never, and may
 * close the app. macOS's helper is quick, slow or hangs, and is refused or not. Gives what went wrong.
 */
async function launch(seed: number, helperIsRefused: boolean, closes: boolean) {
  const chance = numbers(seed);
  const wrong = new Set<string>();
  const story: string[] = [];
  let ms = 0;
  let truth: Status = "default";
  let connected = false;
  let closed = false;
  let answersAt = Number.POSITIVE_INFINITY;
  let asks = 0;
  let lastQuestionEnded = Number.NEGATIVE_INFINITY;
  const waiting: { readonly at: number; readonly go: () => void }[] = [];
  const after = (wait: number) =>
    new Promise<void>((go) => waiting.push({ at: ms + Math.max(wait, STEP_MS), go }));

  const begins = (what: string) => {
    if (closed) wrong.add(`${what} after the app closed`);
  };
  const prompt = () => {
    begins("a prompt");
    if (truth !== "default") return;
    story.push(`${ms} prompt`);
    if (answersAt === Number.POSITIVE_INFINITY && chance() < 0.8)
      answersAt = ms + 500 + chance() * 90_000;
  };
  /** How long the helper takes. It is ended at its limit. */
  const helperTakes = () => {
    const kind = chance();
    return kind < 0.75 ? 100 + chance() * 300 : kind < 0.93 ? 1_000 + chance() * 5_000 : Infinity;
  };
  const read = async (): Promise<Status> => {
    begins("a look");
    const takes = helperTakes();
    if (takes > HELPER_LIMIT_MS) return after(HELPER_LIMIT_MS).then(() => "unknown");
    const until = chance() * takes;
    await after(until);
    const found = truth;
    await after(takes - until);
    return found;
  };
  const ask = async (): Promise<Status | undefined> => {
    begins("a question");
    if (chance() < 0.05) return undefined;
    asks += 1;
    const takes = helperTakes();
    if (takes > HELPER_LIMIT_MS) return after(HELPER_LIMIT_MS).then(() => "unknown");
    if (helperIsRefused) return after(takes).then(() => truth);
    prompt();
    for (const end = ms + 5_000; ms < end && truth === "default";) await after(STEP_MS);
    return truth === "default" ? "unknown" : truth;
  };

  app.removeAllListeners();
  mock.timers.enable({ apis: ["setTimeout"] });
  const service = new NotificationPermissionService(
    () => null,
    {
      read,
      request: async (_, look, closing) => {
        const came = await requestFromMacOs({
          ask,
          connect: () => {
            begins("a connection");
            // Electron connects once.
            if (!connected) prompt();
            connected = true;
          },
          look: () => look(read),
          pause: (length) => new Promise((resolve) => setTimeout(resolve, length)),
          closing,
        });
        lastQuestionEnded = ms;
        return came ?? "unknown";
      },
    },
    () => ms,
  );
  let shown: Status = "unknown";
  service.subscribe((status) => {
    if (shown === "granted" || shown === "denied") wrong.add(`${shown} became ${status}`);
    if (status === "asked" && !connected) wrong.add("asking again was given up too early");
    shown = status;
  });
  const running = new Set<Promise<unknown>>();
  const call = (what: string, work: Promise<unknown>) => {
    story.push(`${ms} ${what}`);
    const ended = work.finally(() => running.delete(ended));
    running.add(ended);
  };
  const pass = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    ms += STEP_MS;
    if (ms >= answersAt && truth === "default") {
      truth = chance() < 0.5 ? "granted" : "denied";
      story.push(`${ms} ${truth}`);
    }
    for (const due of waiting.filter(({ at }) => at <= ms)) {
      waiting.splice(waiting.indexOf(due), 1);
      due.go();
    }
    mock.timers.tick(STEP_MS);
  };

  let byThePerson = 0;
  let unasked = false;
  const closesAt = closes ? chance() * 15_000 : Number.POSITIVE_INFINITY;
  try {
    call("launch", service.getCurrentStatus());
    while (ms < (closes ? 40_000 : 140_000)) {
      if (!closed && ms >= closesAt) {
        closed = true;
        story.push(`${ms} close`);
        service.dispose();
      }
      const event = closed || ms > 60_000 ? 1 : chance();
      if (event < 0.015) {
        story.push(`${ms} comes back`);
        app.emit("activate");
      } else if (event < 0.03) {
        call("background", service.ensurePermission());
        unasked = true;
      } else if (event < 0.04 && shown === "default") {
        call("button", service.requestPermission());
        byThePerson += 1;
      }
      await pass();
    }
    if (running.size > 0) wrong.add("a call never ends");
    if (asks > byThePerson + (unasked ? 1 : 0)) wrong.add("the app asked twice by itself");
    // The looks at the very end can be ones that hang.
    const found = truth !== "default" && answersAt < lastQuestionEnded + 50_000;
    if (!closes && found && shown !== truth) wrong.add(`${truth} was not found within the minute`);
    const settled = () => closes || truth === "default" || shown === truth;
    for (let tries = 0; tries < 5 && !settled(); tries += 1) {
      app.emit("activate");
      for (const end = ms + HELPER_LIMIT_MS; ms < end;) await pass();
    }
    if (!settled()) wrong.add("wrong after coming back");
  } finally {
    service.dispose();
    mock.timers.reset();
  }
  return [...wrong].map((what) => `${what} (seed ${seed}: ${story.join(", ")})`);
}

for (const helperIsRefused of [true, false])
  for (const closes of [false, true])
    test(`in many launches with a helper that is ${helperIsRefused ? "refused" : "accepted"}${closes ? ", closed at any moment" : ""}, the person is asked and shown the truth`, async () => {
      const wrong: string[] = [];
      for (let seed = 1; seed <= LAUNCHES; seed += 1)
        wrong.push(...(await launch(seed, helperIsRefused, closes)));
      expect(wrong.slice(0, 3), `${wrong.length} in ${LAUNCHES} launches`).toEqual([]);
    });
