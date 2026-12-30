import { expect, test } from "@playwright/test";
import {
  folderProgress,
  type FolderConfirmation,
  type FolderUpdate,
} from "../../electron/mahoraga/folder-progress";

const ids = {
  sessionId: "controller-session",
  requestId: "current-request",
  commandId: "command-4",
  confirmationId: "prompt-2",
};
const pending: FolderConfirmation = Object.freeze({ ...ids, startedAtMs: 10, deadlineMs: 50 });
const update = (kind: FolderUpdate["kind"], receivedAtMs = 20): FolderUpdate =>
  Object.freeze({ ...ids, kind, receivedAtMs });
const displayed = update("displayed");
const dispatched = update("dispatched", 40);
const progress = (...updates: FolderUpdate[]) => folderProgress(pending, updates, 45);

test("folder progress waits for evidence the native prompt appeared", () => {
  expect(progress()).toEqual({
    status: "preparing",
    text: "Checking the folder in TextEdit. Wait for Freefall’s prompt.",
  });
  expect(progress(update("hovered"))).toEqual(progress());
  expect(progress(displayed)).toEqual({
    status: "displayed",
    text: "Check the folder in TextEdit, then answer Freefall’s prompt.",
  });
  expect(progress(displayed, displayed, update("hovered"))).toEqual(progress(displayed));
  expect(progress(update("unavailable"))).toEqual({
    status: "unavailable",
    text: "Freefall couldn’t show the prompt. Bring Freefall into view and check the Save panel.",
  });
  expect(progress(update("declined"))?.status).toBe("uncertain");
  expect(progress(displayed, update("unavailable"))?.status).toBe("interrupted");
  expect(progress(dispatched)?.status).toBe("uncertain");
  expect(progress(displayed, update("declined"))).toEqual({
    status: "declined",
    text: "Folder selection was declined. Check the Save panel before starting a new request.",
  });
});

test("folder progress ignores stale updates and requires every part of the current identity", () => {
  expect(folderProgress(undefined, [displayed], 30)).toBeUndefined();
  for (const id of Object.keys(ids)) {
    const other = { [id]: "different" };
    expect(folderProgress({ ...pending, [id]: " " }, [displayed], 30)).toBeUndefined();
    expect(progress({ ...displayed, ...other })).toEqual(progress());
    expect(progress(displayed, { ...dispatched, ...other })).toEqual(progress(displayed));
    expect(progress(displayed, { ...update("declined"), ...other })).toEqual(progress(displayed));
  }
  for (const at of [9, 19, 46, Number.NaN, Infinity]) {
    expect(progress(displayed, update("declined", at))).toEqual(progress(displayed));
  }
  expect(progress(update("displayed", 9))).toEqual(progress());
  expect(folderProgress(pending, [displayed], 9)).toBeUndefined();
  expect(folderProgress(pending, [displayed], Number.NaN)).toBeUndefined();
  expect(folderProgress({ ...pending, deadlineMs: Infinity }, [displayed], 30)).toBeUndefined();
});

test("the server deadline expires a folder prompt even during hover and without a new reply", () => {
  const hovered = { ...update("hovered", 49), deadlineMs: 200 };
  const events = Object.freeze([displayed, hovered]);
  expect(folderProgress(pending, events, 49)).toEqual(progress(displayed));
  const expired = {
    status: "expired",
    text: "The folder prompt expired. Check the Save panel before starting a new request.",
  };
  expect(folderProgress(pending, events, 50)).toEqual(expired);
  expect(folderProgress(pending, [], 50)).toEqual(expired);
  for (const kind of ["dispatched", "declined", "displayed"] as const) {
    for (const at of [50, 51]) {
      expect(folderProgress(pending, [...events, update(kind, at)], 60)).toEqual(expired);
    }
  }
  expect(progress(displayed, update("expired"), dispatched)).toEqual(expired);
});

test("Stop, interruption and lost delivery cannot be undone by delayed folder replies", () => {
  for (const kind of ["stopped", "interrupted"] as const) {
    const stopped = update(kind, 30);
    const interrupted = {
      status: "interrupted",
      text: "Folder selection stopped. Check the active document and folder.",
    };
    expect(progress(stopped)).toEqual(interrupted);
    expect(progress(displayed, stopped, dispatched, update("displayed", 41))).toEqual(interrupted);
    expect(progress(displayed, dispatched, update(kind, 41))).toEqual(interrupted);
  }
  for (const kind of ["disconnected", "lost"] as const) {
    const uncertain = {
      status: "uncertain",
      text: "The folder may have changed. Inspect the Save panel before doing anything else.",
    };
    expect(progress(update(kind))).toEqual(uncertain);
    expect(progress(displayed, update(kind, 30), dispatched)).toEqual(uncertain);
    expect(progress(displayed, dispatched, update(kind, 41))).toEqual(uncertain);
  }
  for (const events of [[update("unavailable")], [displayed, update("declined")]]) {
    expect(folderProgress(pending, [...events, dispatched], 60)).toEqual(progress(...events));
  }
});

test("direct and delegated folder progress share only status and guidance, with no Save verdict", () => {
  const direct = { ...pending, commandId: "screen_do/1" };
  const delegated = { ...pending, commandId: "screen_work/1/2" };
  const receipt = { path: "/synthetic/target", input: "synthetic text", status: "saved" };
  const events = [direct, delegated].flatMap(({ commandId }) => [
    { ...displayed, commandId, ...receipt },
    { ...dispatched, commandId, ...receipt },
    { ...dispatched, commandId },
    { ...update("displayed", 41), commandId },
  ]);
  for (const current of [direct, delegated]) {
    const view = folderProgress(current, events, 60);
    expect(view).toEqual({
      status: "checking",
      text: "Checking the selected folder and filename. Wait for verification.",
    });
    expect(folderProgress(current, events, 60)).toEqual(view);
  }
});
