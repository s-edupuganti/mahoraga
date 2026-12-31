import { expect, test } from "@playwright/test";
import { load } from "./hunt-load";

const ACT = "mcp__freefall__freefall_act";
const held = (result: unknown) => (result as { block?: boolean } | undefined)?.block === true;

// Freefall 0.3.1's own reader (commands.py, run on a copy) takes each of these as `press return`.
for (const line of ["press\u0085return", "press\u001creturn", "\u0085press return"]) {
  test(`Return is held however Freefall lets it be spaced: ${JSON.stringify(line)}`, async () => {
    const h = await load("drive");
    expect
      .soft(held(await h.call(ACT, { lines: [line, "click 1 2"] })), "input after it")
      .toBe(true);
    await h.call(ACT, { lines: [line] }, true, "return");
    await h.result(ACT, { lines: [line] }, "lost reply", true, "return");
    expect(held(await h.call(ACT, { lines: ["press return"] })), "a second one").toBe(true);
  });
}

test("control: a plain Return", async () => {
  const h = await load("drive");
  expect(held(await h.call(ACT, { lines: ["press return", "click 1 2"] }))).toBe(true);
  await h.call(ACT, { lines: ["press return"] }, true, "return");
  await h.result(ACT, { lines: ["press return"] }, "lost reply", true, "return");
  expect(held(await h.call(ACT, { lines: ["press return"] }))).toBe(true);
});

test("a repeated batch asks also when its numbers use other digits", async () => {
  const h = await load("drive");
  await h.call(ACT, { lines: ["click 10 20", "click 30 40", "click 50 60"] });
  await h.call(ACT, { lines: ["click １０ ２０", "click ３０ ４０", "click ５０ ６０"] });
  expect(h.asked).toHaveLength(1);
});
