import { expect, test } from "@playwright/test";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type {
  DesktopAppState,
  QueuedComposerMessage,
  SessionRecord,
} from "../../contracts/desktop-state";
import { buildWorkspaceRecords } from "../../electron/application/app-store-utils";
import { applySessionEventState } from "../../electron/conversation/app-store-session-state";

const sessionRef = { workspaceId: "folder", sessionId: "thread" };
const at = "2027-01-01T00:00:00.000Z";
const message = (leftOver?: "notSent" | "unsure"): QueuedComposerMessage => ({
  id: "a",
  mode: "followUp",
  text: "A",
  attachments: [],
  createdAt: at,
  updatedAt: at,
  ...(leftOver ? { leftOver } : {}),
});
type Waiting = readonly QueuedComposerMessage[] | undefined;
const news = (waiting: Waiting) => new Map(waiting ? [["folder:thread", waiting]] : []);

/** The thread in the list after this, when it had the sign before or had none. */
function after(type: "sessionClosed" | "toolStarted", before: true | undefined, waiting: Waiting) {
  const session = { id: "thread", status: "idle", updatedAt: at, hasUnsentMessages: before };
  const state = { revision: 1, workspaces: [{ id: "folder", sessions: [session] }] };
  const event = { type, sessionRef, timestamp: at, reason: "manual" };
  const { workspaces } = applySessionEventState(
    state as unknown as DesktopAppState,
    event as unknown as SessionDriverEvent,
    new Map(),
    new Map(),
    new Map(),
    news(waiting),
  );
  return (workspaces[0]!.sessions[0] as SessionRecord).hasUnsentMessages;
}

test("the sign follows what waits in the thread, and stays while there is no news of that", () => {
  expect(after("toolStarted", undefined, [message("notSent")])).toBe(true);
  expect(after("toolStarted", undefined, [message("unsure")])).toBe(true);
  // This one is sent when its turn comes.
  expect(after("toolStarted", true, [message()])).toBeUndefined();
  expect(after("toolStarted", true, [])).toBeUndefined();
  expect(after("toolStarted", true, undefined)).toBe(true);
  expect(after("toolStarted", undefined, undefined)).toBeUndefined();
});

test("the sign is gone when the thread closes, because another copy of the app has it then", () => {
  expect(after("sessionClosed", true, undefined)).toBeUndefined();
});

test("the news of a thread counts more than a list that was read before it", () => {
  const listed = (hasUnsentMessages: true | undefined, waiting: Waiting) => {
    const none = new Map<string, never>();
    const folder = { workspaceId: "folder", path: "/folder", displayName: "Folder" };
    const [workspace] = buildWorkspaceRecords(
      [{ ...folder, lastOpenedAt: at, sortOrder: 0 }],
      [],
      [
        {
          sessionRef,
          workspaceId: "folder",
          title: "Thread",
          updatedAt: at,
          status: "idle",
          ...(hasUnsentMessages ? { hasUnsentMessages } : {}),
        },
      ],
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      news(waiting),
    );
    return workspace!.sessions[0]!.hasUnsentMessages;
  };
  expect(listed(true, undefined)).toBe(true);
  expect(listed(true, [])).toBeUndefined();
  expect(listed(undefined, [message("notSent")])).toBe(true);
  expect(listed(undefined, undefined)).toBeUndefined();
});
