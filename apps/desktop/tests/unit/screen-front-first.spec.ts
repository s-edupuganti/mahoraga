import { expect, test } from "@playwright/test";
import { builtInReply } from "../../contracts/built-in-screen-reply";
import { FRONT_FIRST, frontFirst } from "../../electron/screen-driver/extension";

const MENU = { pid: 44889, window_id: 76548, path: ["File", "New"] };
const IN_FRONT = { ...MENU, delivery_mode: "foreground" };

const NOT_KEY =
  'background_unavailable: the menus do not act on window 76548: window 76548 could not be confirmed as the app\'s key window (the app\'s focused window is None, its focused element is in window None), so no keys were sent: they could have gone to another window of the same app. Close the other window, or use delivery_mode:"foreground". Nothing was done. Retry with delivery_mode:"foreground" if nobody is using this screen or the user agrees.';

const NO_FOCUS =
  'foreground_unavailable: the window did not get the focus: window_id 1336 "" of the same app holds focus (an open dialog or panel); act on that window_id, or close it first. Nothing was done.';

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
  expect(frontFirst("invoke_menu", IN_FRONT, said(NO_FOCUS))).toBe(false);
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
});
