import { expect, test } from "@playwright/test";
import { screenOutcomeOf } from "../../contracts/screen-outcome";
import { screenRowWords } from "../../contracts/screen-words";
import { act, EYES, handOver, startPi } from "./hunt-pi";

const CASES = [
  ["the first line twice", ["click 1 2", "press cmd+s"], ["click 1 2 (ok)", "click 1 2 (ok)"]],
  ["another line", ["click 1 2"], ["press cmd+w (ok)"]],
  ["another place", ["click 1 2"], ["click 900 700 (ok)"]],
  [
    "the lines in another order",
    ["click 1 2", "press cmd+s"],
    ["press cmd+s (ok)", "click 1 2 (ok)"],
  ],
] as const;

for (const [what, lines, replies] of CASES) {
  test(`a reply about ${what} does not count as done`, async () => {
    const step = {
      toolName: "mcp__freefall__freefall_act",
      input: { lines },
      status: "success" as const,
      output: {
        content: replies.map((text) => ({ type: "text", text })),
        details: { screenMode: "drive" },
      },
    };
    expect.soft(screenOutcomeOf(step), screenRowWords(step)).toBe("unclear");

    const pi = await startPi({
      choice: EYES,
      chat: [handOver, { text: "Fine." }],
      eyes: [act(...lines), { text: "Done: saved." }],
      freefall: () => replies,
    });
    await pi.session.prompt("Save it.");
    const words = pi.rows().at(-1)?.[1] ?? "";
    await pi.session.dispose();
    expect(words).not.toContain("Worked on the screen");
  });
}
