import { expect, test } from "@playwright/test";
import { freefallToolName } from "../../contracts/screen-tools";
import { returnGuard } from "../../electron/mahoraga/return-guard";
import { replayGuard } from "../../electron/mahoraga/screen-replay";

const raised = " (ok, its window came to the front first)";

function act(...lines: string[]) {
  return {
    type: "tool_call" as const,
    toolName: freefallToolName("act"),
    toolCallId: "one",
    input: { lines },
  };
}

function result(call: ReturnType<typeof act>, ...replies: string[]) {
  return {
    ...call,
    type: "tool_result" as const,
    content: replies.map((text) => ({ type: "text" as const, text })),
    details: {},
    isError: false,
  };
}

test("a standalone window receipt for an element releases the hold on unrelated clicks", () => {
  for (const [line, echo] of [
    ["click #2 // choose", "click #2 // choose"],
    ["click #2 // choose", "click #2"],
    ["click #٣", "click #٣"],
    ["press #١٠٠٠٠٠", "press #١٠٠٠٠٠"],
    ["press #０００００５ # choose", "press #０００００５ # choose"],
    ["key #٣", "key #٣"],
  ] as const) {
    const guard = replayGuard();
    const call = act(line);
    guard.dispatched(call, "drive");
    const next = act("click 30 50");
    expect(guard.check(undefined, next, "drive")?.reason, line).toContain("unknown");
    guard.received(result(call, echo + raised), "drive");
    expect.soft(guard.check(undefined, next, "drive")?.reason, line).toBeUndefined();
  }
});

test("a window receipt cannot acknowledge unrelated, mismatched or mixed evidence", () => {
  for (const [line, reply] of [
    ["press cmd+s", "press cmd+s" + raised],
    ["Key #٣", "Key #٣" + raised],
    ["click 30 50 // choose", "click 30 50 // choose" + raised],
    ["right_click #٣", "right_click #٣" + raised],
    ["double #٣", "double #٣" + raised],
    ["press #٣ tab", "press #٣ tab" + raised],
    ["click #0", "click #0" + raised],
    ["press #٠٠٠", "press #٠٠٠" + raised],
    ["click #100001", "click #100001" + raised],
    ["click #١٠٠٠٠١", "click #١٠٠٠٠١" + raised],
    ["click #１２３４５６７", "click #１２３４５６７" + raised],
    ["click #٣", "click #3" + raised],
    ["click #2 // choose", "click #2 // other" + raised],
    ["click #٣", "click #٣" + raised + " (denied)"],
    ["click #٣", "click #٣ (ok, window raised)"],
  ] as const) {
    const guard = replayGuard();
    const call = act(line);
    guard.dispatched(call, "drive");
    guard.received(result(call, reply), "drive");
    expect.soft(guard.check(undefined, act(line), "drive")?.reason, reply).toContain("unknown");
  }
});

test("combined element reports require an eligible command and an in-range ID", () => {
  const menu = "its window came to the front first, its menu closed";
  const selected = "the file is selected now";
  const redraw = "the row's look changed after the press";
  for (const [line, status, held] of [
    ["right_click #3", menu, true],
    ["rightclick #٣", selected, true],
    ["right click #3", redraw, true],
    ["click #0", selected, true],
    ["press #١٠٠٠٠١", redraw, true],
    ["keypress #000000", menu, true],
    ["key #٣ // choose", menu, false],
    ["click #١٠٠٠٠٠", selected, false],
    ["press #000001", redraw, false],
  ] as const) {
    const guard = replayGuard();
    const call = act(line);
    guard.dispatched(call, "drive");
    guard.received(result(call, line + " (ok, " + status + ")"), "drive");
    expect
      .soft(Boolean(guard.check(undefined, act("click 30 50"), "drive")?.reason), line)
      .toBe(held);
  }
});

test("an element report recognized for replay cannot release the stricter Return guard", () => {
  const guard = returnGuard();
  const call = act("click #2 // choose", "press return");
  guard.dispatched(call, "drive");
  guard.received(result(call, "click #2 // choose" + raised, "press return (ok)"), "drive");
  expect(guard.heldBy(call.toolCallId)).toBe(true);
});
