import { expect, test } from "@playwright/test";
import { nextQuestion, type ShownQuestion } from "../../src/features/extensions/shown-question";

const question = (requestId: string) =>
  ({ kind: "confirm", requestId, title: requestId, message: "Go on?" }) as const;
const news = (pending: string, ended = "") => ({
  pendingDialogs: [...pending].map(question),
  endedDialogs: [...ended].map((requestId) => ({ requestId, title: requestId })),
});
/** Goes through all of this, and says after each what the window shows. A star says: it is over. */
function windowThat(...steps: readonly (ReturnType<typeof news> | "is seen" | "says no")[]) {
  let shown: ShownQuestion | undefined;
  let ui: ReturnType<typeof news> | undefined;
  return steps.map((step) => {
    if (typeof step !== "string") ui = step;
    else if (step === "is seen") shown = { ...shown!, wasSeen: true };
    else shown = { ...shown!, isClosed: true };
    shown = nextQuestion(shown, ui);
    // The same news again changes nothing.
    expect(nextQuestion(shown, structuredClone(ui))).toBe(shown);
    return `${shown.dialog?.requestId ?? "-"}${shown.hasEnded ? "*" : ""}`;
  });
}

test("questions come one after the other", () => {
  expect(windowThat(news(""), news("a"), "is seen", news("ab"), news("b"), news(""))).toEqual([
    "-",
    "a",
    "a",
    "a",
    "b",
    "-",
  ]);
});

test("one that ended on the screen stays until it is closed, whatever else happens", () => {
  expect(
    windowThat(news("a"), "is seen", news("bc", "a"), news("c", "ab"), "says no", news("", "abc")),
  ).toEqual(["a", "a", "a*", "a*", "c", "c*"]);
  // Even when the one behind it ends in the same moment, or nothing is known of them any more.
  expect(windowThat(news("ab"), "is seen", news("", "ab"), news(""), "says no")).toEqual([
    "a",
    "a",
    "a*",
    "a*",
    "-",
  ]);
});

test("one that nobody could see never covers one that waits", () => {
  // Over in a thread that was not open.
  expect(windowThat(news("b", "a"), news("", "a"))).toEqual(["b", "-"]);
  expect(windowThat(news("", "a"), news("b", "a"))).toEqual(["-", "b"]);
  // Over in a window that could not be seen.
  expect(windowThat(news("ab"), news("b", "a"), news("", "a"))).toEqual(["a", "b", "-"]);
  expect(windowThat(news("a"), news("", "a"), news("b", "a"))).toEqual(["a", "a*", "b"]);
  // Over before it could be drawn.
  expect(windowThat(news(""), news("b", "a"), news("", "a"))).toEqual(["-", "b", "-"]);
});

test("one that was over before it could be drawn says so in a thread that is open", () => {
  expect(windowThat(news(""), news("", "a"), "says no", news("", "a"))).toEqual([
    "-",
    "a*",
    "-",
    "-",
  ]);
  expect(windowThat(news("", "a"), news("", "ab"), "is seen", news("c", "ab"))).toEqual([
    "-",
    "b*",
    "b*",
    "b*",
  ]);
});

test("a no is not answered with the news that the question is over", () => {
  expect(windowThat(news("a"), "is seen", "says no", news("", "a"))).toEqual(["a", "a", "a", "-"]);
  expect(windowThat(news("ab"), "is seen", "says no", news("b", "a"))).toEqual([
    "a",
    "a",
    "a",
    "b",
  ]);
});
