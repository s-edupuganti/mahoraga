import { expect, test } from "@playwright/test";
import {
  applySelectedTranscriptPatch,
  createEmptyDesktopAppState,
  type DesktopAppState,
  type SelectedTranscriptPatch,
  type SelectedTranscriptRecord,
} from "../../contracts/desktop-state";
import { desktopIpc } from "../../contracts/ipc";
import { reopenCrashedPage } from "../../electron/windows/crashed-page";
import { PendingComposerDraftFlusher } from "../../electron/windows/pending-draft-flush";
import { WindowOwner, type WindowStateOwner } from "../../electron/windows/window-owner";
import {
  everyOrder,
  nextTick,
  openStandInWindow,
  randomChoices,
  settleWindow,
  stepsOf,
  type StandInWindow,
} from "../helpers/stand-in-window";

const APP = "file:///app/index.html";
const THREAD = { workspaceId: "w", sessionId: "s" };

/** The app's state. A read of the transcript ends when the test says so, with what it began with. */
function standInStore() {
  let state: DesktopAppState = {
    ...createEmptyDesktopAppState(),
    selectedWorkspaceId: THREAD.workspaceId,
    selectedSessionId: THREAD.sessionId,
    revision: 1,
  };
  let rows: readonly { readonly id: string }[] = [{ id: "row-0" }];
  const states = new Set<(state: DesktopAppState) => void>();
  const transcripts = new Set<() => void>();
  const updates = new Set<(update: never) => void>();
  let activations = 0;
  let seen: SelectedTranscriptRecord | undefined;
  const reads: (() => void)[] = [];
  const listen = <T>(listeners: Set<T>, listener: T) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  };
  const record = () => ({ ...THREAD, transcript: rows }) as unknown as SelectedTranscriptRecord;
  const owner: WindowStateOwner = {
    snapshot: () => state,
    applyView: (view) => (state = { ...state, ...view }),
    projectStateForView: (view, from) => ({ ...from, ...view }),
    getState: () => Promise.resolve(state),
    getStateForView: (view) => Promise.resolve({ ...state, ...view }),
    getSelectedTranscriptForView: () => {
      const now = record();
      return new Promise((resolve) => reads.push(() => resolve(now)));
    },
    markTranscriptSeen: (record) => {
      seen = record;
    },
    subscribe: (listener) => listen(states, listener),
    subscribeToSelectedTranscript: (listener) => listen(transcripts, listener),
    subscribeToExtensionUi: (listener) => listen(updates, listener as never),
    emit: () => states.forEach((listener) => listener(state)),
    handleWindowActivation: () => void (activations += 1),
  };
  return {
    owner,
    reads,
    record,
    state: () => state,
    seen: () => seen,
    /** How often a person came to a window, and so saw what is in it. */
    activations: () => activations,
    /** The agent goes on: another row, and everybody is told. */
    goOn: () => {
      rows = [...rows, { id: `row-${rows.length}` }];
      state = { ...state, revision: state.revision + 1 };
      for (const listener of states) listener(state);
      for (const listener of updates) listener({ revision: state.revision } as never);
    },
  };
}

