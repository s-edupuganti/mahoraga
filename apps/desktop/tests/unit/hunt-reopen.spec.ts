import { expect, test } from "@playwright/test";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { act, EYES, handOver, look, startPi, until } from "./hunt-pi";

async function reopened(messages: readonly unknown[]) {
  const { transcriptFromMessages } =
    await import("../../../../packages/pi-sdk-driver/dist/session-supervisor-utils.js");
  return transcriptFromMessages(JSON.parse(JSON.stringify(messages)) as unknown[]).flatMap(
    (item) =>
      item.kind === "tool"
        ? [{ outcome: screenOutcomeOf(item), words: screenRowWords(item), mark: undoMarkOf(item) }]
        : [],
  );
}

test("a batch that was cut short still says so after the thread is reopened", async () => {
  // Pi leaves a nested step's input out of the saved thread above 8 KB.
  const text = (n: number) => `type "${"Dear all, this is the letter. ".repeat(60)}${n}"`;
  const lines = [1, 2, 3, 4, 5, 6].map(text);
  const pi = await startPi({
    chat: [look, act(...lines), { text: "Typed." }],
    // Interrupted by the person's mouse: Freefall leaves out the lines it never came to.
    freefall: (asked) => asked.slice(0, 2).map((line) => `${line} (ok)`),
  });
  await pi.session.prompt("Type it.");
  const live = pi.rows().filter(([, words]) => /type|act/i.test(words ?? ""));
  const again = (await reopened(pi.session.messages)).filter(({ words }) =>
    /type|act/i.test(words ?? ""),
  );
  console.log(JSON.stringify(live.map(([, words]) => words)), JSON.stringify(again, null, 1));
  await pi.session.dispose();
  expect(again.map(({ outcome }) => outcome)).toEqual(["partly", "partly"]);
});

test("Stop during a delegated click: the row, live and after reopening", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver],
    eyes: [act("click 1 2")],
    freefall: (_lines, signal) =>
      new Promise((_done, fail) =>
        signal?.addEventListener("abort", () => fail(new Error("Request was cancelled"))),
      ),
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.steps.includes("click 1 2"));
  await pi.session.abort();
  await running;
  console.log(
    JSON.stringify(pi.rows(), null, 1),
    JSON.stringify(await reopened(pi.session.messages), null, 1),
  );
  await pi.session.dispose();
  expect(pi.rows().at(-1)?.[1]).not.toContain("not done");
});
