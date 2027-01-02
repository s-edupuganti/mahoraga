import { expect, test } from "@playwright/test";
import { createConversationOwner } from "../../electron/conversation/app-store-composer";

const shown = { workspaceId: "w", sessionId: "shown" };
const other = { workspaceId: "w", sessionId: "other" };
const LATE = "Not stopped. Press Stop again.";

/**
 * `goingOn` is the run in the thread, if any. The driver stops that one and no other.
 * `whileStopping` runs while the app waits for that.
 */
function fixture(
  goingOn?: string,
  whileStopping?: () => unknown,
  whenNewsIsShown?: (end: () => void) => void,
) {
  let isOver = false;
  const errors = new Map([
    ["w:shown", "The model did not answer."],
    ["w:other", "An older error."],
  ]);
  const asked: unknown[] = [];
  const owner = createConversationOwner({
    initialize: async () => undefined,
    driver: {
      cancelCurrentRun: async (...args: unknown[]) => {
        asked.push(args);
        whileStopping?.();
        return args[1] === undefined || args[1] === goingOn;
      },
    },
    conversationState: { sessionErrorsBySession: errors },
    sessionFromState: () => ({ status: goingOn === undefined || isOver ? "idle" : "running" }),
    newsShown: async () => whenNewsIsShown?.(() => (isOver = true)),
    isSelectedSession: ({ sessionId }: typeof shown) => sessionId === shown.sessionId,
    clearConversationError: () => errors.delete("w:shown"),
    schedulePersistUiState: () => undefined,
    emit: () => ({}),
    withSessionError: async ({ workspaceId, sessionId }: typeof shown, error: string) =>
      errors.set(`${workspaceId}:${sessionId}`, error),
  } as never);
  return { owner, errors, asked };
}

test("a Stop takes its run to the driver, and clears only the error of its own thread", async () => {
  const { owner, errors, asked } = fixture("run-2");
  await owner.cancelCurrentRun(other, "run-2", LATE);
  expect(asked).toEqual([[other, "run-2"]]);
  expect([...errors]).toEqual([["w:shown", "The model did not answer."]]);
  await owner.cancelCurrentRun(shown, "run-2", LATE);
  expect([...errors]).toEqual([]);
});

test("a Stop for a run that has ended is told in its thread only while another run goes on", async () => {
  for (const [goingOn, whenLate, told] of [
    ["run-2", LATE, LATE],
    ["run-2", undefined, "An older error."],
    [undefined, LATE, "An older error."],
  ] as const) {
    const { owner, errors } = fixture(goingOn);
    await owner.cancelCurrentRun(other, "run-1", whenLate);
    expect(errors.get("w:other")).toBe(told);
    expect(errors.get("w:shown")).toBe("The model did not answer.");
  }
});

test("what comes up while a Stop waits for its run to end is still there after that", async () => {
  const { owner, errors } = fixture("run-2", (): unknown => errors.set("w:shown", LATE));
  await owner.cancelCurrentRun(shown, "run-2", LATE);
  expect(errors.get("w:shown")).toBe(LATE);
});

test("that a Stop came too late is said only once the news so far is shown, and if a run goes on then", async () => {
  const late = fixture("run-2", undefined, () => expect(late.errors.get("w:shown")).not.toBe(LATE));
  await late.owner.cancelCurrentRun(shown, "run-1", LATE);
  expect(late.errors.get("w:shown")).toBe(LATE);

  const over = fixture("run-2", undefined, (end) => end());
  await over.owner.cancelCurrentRun(shown, "run-1", LATE);
  expect(over.errors.get("w:shown")).toBe("The model did not answer.");
});