/** A window of the real owner, and the app in it, which reads all when it starts and then listens. */
function open() {
  const store = standInStore();
  let viewChanges = 0;
  const windows = new WindowOwner(store.owner, { onViewChanged: () => (viewChanges += 1) });
  const clock = { now: 1_000 };
  const add = (id: number) => {
    const page = openStandInWindow(APP, id);
    const crashed = reopenCrashedPage(page.window, {
      url: APP,
      isLeaving: () => false,
      now: () => clock.now,
    });
    windows.add(page.window, crashed);
    page.window.once("closed", () => windows.remove(page.window));
    const app = {
      transcript: undefined as SelectedTranscriptRecord | undefined,
      revision: 0,
      wasSent: false,
      wrong: [] as string[],
    };
    page.frame.on("dom-ready", () => {
      if (page.shows() !== "app") return;
      Object.assign(app, {
        transcript: store.record(),
        revision: store.state().revision,
        wasSent: false,
      });
    });
    page.onSend((channel, value) => {
      if (page.is.closed || page.shows() !== "app") {
        app.wrong.push(`${channel} to ${page.is.closed ? "a closed window" : page.shows()}`);
        return;
      }
      if (!page.here()!.isReady) return;
      if (channel === desktopIpc.stateChanged) {
        app.revision = Math.max(app.revision, (value as DesktopAppState).revision);
      }
      if (channel !== desktopIpc.selectedTranscriptChanged) return;
      if (!("rows" in (value as object))) {
        app.transcript = value as SelectedTranscriptRecord;
        app.wasSent = true;
        return;
      }
      const patched = app.wasSent
        ? applySelectedTranscriptPatch(app.transcript!, value as SelectedTranscriptPatch)
        : undefined;
      if (patched) app.transcript = patched;
      else windows.resendSelectedTranscript(page.contents);
    });
    return { ...page, app, state: crashed.state };
  };
  return { store, windows, clock, add, viewChanges: () => viewChanges };
}

const load = async (page: StandInWindow) => {
  page.commit();
  page.ready();
  page.finish();
  await nextTick();
};
const crash = async (page: StandInWindow) => {
  page.crash();
  await nextTick();
};
/** Ends every read that has begun, and those that begin because of it. */
const endReads = async (store: ReturnType<typeof standInStore>) => {
  while (store.reads.length > 0) {
    store.reads.shift()!();
    await nextTick();
  }
};
const channels = (page: StandInWindow) => page.sent.map(({ channel }) => channel);
const threadsSent = (page: StandInWindow) =>
  page.sent.filter(({ channel }) => channel === desktopIpc.selectedTranscriptChanged);

const { error } = console;
test.beforeEach(() => {
  console.error = () => {};
});
test.afterEach(() => {
  console.error = error;
});

for (const [where, leave] of [
  [
    "the page with the button",
    async (page: StandInWindow) => (await crash(page), await crash(page), await load(page)),
  ],
  ["a page that is coming back", crash],
  [
    "a page that did not load",
    async (page: StandInWindow) => {
      await crash(page);
      page.fail();
      page.ready();
      page.finish();
      await nextTick();
    },
  ],
] as const)
  test(`nothing that is under way reaches ${where}`, async () => {
    const { store, windows, add } = open();
    const page = add(1);
    await load(page);
    store.goOn();
    let endAction = () => {};
    const action = windows.runStateAction(page.window, async () => {
      await new Promise<void>((resolve) => (endAction = resolve));
      return store.state();
    });
    await nextTick();
    expect(store.reads.length).toBeGreaterThan(0);
    const before = page.sent.length;

    await leave(page);
    page.is.crashed = false;
    endAction();
    await action;
    await windows.runImmediateStateAction(page.window, async () => store.state());
    store.goOn();
    page.window.emit("focus");
    await endReads(store);
    expect(channels(page).slice(before)).toEqual([]);
  });

test("a read from before a crash does not follow the whole thread after it", async () => {
  const { store, add } = open();
  const page = add(1);
  await load(page);
  store.goOn();
  const late = store.reads.splice(0);
  await crash(page);
  store.goOn();
  await load(page);
  await endReads(store);
  const before = threadsSent(page).length;
  expect(threadsSent(page).at(-1)!.value).toEqual(store.record());
  for (const end of late) end();
  await nextTick();
  expect(threadsSent(page)).toHaveLength(before);
  expect(page.app.transcript).toEqual(store.record());
});

test("of two reads for one page, the one that ends late does not undo the newer one", async () => {
  const { store, add } = open();
  const page = add(1);
  await load(page);
  store.goOn();
  const [older] = store.reads.splice(0);
  store.goOn();
  await endReads(store);
  older!();
  await nextTick();
  expect(page.app.transcript).toEqual(store.record());
  expect(store.seen()).toEqual(store.record());
});

