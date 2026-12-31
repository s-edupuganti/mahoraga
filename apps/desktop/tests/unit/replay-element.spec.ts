import { expect, test } from "@playwright/test";
import { freefallToolName } from "../../contracts/screen-tools";
import { confirmedAct, returnGuard } from "../../electron/mahoraga/return-guard";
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

const secure = " (ok, typed into a secure field, not read back)";

test("only the exact secure typing dispatch and exact Unicode separators settle replay", () => {
  const edit = 'type "fixture"';
  const click = "click 20\u202830";
  for (const [line, reply, acknowledged] of [
    [edit, edit + secure, true],
    ['write "fixture"', 'write "fixture"' + secure, true],
    [edit, 'type "other"' + secure, false],
    [edit, edit + secure + " (denied: no)", false],
    [edit, edit + " (denied: no)" + secure, false],
    [edit, edit + secure.replace(", not", ",\u2028not"), false],
    [edit, edit + secure.replace(", not", ",\u2029not"), false],
    [edit, edit + secure + "\n", false],
    ["press tab", "press tab" + secure, false],
    [click, click + " (ok)", true],
    [click, "click 20 30 (ok)", false],
    [click, "click 20\u202930 (ok)", false],
    [click, click + secure, false],
    [click, click + " (ok)\u2029 (ok)", false],
    [click, click + " (ok, its menu closed)\u2028", false],
    ["click 20\u202930", "click 20\u202930 (ok)", true],
    ["double 20.5\u202830", "double 20.5\u202830 (ok)", true],
    ["press\u2028return", "press\u2028return (ok)", false],
    ["click 20 30 // note\u2028press return", "click 20 30 // note\u2028press return (ok)", false],
    ["click 20 30\u2028press return", "click 20 30\u2028press return (ok)", false],
    ["click 20 30\n", "click 20 30 (ok)", false],
    ["click 20\r30", "click 20\r30 (ok)", false],
    ["click 20\n30", "click 20\n30 (ok, its menu closed)", false],
  ] as const) {
    const call = act(line);
    const receipt = result(call, reply);
    expect.soft(confirmedAct(call.input.lines, receipt, "drive"), reply).toBe(acknowledged);
    const guard = replayGuard();
    guard.dispatched(call, "drive");
    guard.received(receipt, "drive");
    expect.soft(!guard.check(undefined, act(line), "drive")?.reason, reply).toBe(acknowledged);
  }
});

test("a dispatch acknowledgement cannot resolve an older lost reply or release Return", () => {
  for (const [line, status] of [
    ['type "fixture"', secure],
    ["click 20\u202830", " (ok)"],
  ] as const) {
    const replay = replayGuard();
    replay.dispatched(act(line), "drive");
    const later = act(line);
    replay.dispatched(later, "drive");
    replay.received(result(later, line + status), "drive");
    expect(replay.check(undefined, act(line), "drive")?.reason).toContain("unknown");

    const guard = returnGuard();
    const call = act(line, "press return");
    guard.dispatched(call, "drive");
    guard.received(result(call, line + status, "press return (ok)"), "drive");
    expect(guard.heldBy(call.toolCallId)).toBe(true);
  }
});
