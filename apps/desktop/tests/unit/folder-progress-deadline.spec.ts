import { expect, test } from "@playwright/test";
import {
  folderProgress,
  type FolderConfirmation,
  type FolderUpdate,
} from "../../electron/mahoraga/folder-progress";
import { createFolderProgressObserver } from "../../electron/mahoraga/folder-progress-deadline";

const direct = {
  sessionId: "connected",
  requestId: "document",
  commandId: "screen_do/1",
  confirmationId: "confirmation",
  startedAtMs: 10,
  deadlineMs: 50,
};
const delegated = { ...direct, commandId: "screen_work/1/2" };

function fixture(onPublish?: () => void) {
  const events: ReturnType<typeof folderProgress>[] = [];
  const timers = new Map<() => void, number>();
  const subscribers = new Set<(event: FolderUpdate) => void>();
  const clock = {
    time: 10,
    now: () => clock.time,
    after(ms: number, wake: () => void) {
      timers.set(wake, clock.time + ms);
      return () => timers.delete(wake);
    },
  };
  const observer = createFolderProgressObserver(clock, (view) => {
    events.push(view);
    onPublish?.();
  });
  function watch(active: FolderConfirmation) {
    observer.watch(active, (receive) => {
      subscribers.add(receive);
      return () => subscribers.delete(receive);
    });
    const [receive] = subscribers;
    return (kind: FolderUpdate["kind"], receivedAtMs = clock.time, overrides = {}) =>
      receive({ ...active, kind, receivedAtMs, ...overrides });
  }
  function takeWake() {
    const [wake] = timers.keys();
    timers.delete(wake);
    return wake;
  }
  const states = () => events.map((event) => event?.status);
  const idle = () => {
    expect(subscribers.size).toBe(0);
    expect(timers.size).toBe(0);
  };
  return { events, states, observer, watch, takeWake, timers, clock, idle };
}

for (const active of [direct, delegated]) {
  test(`${active.commandId} expires without any prompt event or polling`, () => {
    const f = fixture();
    f.watch(active);
    f.watch({ ...active, deadlineMs: 200 });
    expect([...f.timers.values()]).toEqual([50]);
    f.clock.time = 50;
    f.takeWake()();
    expect(f.states()).toEqual(["preparing", "expired"]);
    f.idle();
  });

  test(`${active.commandId} ends silent waiting even when hovered or woken early`, () => {
    const f = fixture();
    const send = f.watch(active);
    expect(f.events).toEqual([folderProgress(active, [], 10)]);
    expect([...f.timers.values()]).toEqual([50]);
    f.clock.time = 20;
    send("displayed");
    for (let i = 0; i < 100; i++) send("hovered", 20, { deadlineMs: 1000 });
    f.clock.time = 49.5;
    const early = f.takeWake();
    early();
    early();
    expect([...f.timers.values()]).toEqual([50]);
    expect(f.states()).toEqual(["preparing", "displayed"]);
    f.clock.time = 70;
    f.takeWake()();
    send("dispatched", 40);
    f.watch(active);
    expect(f.states()).toEqual(["preparing", "displayed", "expired"]);
    f.idle();
  });

  test(`${active.commandId} expires on or after the deadline before the queued wake`, () => {
    for (const [now, receipt] of [
      [50, 50],
      [60, 60],
      [60, 40],
    ]) {
      const f = fixture();
      const send = f.watch(active);
      const queued = f.takeWake();
      f.clock.time = 20;
      send("displayed");
      f.clock.time = now;
      send("dispatched", receipt);
      send("declined", 30);
      queued();
      expect(f.states()).toEqual(["preparing", "displayed", "expired"]);
      f.idle();
    }
  });

  test(`${active.commandId} keeps a prior dispatch distinct from expiry and Save`, () => {
    const f = fixture();
    const send = f.watch(active);
    const wake = f.takeWake();
    f.clock.time = 30;
    send("displayed", 20);
    send("hovered", 25);
    for (const at of [19, 24, 31, Number.NaN]) send("stopped", at);
    send("dispatched", 30, { path: "/synthetic", value: "text", status: "saved" });
    expect(f.events.at(-1)).toEqual({
      status: "checking",
      text: "Checking the selected folder and filename. Wait for verification.",
    });
    f.clock.time = 70;
    wake();
    send("expired");
    send("disconnected");
    send("displayed");
    expect(f.states()).toEqual(["preparing", "displayed", "checking", "uncertain"]);
    f.idle();
  });
}

