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

function fixture(onPublish?: () => void, onCancel?: () => void) {
  const events: ReturnType<typeof folderProgress>[] = [];
  const timers = new Map<() => void, number>();
  const subscribers = new Set<(event: FolderUpdate) => void>();
  const clock = {
    time: 10,
    now: () => clock.time,
    after(ms: number, wake: () => void) {
      timers.set(wake, clock.time + ms);
      return () => {
        timers.delete(wake);
        onCancel?.();
      };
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
  f.observer.watch(direct, () => () => {
    f.watch(final);
    throw new Error("Already disconnected");
  });
  f.watch(delegated);
  expect(f.states()).toEqual(["preparing", "preparing"]);
  expect([...f.timers.values()]).toEqual([80]);
  f.observer.dispose();
  f.idle();
});

for (const synchronous of [false, true]) {
  test(`a failed unsubscribe preserves ${synchronous ? "synchronous Stop" : "timer expiry"}`, () => {
    const f = fixture();
    let attempts = 0;
    f.observer.watch(direct, (send) => {
      if (synchronous) send({ ...direct, kind: "stopped", receivedAtMs: 10 });
      return () => {
        attempts++;
        send({ ...direct, kind: "lost", receivedAtMs: 10 });
        throw new Error("Already disconnected");
      };
    });
    if (!synchronous) {
      f.clock.time = 50;
      f.takeWake()();
    }
    f.observer.dispose();
    expect(attempts).toBe(1);
    expect(f.states()).toEqual(["preparing", synchronous ? "interrupted" : "expired"]);
    f.idle();
  });
}

for (const reentrant of [false, true]) {
  test(`failed cancellation preserves ${reentrant ? "a reentrant Stop" : "checking after dispatch"}`, () => {
    let attempts = 0;
    const f = fixture(undefined, () => {
      attempts++;
      if (reentrant) send("stopped");
      throw new Error("Already queued");
    });
    const send = f.watch(delegated);
    const queued = f.takeWake();
    send("displayed");
    send("dispatched");
    f.clock.time = 70;
    queued();
    send("lost");
    expect(attempts).toBe(1);
    expect(f.states()).toEqual(
      reentrant
        ? ["preparing", "displayed", "interrupted"]
        : ["preparing", "displayed", "checking", "uncertain"],
    );
    f.idle();
  });
}

test("replacement and disposal each attempt both cleanups once even when both fail", () => {
  const attempts: string[] = [];
  const f = fixture(undefined, () => {
    attempts.push("timer");
    throw new Error("Already queued");
  });
  const watch = (active: FolderConfirmation) =>
    f.observer.watch(active, () => () => {
      attempts.push(active.commandId);
      throw new Error("Already disconnected");
    });
  watch(direct);
  const stale = f.takeWake();
  watch({ ...delegated, deadlineMs: 80 });
  stale();
  expect([...f.timers.values()]).toEqual([80]);
  const queued = f.takeWake();
  f.observer.dispose();
  f.observer.dispose();
  f.clock.time = 100;
  queued();
  expect(f.states()).toEqual(["preparing", "preparing"]);
  expect(attempts).toEqual(["timer", direct.commandId, "timer", delegated.commandId]);
  f.idle();
});

for (const synchronous of [false, true]) {
  test(`initial consumer failure preserves ${synchronous ? "synchronous" : "later"} dispatch`, () => {
    let publications = 0;
    const f = fixture(() => {
      if (++publications === 1) throw new Error("Preparing failed");
    });
    let subscriptions = 0;
    let removed = 0;
    let receive!: (event: FolderUpdate) => void;
    const dispatch = () => {
      receive({ ...direct, kind: "displayed", receivedAtMs: f.clock.time });
      receive({ ...direct, kind: "dispatched", receivedAtMs: f.clock.time });
    };
    const subscribe = (send: typeof receive) => {
      subscriptions++;
      receive = send;
      if (synchronous) dispatch();
      return () => removed++;
    };
    expect(() => f.observer.watch(direct, subscribe)).toThrow("Preparing failed");
    f.observer.watch({ ...direct, deadlineMs: 100 }, subscribe);
    expect(subscriptions).toBe(1);
    if (!synchronous) {
      expect([...f.timers.values()]).toEqual([50]);
      f.clock.time = 40;
      dispatch();
    }
    expect(f.timers.size).toBe(0);
    f.clock.time = 70;
    receive({ ...direct, kind: "lost", receivedAtMs: 70 });
    expect(f.states()).toEqual(["preparing", "displayed", "checking", "uncertain"]);
    expect(removed).toBe(1);
    f.idle();
  });
}

test("initial and synchronous terminal publication errors survive cleanup together", () => {
  let removed = 0;
  const f = fixture(() => {
    throw new Error("Consumer failed");
  });
  expect(() =>
    f.observer.watch(delegated, (send) => {
      send({ ...delegated, kind: "stopped", receivedAtMs: 10 });
      return () => removed++;
    }),
  ).toThrow(AggregateError);
  expect(removed).toBe(1);
  expect(f.states()).toEqual(["preparing", "interrupted"]);
  f.idle();
});

test("replacement during a failed initial publication owns the only subscription", () => {
  let first = true;
  const f = fixture(() => {
    if (!first) return;
    first = false;
    f.watch({ ...delegated, deadlineMs: 80 });
    throw new Error("Original consumer failed");
  });
  let stale = 0;
  expect(() =>
    f.observer.watch(direct, () => {
      stale++;
      return () => {};
    }),
  ).toThrow("Original consumer failed");
  expect(stale).toBe(0);
  expect([...f.timers.values()]).toEqual([80]);
  f.clock.time = 80;
  f.takeWake()();
  expect(f.states()).toEqual(["preparing", "preparing", "expired"]);
  f.idle();
});

for (const stopped of [false, true]) {
  test(`consumer errors survive synchronous ${stopped ? "Stop and failed cleanup" : "subscription failure"}`, () => {
    let calls = 0;
    let removed = 0;
    const f = fixture(() => {
      if (++calls === 2) throw new Error("Consumer failed");
    });
    expect(() =>
      f.observer.watch(direct, (send) => {
        send({ ...direct, kind: stopped ? "stopped" : "displayed", receivedAtMs: 10 });
        if (!stopped) throw new Error("Connection closed");
        return () => {
          removed++;
          throw new Error("Already disconnected");
        };
      }),
    ).toThrow("Consumer failed");
    expect(removed).toBe(stopped ? 1 : 0);
    expect(f.states()).toEqual(
      stopped ? ["preparing", "interrupted"] : ["preparing", "displayed", "uncertain"],
    );
    f.idle();
  });
}

test("multiple consumer failures survive the same synchronous subscription", () => {
  let calls = 0;
  const f = fixture(() => {
    if (++calls > 1) throw new Error(`Consumer failure ${calls}`);
  });
  expect(() =>
    f.observer.watch(direct, (send) => {
      send({ ...direct, kind: "displayed", receivedAtMs: 10 });
      send({ ...direct, kind: "stopped", receivedAtMs: 10 });
      return () => {};
    }),
  ).toThrow(AggregateError);
  expect(f.states()).toEqual(["preparing", "displayed", "interrupted"]);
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