test("a page that is back is sent the whole thread once, and then only what changed", async () => {
  const { store, add } = open();
  const page = add(1);
  await load(page);
  store.goOn();
  await endReads(store);
  await crash(page);
  const before = page.sent.length;
  // It is there and does not listen yet, so what it was sent now would be lost.
  page.commit();
  store.goOn();
  await endReads(store);
  expect(page.sent).toHaveLength(before);
  page.ready();
  page.finish();
  await endReads(store);
  const states = page.sent
    .slice(before)
    .filter(({ channel }) => channel === desktopIpc.stateChanged);
  // With the model catalog, which the page before had and this one does not.
  expect(states.map(({ value }) => "runtimeByWorkspace" in (value as object))).toEqual([true]);
  expect(threadsSent(page).at(-1)!.value).toEqual(store.record());
  const whole = threadsSent(page).length;
  store.goOn();
  await endReads(store);
  expect(threadsSent(page)).toHaveLength(whole + 1);
  expect(threadsSent(page).at(-1)!.value).toHaveProperty("rows");
});

test("an action whose window closed meanwhile still gives its result", async () => {
  const { store, windows, add } = open();
  const page = add(1);
  add(2);
  await load(page);
  let end = () => {};
  const action = windows.runStateAction(page.window, async () => {
    await new Promise<void>((resolve) => (end = resolve));
    return store.state();
  });
  await nextTick();
  page.close();
  end();
  expect((await action).revision).toBe(store.state().revision);
});

test("a draft that waited its turn is saved although its page crashed", async () => {
  const { windows, add } = open();
  const page = add(1);
  await load(page);
  page.crash();
  const saved: string[] = [];
  await windows.withComposerDraftPersistOrigin(page.contents, async () => void saved.push("text"));
  expect(saved).toEqual(["text"]);
});

test("a window counts as showing its thread until nothing is left, and is seen only with the app", async () => {
  const { windows, add, viewChanges } = open();
  const page = add(1);
  const counts = () => [
    windows.windowsShowing(THREAD).length,
    windows.foreground() !== null,
    windows.viewed() !== null,
  ];
  await load(page);
  expect(counts()).toEqual([1, true, true]);
  const before = viewChanges();
  await crash(page);
  expect([page.state(), ...counts()]).toEqual(["returning", 1, true, false]);
  await crash(page);
  await load(page);
  expect([page.state(), ...counts()]).toEqual(["sentence", 1, true, false]);
  await crash(page);
  expect([page.state(), ...counts()]).toEqual(["nothing", 0, false, false]);
  // The small bar hears of it too, so an empty window does not stay one.
  expect(viewChanges()).toBe(before + 4);
});

test("an answer between two pages is not seen before the next one is ready, and then it is", async () => {
  const { store, windows, add } = open();
  const page = add(1);
  page.is.focused = true;
  for (const leave of [() => page.start(APP), () => crash(page)]) {
    await load(page);
    await leave();
    page.commit();
    // It is there, but a person sees nothing in it, and it does not listen yet.
    expect(windows.pageOf(page.contents)?.isThere()).toBe(true);
    expect(windows.readyPageOf(page.window)).toBeUndefined();
    expect(windows.viewed()).toBeNull();
    expect(windows.windowsShowing(THREAD)).toEqual([page.window]);
    store.goOn();
    const before = store.activations();
    page.ready();
    expect(windows.viewed()).toBe(page.window);
    expect(store.activations()).toBe(before + 1);
    expect(page.app.revision).toBe(store.state().revision);
    page.finish();
    page.start(APP);
  }
});

test("a page that missed nothing is sent nothing, and a person who is there sees it", async () => {
  const { store, add } = open();
  const page = add(1);
  page.is.focused = true;
  for (const leave of [() => page.start(APP), () => crash(page)]) {
    await load(page);
    await endReads(store);
    const [sent, seen] = [page.sent.length, store.activations()];
    await leave();
    await load(page);
    await endReads(store);
    expect(page.sent).toHaveLength(sent);
    expect(store.activations()).toBe(seen + 1);
    page.start(APP);
  }
});

