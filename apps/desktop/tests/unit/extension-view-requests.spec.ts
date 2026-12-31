import { expect, test } from "@playwright/test";
import { createJiti } from "jiti";
import { desktopIpc } from "../../contracts/ipc";
import type { DesktopExtensionViewOwner } from "../../electron/extensions/extension-view-owner";
import type { MainFrameHandler } from "../../electron/ipc/main-frame-ipc";
import { reopenCrashedPage } from "../../electron/windows/crashed-page";
import { nextTick, openStandInWindow } from "../helpers/stand-in-window";

// The desktop Playwright harness uses CommonJS; Chord's public entry is ESM-only.
const jiti = createJiti(__filename);
let registerExtensionViewRequests: typeof import("../../electron/ipc/extension-view-requests").registerExtensionViewRequests;
test.beforeAll(async () => {
  ({ registerExtensionViewRequests } = await jiti.import<
    typeof import("../../electron/ipc/extension-view-requests")
  >("../../electron/ipc/extension-view-requests.ts"));
});

const { error } = console;
test.beforeEach(() => {
  console.error = () => {};
});
test.afterEach(() => {
  console.error = error;
});

const APP = "file:///app/index.html";
const target = { workspaceId: "w", sessionId: "s" };

/** The handlers over a window with the app in it, and an owner that only keeps its connections. */
function open() {
  const page = openStandInWindow(APP);
  const crashed = reopenCrashedPage(page.window, { url: APP, isLeaving: () => false });
  const connections = new Map<string, (message: unknown) => void>();
  let endAction = () => {};
  let publish = (_target: unknown) => {};
  const owner = {
    subscribe: (listener: typeof publish) => (publish = listener),
    listViews: () => [],
    openConnection: (_input: unknown, send: (message: unknown) => void) => {
      const connectionId = `view-${connections.size + 1}`;
      connections.set(connectionId, send);
      return Promise.resolve({ connectionId, frameUrl: "" });
    },
    closeSender: () => connections.clear(),
    getConnectionContext: () => ({}),
    invokeHostAction: () => new Promise<void>((resolve) => (endAction = resolve)),
  };
  const handlers = new Map<string, (input: never, request: never) => unknown>();
  const handle: MainFrameHandler = (channel, decode, handler) => {
    handlers.set(channel, (input) => handler(decode(input), { contents: page.contents } as never));
  };
  registerExtensionViewRequests(
    handle,
    { targetForSender: () => target, pageOf: () => crashed.app() },
    owner as unknown as DesktopExtensionViewOwner,
  );
  return {
    ...page,
    connections,
    publish: () => publish(target),
    endAction: () => endAction(),
    ask: (channel: string, input: unknown) =>
      Promise.resolve(handlers.get(channel)!(input as never, undefined as never)),
    openView: () =>
      handlers.get(desktopIpc.openExtensionView)!(
        { target, extensionId: "e", viewId: "v" } as never,
        undefined as never,
      ),
  };
}

test("a view that the page before opened at the last moment does not reach the next page", async () => {
  const page = open();
  page.commit();
  await page.openView();
  const send = [...page.connections.values()][0]!;
  send("first");
  page.start(APP);
  await page.openView();
  const late = [...page.connections.values()].at(-1)!;
  page.commit();
  expect(page.connections.size).toBe(0);
  const before = page.sent.length;
  late("late");
  expect(before).toBe(1);
  expect(page.sent).toHaveLength(before);
});

test("the result of an action goes only to the page that asked for it", async () => {
  const page = open();
  page.commit();
  const act = () =>
    page.ask(desktopIpc.sendExtensionViewMessage, {
      connectionId: "view-1",
      message: {
        type: "host-action",
        requestId: "r",
        action: { type: "openUrl", url: "https://example.com" },
      },
    });
  const first = act();
  page.endAction();
  await first;
  expect(page.sent).toHaveLength(1);
  const second = act();
  page.start(APP);
  page.commit();
  page.endAction();
  await second;
  expect(page.sent).toHaveLength(1);
});

test("the page with the button is not told which views a thread has", async () => {
  const page = open();
  page.commit();
  await page.ask(desktopIpc.listExtensionViews, target);
  page.publish();
  expect(page.sent).toHaveLength(1);
  page.crash();
  await nextTick();
  page.crash();
  await nextTick();
  page.commit();
  expect(page.shows()).toBe("sentence");
  page.publish();
  expect(page.sent).toHaveLength(1);
});
