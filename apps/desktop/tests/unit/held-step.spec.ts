import { expect, test } from "@playwright/test";
import {
  heldStepOf,
  levelTooLowReason,
  nobodyAnsweredReason,
  nobodyToAskReason,
  notRunReason,
  userSaidNoReason,
  wasHeldBack,
} from "../../contracts/held-step";
import { PERMISSION_LEVELS, SURFACES } from "../../contracts/mahoraga";

const said = (text: string) => ({ content: [{ type: "text", text }] });

test("each reason is read back as the kind of hold it was written for", () => {
  for (const surface of SURFACES) {
    const cases = [
      [userSaidNoReason(surface), { kind: "said-no" }],
      [nobodyToAskReason(surface), { kind: "nobody-to-ask" }],
      [
        nobodyToAskReason(surface, "may change Mahoraga's or Pi's own settings"),
        { kind: "nobody-to-ask" },
      ],
      [nobodyAnsweredReason(surface), { kind: "nobody-answered" }],
      ...PERMISSION_LEVELS.flatMap((needed) =>
        PERMISSION_LEVELS.map(
          (level) => [levelTooLowReason(surface, needed, level), { kind: "level", level }] as const,
        ),
      ),
    ] as const;
    for (const [reason, held] of cases) {
      expect(heldStepOf(said(reason)), reason).toEqual(held);
      expect(wasHeldBack(said(reason)), reason).toBe(true);
    }
  }
});

test("a step that was not run keeps the cause, without what the model is told to do", () => {
  for (const [because, cause] of [
    [
      "another thread is using the screen. Do not stop its work.",
      "another thread is using the screen.",
    ],
    [
      "the server “a” in /x/mcp.json starts it. Tell the user.",
      "the server “a” in /x/mcp.json starts it.",
    ],
    ["approval was unavailable", "approval was unavailable"],
    ["", ""],
  ] as const) {
    expect(heldStepOf(said(notRunReason("screen", because)))).toEqual({
      kind: "not-run",
      because: cause,
    });
  }
});

test("any other result is not a held step", () => {
  const no = userSaidNoReason("shell");
  for (const output of [
    undefined,
    no,
    said("cat: missing.txt: No such file or directory"),
    said(`${no}\n\nCommand exited with code 1`),
    said(`> ${no}`),
    { content: [...said(no).content, ...said(no).content] },
  ]) {
    expect(heldStepOf(output)).toBeUndefined();
    expect(wasHeldBack(output)).toBe(false);
  }
});
