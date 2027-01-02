import { appendFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import {
  applySelectedTranscriptPatch,
  type AppView,
  type SelectedTranscriptPatch,
  type SelectedTranscriptRecord,
} from "../../contracts/desktop-state";
import { desktopIpc } from "../../contracts/ipc";
import { WindowOwner } from "../../electron/windows/window-owner";
import { reopenCrashedPage } from "../../electron/windows/crashed-page";
import { openStandInWindow } from "../helpers/stand-in-window";
import type { BrowserWindow } from "electron";
import type { SessionDriverEvent, SessionRef } from "@pi-gui/session-driver";
import type { DesktopAppStore } from "../../electron/application/app-store";
import { seedNamedTextSessionFixture } from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";
import { appendMessagesToSessionFile } from "../helpers/session-file";

const HOUR = 3_600_000;
/** When the person last looked at the thread. Its answer is an hour old. */
const BEFORE_ITS_ANSWER = 2 * HOUR;
const AFTER_ITS_ANSWER = HOUR / 2;

/**
 * The real store and the real Pi on a throwaway folder, with a thread that was in view when the app
 * was closed. That it is opened at the start is news of it, which a window shows.
 */
const desktop = resolve(__dirname, "../..");
const agentDirBefore = process.env.PI_CODING_AGENT_DIR;
let folder: string;
let store: DesktopAppStore | undefined;
// One driver module per worker, as in the app. Each import registers an exit listener.
let Store: typeof DesktopAppStore;

test.beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "restored-unread-")));
  process.env.PI_CODING_AGENT_DIR = join(folder, "agent");
});

