import { expect, test } from "@playwright/test";
import { builtInReply } from "../../contracts/built-in-screen-reply";
import { FRONT_FIRST, frontFirst } from "../../electron/screen-driver/extension";
import { NO_FOREGROUND, NOT_KEY } from "./screen-driver-results";

const MENU = { pid: 44889, window_id: 76548, path: ["File", "New"] };
const IN_FRONT = { ...MENU, delivery_mode: "foreground" };

const said = (...texts: string[]) => texts.map((text) => ({ type: "text" as const, text }));

test("a step that asked for the foreground and is told to ask for it is told to bring the window forward", () => {
  expect(frontFirst("invoke_menu", IN_FRONT, said(NOT_KEY))).toBe(true);
  expect(frontFirst("press_key", { ...MENU, foreground_fallback: true }, said(NOT_KEY))).toBe(true);
});

test("the driver's own advice stands for a step that has not asked for the foreground yet", () => {
  expect(frontFirst("invoke_menu", MENU, said(NOT_KEY))).toBe(false);
  expect(frontFirst("invoke_menu", { ...MENU, delivery_mode: "background" }, said(NOT_KEY))).toBe(
    false,
  );
});

test("nothing is added to a refusal that does not point to the foreground", () => {
  expect(frontFirst("invoke_menu", IN_FRONT, said(NO_FOREGROUND))).toBe(false);
  expect(frontFirst("invoke_menu", IN_FRONT, [])).toBe(false);
});

test("bringing forward is not advised after bringing forward, nor for a batch, whose steps differ", () => {
  expect(frontFirst("bring_to_front", MENU, said(NOT_KEY))).toBe(false);
  const batch = { steps: [{ tool: "invoke_menu", args: IN_FRONT }] };
  expect(frontFirst("run_steps", batch, said(NOT_KEY))).toBe(false);
});

test("with the added sentence the step still reads as refused, so nothing counts as done or unclear", () => {
  const content = said(NOT_KEY, FRONT_FIRST);
  expect(builtInReply("invoke_menu", IN_FRONT, { content }, true)?.came).toBe("refused");
  expect(FRONT_FIRST).toContain("bring_to_front");
  expect(FRONT_FIRST).toContain("do not go round again");
});