test("a draft is asked for only where the app is, and not waited for once its page is gone", async () => {
  const { windows, add } = open();
  const page = add(1);
  const flusher = new PendingComposerDraftFlusher(600_000, (window) => windows.readyPageOf(window));
  await load(page);
  let done = 0;
  const flush = async () => {
    const isSaved = await flusher.flush([page.window]);
    done += 1;
    return isSaved;
  };
  const first = flush();
  page.start(APP);
  await nextTick();
  expect(done).toBe(0);
  page.commit();
  // It never said that the draft is saved.
  expect(await first).toBe(false);
  expect(done).toBe(1);
  await crash(page);
  await crash(page);
  await load(page);
  const before = page.sent.length;
  expect(await flush()).toBe(true);
  expect([done, page.sent.length]).toEqual([2, before]);
});

test("a draft counts as saved only when its page says so in time", async () => {
  const { windows, add } = open();
  const [page, other] = [add(1), add(2)];
  await Promise.all([load(page), load(other)]);
  const flusher = new PendingComposerDraftFlusher(50, (window) => windows.readyPageOf(window));
  const asked = [page.window, other.window];
  const say = (first: number, one: boolean, two: boolean) => {
    flusher.acknowledge(page.window.webContents, first, one);
    flusher.acknowledge(other.window.webContents, first + 1, two);
  };
  const saved = flusher.flush(asked);
  say(1, true, true);
  expect(await saved).toBe(true);
  const failed = flusher.flush(asked);
  say(3, true, false);
  expect(await failed).toBe(false);
  const silent = flusher.flush(asked);
  flusher.acknowledge(page.window.webContents, 5, true);
  expect(await silent).toBe(false);
});

/** Any order of what a window, the agent and slow reads can do. In the end the app shows it all. */
async function follow(choose: (count: number) => number, length: number): Promise<void> {
  const { store, windows, add } = open();
  const page = add(1);
  page.is.focused = true;
  await load(page);
  await endReads(store);
  const told: string[] = [];
  /** When an answer came that nobody saw. */
  let unseenSince: number | undefined;
  const goOn = () => {
    // Without a window that counts, the person gets a notification instead.
    const isSeen = windows.viewed() !== null;
    if (!isSeen) unseenSince = store.activations();
    store.goOn();
    if (isSeen && !(page.runsApp() && page.app.revision === store.state().revision))
      page.app.wrong.push("an answer counted as seen, and the app did not get it");
  };
  for (let step = 0; step < length; step += 1) {
    const steps: [string, () => unknown][] = [
      ...stepsOf(page, APP),
      ["tick", nextTick],
      ["the agent goes on", goOn],
    ];
    if (store.reads.length > 0) steps.push(["oldest read ends", () => store.reads.shift()!()]);
    if (store.reads.length > 1) steps.push(["newest read ends", () => store.reads.pop()!()]);
    const [name, take] = steps[choose(steps.length)]!;
    told.push(name);
    await take();
    await Promise.resolve();
  }
  for (let round = 0; round < 3; round += 1) {
    await settleWindow(page);
    await endReads(store);
  }
  const wrong = [...page.app.wrong];
  if (!page.is.closed && page.shows() === "app") {
    const has = page.app.transcript?.transcript.length;
    if (has !== store.record().transcript.length) wrong.push(`the app has ${has} rows`);
    if (page.app.revision !== store.state().revision) wrong.push("the app has an old state");
    if (unseenSince === store.activations()) wrong.push("a person sees it, and it stays unread");
  }
  if (wrong.length > 0) throw new Error(`${wrong.join("; ")}: ${told.join(", ")}`);
}

test("no page is sent what is not for it, and the app misses nothing, in every order of five steps", async () => {
  test.setTimeout(120_000);
  expect(await everyOrder((choose) => follow(choose, 5))).toBeGreaterThan(4_000);
});

test("the same holds in long random orders", async () => {
  test.setTimeout(120_000);
  for (let seed = 1; seed <= 2_000; seed += 1) await follow(randomChoices(seed), 18);
});