test.afterEach(async () => {
  // Nothing is saved any more once the folder is gone.
  await store?.flushPersistence();
  await store?.releaseSessionLeases();
  store = undefined;
  if (agentDirBefore === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = agentDirBefore;
  await rm(folder, { recursive: true, force: true });
});

/** Pi is an ES module, which a file compiled for a test cannot load. So the store is made one too. */
async function loadStore(): Promise<typeof DesktopAppStore> {
  const electron = join(folder, "electron.mjs");
  await writeFile(electron, "export const nativeImage = undefined;");
  const outfile = join(folder, "store.mjs");
  buildSync({
    entryPoints: [join(desktop, "electron/application/app-store.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    external: ["@earendil-works/*"],
    alias: { electron },
  });
  await symlink(join(desktop, "../../node_modules"), join(folder, "node_modules"), "junction");
  const loaded = (await import(pathToFileURL(outfile).href)) as {
    readonly DesktopAppStore: typeof DesktopAppStore;
  };
  return loaded.DesktopAppStore;
}

const openWindow: Partial<BrowserWindow> = {
  isDestroyed: () => false,
  isMinimized: () => false,
  isVisible: () => true,
  isFocused: () => false,
};

/** Starts the app with the thread in view, and waits for the first news of it. */
async function restore(lastViewed: number) {
  const workspaceId = join(folder, "garden");
  await mkdir(workspaceId);
  const { sessionId } = await seedNamedTextSessionFixture(join(folder, "agent"), workspaceId, {
    title: "Garden",
    userText: "Question",
    assistantText: "Answer",
    at: Date.now() - HOUR,
  });
  await writeFile(
    join(folder, "ui-state.json"),
    JSON.stringify({
      selectedWorkspaceId: workspaceId,
      selectedSessionId: sessionId,
      activeView: "threads",
      lastViewedAtBySession: {
        [`${workspaceId}:${sessionId}`]: new Date(Date.now() - lastViewed),
      },
    }),
  );
  Store ??= await loadStore();
  let view: AppView = "threads";
  const started = new Store({
    userDataDir: folder,
    initialWorkspacePaths: [workspaceId],
    isSessionShown: () => view === "threads",
    getWindow: () => openWindow as BrowserWindow,
  });
  store = started;
  const news = new Promise<SessionDriverEvent>((resolve) => {
    started.subscribeToSessionEvents((event) => resolve(event));
  });
  await started.initialize();
  const isUnread = async () =>
    (await started.getState()).workspaces
      .flatMap(({ sessions }) => sessions)
      .find(({ id }) => id === sessionId)?.hasUnseenUpdate;
  const first = await news;
  const tellMore = async () => {
    if (!("snapshot" in first) || !first.snapshot) throw new Error(`No snapshot in ${first.type}`);
    const updatedAt = new Date().toISOString();
    await started.emitTestSessionEvent({
      type: "sessionUpdated",
      sessionRef: first.sessionRef,
      timestamp: updatedAt,
      snapshot: { ...first.snapshot, updatedAt },
    });
  };
  const goTo = async (next: AppView) => {
    view = next;
    await started.setActiveView(next);
  };
  return { started, thread: { workspaceId, sessionId }, isUnread, tellMore, goTo };
}

function nextRunEnd(started: DesktopAppStore) {
  return new Promise<"runCompleted" | "runFailed">((resolve) => {
    const unsubscribe = started.subscribeToSessionEvents(({ type }) => {
      if (type !== "runCompleted" && type !== "runFailed") return;
      unsubscribe();
      resolve(type);
    });
  });
}

/** A scheduled task writes in the thread, and a model of this computer answers it. */
async function runTask(started: DesktopAppStore, target: SessionRef) {
  const at = new Date(Date.now() + HOUR);
  await started.createScheduledTask({
    title: "Water",
    instruction: "Water the garden",
    schedule: { kind: "once", at: at.toISOString() },
    target: { kind: "existing-thread", ...target },
  });
  const ended = nextRunEnd(started);
  await started.fireDueScheduledTasks(at);
  expect(await ended).toBe("runCompleted");
}

async function useScriptedModel(wait?: Promise<void>) {
  const server = await startScriptedOpenAiServer(async () => {
    await wait;
    return { text: "Watered." };
  });
  const agent = join(folder, "agent");
  await mkdir(agent, { recursive: true });
  const scripted = {
    baseUrl: server.baseUrl,
    api: "openai-completions",
    apiKey: "unused",
    models: [{ id: "scripted" }],
  };
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { scripted } }));
  await writeFile(
    join(agent, "settings.json"),
    JSON.stringify({ defaultProvider: "scripted", defaultModel: "scripted" }),
  );
  return server;
}

test("an answer that nobody looked at stays unread while its thread opens at the start, until it is chosen", async () => {
  const { started, thread, isUnread } = await restore(BEFORE_ITS_ANSWER);
  expect(await isUnread()).toBe(true);
  await started.selectSessionFast(thread);
  expect(await isUnread()).toBe(false);
});

for (const wasUnread of [false, true])
  test(`what a scheduled task does in a restored thread in view that was ${wasUnread ? "not " : ""}read leaves it so`, async () => {
    const server = await useScriptedModel();
    try {
      const { started, thread, isUnread } = await restore(
        wasUnread ? BEFORE_ITS_ANSWER : AFTER_ITS_ANSWER,
      );
      expect(await isUnread()).toBe(wasUnread);
      await runTask(started, thread);
      expect(await isUnread()).toBe(wasUnread);
    } finally {
      await server.close();
    }
  });

test("what comes in a restored thread after a person marked it as read is seen", async () => {
  const { started, thread, isUnread, tellMore } = await restore(BEFORE_ITS_ANSWER);
  await started.markSessionRead(thread);
  await tellMore();
  expect(await isUnread()).toBe(false);
});

for (const wasUnread of [false, true])
  test(`coming back from Settings ${wasUnread ? "leaves the mark of a restored thread that was not read" : "shows what came meanwhile in a restored thread that was read"}`, async () => {
    const { isUnread, tellMore, goTo } = await restore(
      wasUnread ? BEFORE_ITS_ANSWER : AFTER_ITS_ANSWER,
    );
    await goTo("settings");
    await tellMore();
    expect(await isUnread()).toBe(true);
    await goTo("threads");
    expect(await isUnread()).toBe(wasUnread);
  });

test("focus shows a saved message once while the running event waits in the queue", async () => {
  let answer = () => {};
  const waiting = new Promise<void>((resolve) => (answer = resolve));
  const server = await useScriptedModel(waiting);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    const { started, thread } = await restore(AFTER_ITS_ANSWER);
    const key = `${thread.workspaceId}:${thread.sessionId}`;
    const events = started["sessionEventQueues"];
    await events.get(key);
    // A slow earlier event keeps the store from learning that Pi is running.
    events.set(key, held);
    const ended = nextRunEnd(started);
    const sending = started.submitComposer(thread, "Water the garden");
    await expect.poll(() => server.requests.length).toBeGreaterThan(0);
    expect(events.get(key)).not.toBe(held);
    const stat = started["statSelectedTranscriptFile"].bind(started);
    started["statSelectedTranscriptFile"] = async (ref) => {
      const file = await stat(ref);
      // Allow focus to see the changed file before the queued events get their turn.
      setImmediate(release);
      return file;
    };
    await started["reloadSelectedTranscriptIfChangedOnFocus"](thread.workspaceId);
    release();
    const shown = await started.getSelectedTranscript();
    answer();
    await sending;
    expect(await ended).toBe("runCompleted");
    expect(
      shown?.transcript.filter((row) => row.kind === "message" && row.text === "Water the garden"),
    ).toHaveLength(1);
  } finally {
    release();
    answer();
    await server.close();
  }
});

test("focus does not replace an answer that arrived during the transcript read", async () => {
  const server = await useScriptedModel();
  try {
    const { started, thread } = await restore(AFTER_ITS_ANSWER);
    const key = `${thread.workspaceId}:${thread.sessionId}`;
    const events = started["sessionEventQueues"];
    await events.get(key);
    // Make focus read again, then finish an entire turn before that read returns.
    const stats = started["selectedTranscriptFileStats"];
    stats.delete(key);
    const driver = started["driver"];
    const read = driver.transcriptForDisplay.bind(driver);
    driver.transcriptForDisplay = async (ref) => {
      driver.transcriptForDisplay = read;
      const old = await read(ref);
      // The store queue can be empty while the driver still has the answer to deliver.
      const ended = nextRunEnd(started);
      await started.submitComposer(thread, "Water the garden");
      expect(await ended).toBe("runCompleted");
      return old;
    };
    await started["reloadSelectedTranscriptIfChangedOnFocus"](thread.workspaceId);
    const shown = await started.getSelectedTranscript();
    expect(shown?.transcript).toContainEqual(
      expect.objectContaining({ role: "assistant", text: "Watered." }),
    );
    expect(stats.has(key)).toBe(false);
  } finally {
    await server.close();
  }
});

async function branchElsewhere(started: DesktopAppStore, thread: SessionRef) {
  const file = await started.sessionFilePath(thread);
  if (!file) throw new Error("No thread file");
  const place = {
    type: "custom",
    id: "another",
    parentId: null,
    timestamp: new Date().toISOString(),
    customType: "another",
  };
  await appendFile(file, `${JSON.stringify(place)}\n`);
  await appendMessagesToSessionFile(file, [
    { role: "user", text: "Question there" },
    { role: "assistant", text: "Answer there" },
  ]);
}

test("a branch read on focus but never shown still warns before sending", async () => {
  const server = await useScriptedModel();
  try {
    const { started, thread } = await restore(AFTER_ITS_ANSWER);
    const key = `${thread.workspaceId}:${thread.sessionId}`;
    const events = started["sessionEventQueues"];
    await events.get(key);
    await branchElsewhere(started, thread);

    // The queued notice changes the shown rows after focus reads the other branch.
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const driver = started["driver"];
    const read = driver.transcriptForDisplay.bind(driver);
    driver.transcriptForDisplay = async (ref) => {
      driver.transcriptForDisplay = read;
      const rows = await read(ref);
      release();
      return rows;
    };
    events.set(
      key,
      held.then(() => started.tellThread(thread, "Notice")),
    );
    await started["reloadSelectedTranscriptIfChangedOnFocus"](thread.workspaceId);
    const shown = async () =>
      (await started.getSelectedTranscript())?.transcript.flatMap((row) =>
        row.kind === "message" ? [row.text] : [],
      );
    expect(await shown()).toEqual(["Question", "Answer"]);
    await started.updateComposerDraft(thread, "Next question");
    const result = await started.submitComposer(thread, "Next question");
    expect(server.requests).toHaveLength(0);
    expect(result.lastError).toContain("from an earlier place, so nothing was sent");
    expect(result.composerDraft).toBe("Next question");
    await events.get(key);
    expect(await shown()).toEqual(["Question there", "Answer there"]);
    await started.submitComposer(thread, "Next question");
    expect(server.requests).toHaveLength(1);
  } finally {
    await server.close();
  }
});

test("focus tells the window about a new branch before the file check can hold it up", async () => {
  const server = await useScriptedModel();
  try {
    const { started, thread } = await restore(AFTER_ITS_ANSWER);
    await started["sessionEventQueues"].get(`${thread.workspaceId}:${thread.sessionId}`);
    let shown: string[] = [];
    await new Promise<void>((ready) => {
      started.subscribeToSelectedTranscript((payload) => {
        shown =
          payload?.transcript.flatMap((row) => (row.kind === "message" ? [row.text] : [])) ?? [];
        if (payload) started.markTranscriptSeen(payload);
        ready();
      });
    });
    expect(shown).toEqual(["Question", "Answer"]);
    await branchElsewhere(started, thread);

    // A send can reach main while it is still looking up the file. Only the listener sees what
    // was sent to the window. Reading the cache here would already give the other branch.
    let beforeSend: string[] | undefined;
    const record = started["recordSelectedTranscriptFileStat"].bind(started);
    started["recordSelectedTranscriptFileStat"] = async (ref) => {
      started["recordSelectedTranscriptFileStat"] = record;
      beforeSend = shown;
      await started.submitComposer(thread, "Next question");
      await record(ref);
    };
    await started["reloadSelectedTranscriptIfChangedOnFocus"](thread.workspaceId);
    expect({ beforeSend, requests: server.requests.length }).toEqual({
      beforeSend: ["Question there", "Answer there"],
      requests: 1,
    });
  } finally {
    await server.close();
  }
});

/** Keep the open Pi session, but make the next store read the first one for this branch. */
async function firstLoadElsewhere() {
  const { started, thread } = await restore(AFTER_ITS_ANSWER);
  const windows = new WindowOwner(started);
  // Hold automatic pushes. Each window gets its turn explicitly below.
  windows["publishTranscriptSoon"] = () => {};
  const open = (id: number) => {
    const url = "file:///app/index.html";
    const page = openStandInWindow(url, id);
    const { window, contents } = page;
    windows.add(window, reopenCrashedPage(window, { url, isLeaving: () => false }));
    page.commit();
    page.ready();
    page.finish();
    let shown: SelectedTranscriptRecord | null = null;
    let pushed = false;
    page.onSend((channel, value) => {
      if (channel !== desktopIpc.selectedTranscriptChanged) return;
      pushed = true;
      const update = value as SelectedTranscriptRecord | SelectedTranscriptPatch;
      shown = "rows" in update ? (applySelectedTranscriptPatch(shown, update) ?? null) : update;
    });
    return {
      window,
      close: () => {
        page.close();
        windows.remove(window);
      },
      reload: () => {
        page.start(url);
        page.commit();
        page.ready();
        page.finish();
      },
      goTo: async (view: AppView) => {
        await windows.runStateAction(window, () => started.setActiveView(view));
      },
      push: () => windows["publishTranscript"](window),
      pull: async () => {
        const reply = await windows.transcriptForSender(contents);
        // Like desktop hydration, ignore the initial reply once a push has won.
        if (!pushed) shown = reply;
      },
      messages: () =>
        shown?.transcript.flatMap((row) => (row.kind === "message" ? [row.text] : [])),
    };
  };
  const a = open(1);
  const b = open(2);
  await b.push();
  expect(b.messages()).toEqual(["Question", "Answer"]);
  const key = `${thread.workspaceId}:${thread.sessionId}`;
  await started["sessionEventQueues"].get(key);
  await branchElsewhere(started, thread);
  started["sessionState"].loadedTranscriptKeys.delete(key);
  started["sessionState"].transcriptCache.delete(key);
  await started.updateComposerDraft(thread, "Next question");
  const duringFileCheck = (work: () => void | Promise<void>) => {
    const record = started["recordSelectedTranscriptFileStat"].bind(started);
    started["recordSelectedTranscriptFileStat"] = async (ref) => {
      started["recordSelectedTranscriptFileStat"] = record;
      await work();
      await record(ref);
    };
  };
  return { started, thread, key, a, b, windows, duringFileCheck };
}

for (const when of [
  "during the first file check",
  "after a background read",
  "behind Settings",
  "while minimized",
  "after the page reloaded",
  "after a push won over the initial reply",
  "after leaving the thread during the read",
  "after the rows were replaced",
]) {
  test(`sending ${when} keeps the draft when the first load found another branch`, async () => {
    const server = await useScriptedModel();
    try {
      const { started, thread, key, a, b, duringFileCheck } = await firstLoadElsewhere();
      const send = async () => {
        const result = await started.submitComposer(thread, "Next question");
        expect(server.requests).toHaveLength(0);
        expect(result.lastError).toContain("from an earlier place, so nothing was sent");
        expect(result.composerDraft).toBe("Next question");
      };
      switch (when) {
        case "during the first file check": {
          let tried = false;
          duringFileCheck(async () => {
            tried = true;
            await send();
          });
          await a.pull();
          expect(tried).toBe(true);
          return;
        }
        case "behind Settings":
          await a.goTo("settings");
          await a.push();
          break;
        case "after a push won over the initial reply":
          await b.pull();
          expect(b.messages()).toEqual(["Question", "Answer"]);
          break;
        case "after the page reloaded":
          duringFileCheck(a.reload);
          await a.pull();
          break;
        case "while minimized":
          a.window.isMinimized = () => true;
          await a.pull();
          break;
        case "after leaving the thread during the read":
          duringFileCheck(() => a.goTo("settings"));
          await a.pull();
          await a.goTo("threads");
          break;
        case "after the rows were replaced":
          await started["ensureTranscriptLoaded"](thread);
          started["sessionState"].transcriptCache.set(key, []);
          await a.pull();
          expect(a.messages()).toEqual([]);
          break;
        case "after a background read":
          await started["ensureTranscriptLoaded"](thread);
          started.publishSelectedTranscript();
          break;
      }
      await send();
    } finally {
      await server.close();
    }
  });
}

for (const via of ["initial reply", "push", "push after a notice", "return from Settings"]) {
  test(`a first load handed to the window by ${via} allows one send without another warning`, async () => {
    const server = await useScriptedModel();
    try {
      const { started, thread, a } = await firstLoadElsewhere();
      await started["ensureTranscriptLoaded"](thread);
      if (via === "push after a notice") await started.tellThread(thread, "Notice");
      if (via === "return from Settings") {
        await a.goTo("settings");
        await a.push();
        await a.goTo("threads");
      }
      if (via === "initial reply") await a.pull();
      else await a.push();
      expect(a.messages()).toEqual(["Question there", "Answer there"]);
      const result = await started.submitComposer(thread, "Next question");
      expect(result.lastError).toBeUndefined();
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
}

for (const via of ["push", "initial reply"]) {
  test(`a discarded ${via} leaves the other window on the old branch`, async () => {
    const server = await useScriptedModel();
    try {
      const { started, thread, a, b, windows, key, duringFileCheck } = await firstLoadElsewhere();
      duringFileCheck(a.close);
      if (via === "push") await a.push();
      else await a.pull();
      expect(windows.windowsShowing(thread)).toEqual([b.window]);
      expect(b.messages()).toEqual(["Question", "Answer"]);
      const result = await started.submitComposer(thread, "Next question");
      expect(server.requests).toHaveLength(0);
      expect(result.lastError).toContain("from an earlier place, so nothing was sent");
      expect(result.composerDraft).toBe("Next question");
      await started["sessionEventQueues"].get(key);
      await b.push();
      expect(b.messages()).toEqual(["Question there", "Answer there"]);
      await started.submitComposer(thread, "Next question");
      expect(server.requests).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
}
