import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { buildSync } from "esbuild";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type { DesktopAppStore } from "../../electron/application/app-store";
import { seedNamedTextSessionFixture } from "../helpers/electron-app";

/**
 * The real store and the real Pi on a throwaway folder, with a thread that was in view when the app
 * was closed. That it is opened at the start is news of it, which a window shows.
 */
const desktop = resolve(__dirname, "../..");
const agentDirBefore = process.env.PI_CODING_AGENT_DIR;
let folder: string;
let store: DesktopAppStore | undefined;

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

/** Starts the app with the thread in view, and waits for the first news of it. */
async function restore(lastViewedAt: number) {
  const workspaceId = join(folder, "garden");
  await mkdir(workspaceId);
  const { sessionId } = await seedNamedTextSessionFixture(join(folder, "agent"), workspaceId, {
    title: "Garden",
    userText: "Question",
    assistantText: "Answer",
  });
  await writeFile(
    join(folder, "ui-state.json"),
    JSON.stringify({
      selectedWorkspaceId: workspaceId,
      selectedSessionId: sessionId,
      activeView: "threads",
      lastViewedAtBySession: { [`${workspaceId}:${sessionId}`]: new Date(lastViewedAt) },
    }),
  );
  const Store = await loadStore();
  const started = new Store({
    userDataDir: folder,
    initialWorkspacePaths: [workspaceId],
    isSessionShown: () => true,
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
    const updatedAt = new Date(Date.now() + 120_000).toISOString();
    await started.emitTestSessionEvent({
      type: "sessionUpdated",
      sessionRef: first.sessionRef,
      timestamp: updatedAt,
      snapshot: { ...first.snapshot, updatedAt },
    });
  };
  return { started, thread: { workspaceId, sessionId }, isUnread, tellMore };
}

test("an answer that nobody looked at stays unread while its thread opens at the start, until it is chosen", async () => {
  const { started, thread, isUnread } = await restore(Date.now() - 60_000);
  expect(await isUnread()).toBe(true);
  await started.selectSessionFast(thread);
  expect(await isUnread()).toBe(false);
});

test("what comes in a restored thread that was read is seen, as a window shows it", async () => {
  const { isUnread, tellMore } = await restore(Date.now() + 60_000);
  expect(await isUnread()).toBe(false);
  await tellMore();
  expect(await isUnread()).toBe(false);
});

test("to send again in a restored thread is to look at it", async () => {
  const { started, thread, isUnread, tellMore } = await restore(Date.now() - 60_000);
  await tellMore();
  expect(await isUnread()).toBe(true);
  await started.resendWithModel(thread, "acme", "one");
  await tellMore();
  expect(await isUnread()).toBe(false);
});