test("replacement ignores the old callback, queued wake and mismatched identities", () => {
  const f = fixture();
  const old = f.watch(direct);
  const wake = f.takeWake();
  const current = { ...delegated, deadlineMs: 100 };
  const send = f.watch(current);
  current.deadlineMs = 20;
  f.clock.time = 60;
  old("stopped", 60, delegated);
  wake();
  for (const id of ["sessionId", "requestId", "commandId", "confirmationId"])
    send("interrupted", 60, { [id]: "other" });
  send("displayed", 55);
  expect(f.states()).toEqual(["preparing", "preparing", "displayed"]);
  expect([...f.timers.values()]).toEqual([100]);
  f.observer.dispose();
  f.observer.dispose();
  send("stopped");
  f.watch(direct);
  expect(f.states()).toEqual(["preparing", "preparing", "displayed"]);
  f.idle();
});

test("only accepted events advance receipt order, and dispatch cancels the actual wake", () => {
  const f = fixture();
  const send = f.watch(direct);
  f.clock.time = 40;
  send("displayed", 10);
  send("hovered", 20, { receivedAtMs: "35" });
  send("dispatched", 25);
  expect(f.states()).toEqual(["preparing", "displayed", "checking"]);
  expect(f.timers.size).toBe(0);
  f.clock.time = 70;
  send("stopped");
  expect(f.states().at(-1)).toBe("interrupted");
  f.idle();
});

test("a synchronous replacement during unsubscribe owns the next timer and subscription", () => {
  const f = fixture();
  const final = { ...direct, sessionId: "replacement", deadlineMs: 80 };
  f.observer.watch(direct, () => () => f.watch(final));
  f.watch(delegated);
  expect(f.states()).toEqual(["preparing", "preparing"]);
  expect([...f.timers.values()]).toEqual([80]);
  f.observer.dispose();
  f.idle();
});

test("subscription failure closes waiting or checking without revising an earlier terminal state", () => {
  for (const [events, result] of [
    [[], "uncertain"],
    [["displayed"], "uncertain"],
    [["displayed", "dispatched"], "uncertain"],
    [["displayed", "declined"], "declined"],
  ] as const) {
    const f = fixture();
    f.observer.watch(delegated, (send) => {
      for (const kind of events) send({ ...delegated, kind, receivedAtMs: 10 });
      if (events.at(-1) === "dispatched") f.clock.time = 60;
      throw new Error("Connection closed");
    });
    expect(f.states().at(-1)).toBe(result);
    f.idle();
  }
});

test("terminal guidance closes the subscription and cannot be revised", () => {
  for (const [kind, displayed, result] of [
    ["stopped", false, "interrupted"],
    ["interrupted", true, "interrupted"],
    ["lost", false, "uncertain"],
    ["unavailable", false, "unavailable"],
    ["unavailable", true, "interrupted"],
    ["declined", true, "declined"],
    ["declined", false, "uncertain"],
    ["dispatched", false, "uncertain"],
    ["expired", true, "expired"],
  ] as const) {
    const f = fixture();
    const send = f.watch(direct);
    if (displayed) send("displayed");
    send(kind);
    send("dispatched");
    send("stopped");
    expect(f.states().at(-1)).toBe(result);
    f.idle();
  }
});

test("reentrant replacement during publication and synchronous stop tear down once", () => {
  let first = true;
  let removed = 0;
  const f = fixture(() => {
    if (!first) return;
    first = false;
    f.observer.watch(delegated, (send) => {
      send({ ...delegated, kind: "stopped", receivedAtMs: 10 });
      return () => removed++;
    });
  });
  f.watch(direct);
  f.observer.dispose();
  expect(removed).toBe(1);
  expect(f.states()).toEqual(["preparing", "preparing", "interrupted"]);
  f.idle();
});
