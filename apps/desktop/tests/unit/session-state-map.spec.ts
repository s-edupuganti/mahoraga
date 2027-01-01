import { expect, test } from "@playwright/test";
import type { ComposerAttachment } from "../../contracts/desktop-state";

let SessionStateMap: typeof import("../../electron/conversation/session-state-map").SessionStateMap;

test.beforeAll(() => {
  const loadedBefore = new Set(Object.keys(require.cache));
  // It needs Pi, which can only be imported, and nothing here uses it.
  require.cache[require.resolve("@pi-gui/pi-sdk-driver")] = { exports: {} } as NodeJS.Module;
  ({ SessionStateMap } =
    require("../../electron/conversation/session-state-map") as typeof import("../../electron/conversation/session-state-map"));
  for (const path of Object.keys(require.cache)) {
    if (!loadedBefore.has(path)) delete require.cache[path];
  }
});

const picture = (id: string): ComposerAttachment => ({
  id,
  kind: "image",
  name: `${id}.png`,
  mimeType: "image/png",
  data: "data",
});
// A folder can have a colon in its name, and one more folder can begin like it.
const REMOVED = "/folders/removed:1";
const thread = `${REMOVED}:thread`;
const listed = new Set(["/folders/removed", "/folders/stays"]);

test("only what is written in a box stays of a thread whose folder is not listed", () => {
  const map = new SessionStateMap();
  let unsubscribed = 0;
  map.composerDraftsBySession.set(thread, "Not sent yet");
  map.composerAttachmentsBySession.set(thread, [picture("one")]);
  map.pinnedAtBySession.set(thread, "2027-01-01T00:00:00.000Z");
  map.transcriptCache.set(thread, []);
  map.sessionSubscriptions.set(thread, () => void (unsubscribed += 1));

  expect(map.prune(new Set(), listed)).toBe(true);
  // Once more, as with every later refresh.
  expect(map.prune(new Set(), listed)).toBe(false);

  expect(map.composerDraftsBySession.get(thread)).toBe("Not sent yet");
  expect(map.composerAttachmentsBySession.get(thread)).toEqual([picture("one")]);
  expect(map.pinnedAtBySession.size).toBe(0);
  expect(map.transcriptCache.size).toBe(0);
  expect(unsubscribed).toBe(1);
});

test("nothing stays of a thread that its listed folder does not have any more", () => {
  const map = new SessionStateMap();
  map.composerDraftsBySession.set(thread, "Not sent yet");
  map.composerAttachmentsBySession.set(thread, [picture("one")]);

  expect(map.prune(new Set(), new Set([...listed, REMOVED]))).toBe(true);

  expect(map.composerDraftsBySession.size).toBe(0);
  expect(map.composerAttachmentsBySession.size).toBe(0);
});

test("the draft that a change to a waiting message put aside stays too", () => {
  const map = new SessionStateMap();
  map.composerDraftsBySession.set(thread, "Waiting, changed");
  map.composerAttachmentsBySession.set(thread, [picture("waiting")]);
  map.queuedComposerEditsBySession.set(thread, {
    messageId: "waiting",
    restoreDraft: "Written before",
    restoreAttachments: [picture("before")],
  });

  map.prune(new Set(), listed);
  map.prune(new Set(), listed);

  expect(map.composerDraftsBySession.get(thread)).toBe("Waiting, changed\n\nWritten before");
  expect(map.composerAttachmentsBySession.get(thread)).toEqual([
    picture("waiting"),
    picture("before"),
  ]);
  expect(map.queuedComposerEditsBySession.size).toBe(0);
});
