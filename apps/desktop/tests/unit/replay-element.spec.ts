import { expect, test } from "@playwright/test";
import { freefallToolName } from "../../contracts/screen-tools";
import {
  confirmedAct,
  matchesActForPicture,
  returnGuard,
} from "../../electron/mahoraga/return-guard";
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

const backgroundRefusal = " (refused: background mode)";
const edge = " (skipped: on the edge of the page's visible area)";
const covered = " (refused: a field in a window behind the one in front)";

test("a Drive edge skip retires only the matching element press, never as a success", () => {
  for (const line of ["press #1", "press #43", "press #99999", "press #100000"]) {
    const guard = replayGuard();
    const lost = act("press #7");
    const skipped = act(line);
    const check = () => guard.check(undefined, act("click 30 50"), "drive")?.reason;
    guard.dispatched(lost, "drive");
    guard.dispatched(skipped, "drive");
    const receipt = result(skipped, line + edge);
    expect(confirmedAct([line], receipt, "drive")).toBe(false);
    guard.received(receipt, "drive");
    guard.received(receipt, "drive");
    expect(check()).toContain("unknown");
    guard.received(result(lost, "press #7 (ok)"), "drive");
    expect.soft(check(), line).toBeUndefined();
  }
});

test("an edge skip requires a single exact Drive receipt and a canonical element press", () => {
  const key = "press #43";
  const receipt = key + edge;
  for (const [line, replies] of [
    [key, []],
    [key, [receipt, receipt]],
    [key, ["press #42" + edge]],
    [key, [receipt + " (ok)"]],
    [key, [receipt + "\n"]],
    [key, [key + " (skipped: offscreen)"]],
    ...[
      "press #0",
      "press #043",
      "press #100001",
      "press #４３",
      "press #43 # note",
      "press #43 ",
      "press #43\n",
      "press  #43",
      "key #43",
      "click #43",
      "click 30 50",
      "press return",
    ].map((line) => [line, [line + edge]] as const),
  ] as const) {
    const guard = replayGuard();
    const call = act(line);
    guard.dispatched(call, "drive");
    guard.received(result(call, ...replies), "drive");
    expect.soft(guard.check(undefined, act(line), "drive")?.reason, line).toContain("unknown");
  }
  const guard = replayGuard();
  const call = act(key);
  guard.dispatched(call, "drive");
  guard.received(
    { ...result(call), content: [{ type: "image", data: receipt, mimeType: "image/jpeg" }] },
    "drive",
  );
  expect(guard.check(undefined, act(key), "drive")?.reason).toContain("unknown");
  for (const mode of ["background", "guide", "dry-run", undefined] as const) {
    for (const [start, finish] of [
      [mode, mode],
      [mode, "drive"],
      ["drive", mode],
    ] as const) {
      const guard = replayGuard();
      const call = act(key);
      guard.dispatched(call, start);
      guard.received(result(call, receipt), finish);
      expect(guard.check(undefined, act("click 30 50"), "drive")?.reason).toContain("unknown");
    }
  }
});

test("a covered field refusal retires only its own Drive focus attempt", () => {
  for (const line of ["focus #1", "focus #29", "focus #99999", "focus #100000"]) {
    const guard = replayGuard();
    const lost = act("focus #7");
    const refused = act(line);
    const next = act("focus #30");
    const check = () => guard.check(undefined, next, "drive")?.reason;
    guard.dispatched(lost, "drive");
    guard.dispatched(refused, "drive");
    const receipt = result(refused, line + covered);
    expect(confirmedAct([line], receipt, "drive")).toBe(false);
    guard.received(receipt, "drive");
    guard.received(receipt, "drive");
    expect(check()).toContain("unknown");
    guard.received(result(lost, "focus #7 (ok)"), "drive");
    expect.soft(check(), line).toBeUndefined();
    guard.dispatched(next, "drive");
    expect(check()).toContain("unknown");
    guard.received(result(next, "focus #30 (ok)"), "drive");
    expect.soft(check(), line).toBeUndefined();
  }
});

test("a covered field refusal needs a canonical focus, exact evidence and matching Drive", () => {
  const key = "focus #29";
  const receipt = key + covered;
  for (const [line, replies] of [
    [key, []],
    [key, [receipt, "release shift (ok)"]],
    [key, [receipt, receipt]],
    [key, ["focus #30" + covered]],
    [key, [receipt + " (ok)"]],
    [key, [receipt + "\n"]],
    [key, [key + " (refused: an older document behind the new one)"]],
    [key, [key + edge]],
    ...[
      "focus #0",
      "focus #029",
      "focus #100001",
      "focus #２９",
      "focus #29 # note",
      "focus  #29",
      "focus #29\n",
      "press #29",
      'type #29 "Hello"',
    ].map((line) => [line, [line + covered]] as const),
  ] as const) {
    const guard = replayGuard();
    const call = act(line);
    guard.dispatched(call, "drive");
    guard.received(result(call, ...replies), "drive");
    expect.soft(guard.check(undefined, act(line), "drive")?.reason, line).toContain("unknown");
  }
  for (const mode of ["background", "guide", "dry-run", undefined] as const) {
    for (const [start, finish] of [
      [mode, mode],
      [mode, "drive"],
      ["drive", mode],
    ] as const) {
      const guard = replayGuard();
      const call = act(key);
      guard.dispatched(call, start);
      guard.received(result(call, receipt), finish);
      expect(guard.check(undefined, act("focus #30"), "drive")?.reason).toContain("unknown");
    }
  }
});

test("a literal Background shortcut refusal retires only its own attempted press", () => {
  for (const line of [
    "press ctrl+f2",
    "press cmd+space",
    "press cmd+tab",
    "press cmd+shift+tab",
    "press cmd+option+space",
  ]) {
    const guard = replayGuard();
    const lost = act(line);
    const refused = act(line);
    const check = () => guard.check(undefined, act(line), "drive")?.reason;
    guard.dispatched(lost, "drive");
    guard.dispatched(refused, "background");
    const receipt = result(refused, line + backgroundRefusal);
    expect(confirmedAct([line], receipt, "background")).toBe(false);
    guard.received(receipt, "background");
    expect(check()).toContain("unknown");
    expect(guard.check(undefined, act("release all"), "drive")?.reason).toBeUndefined();
    guard.received(result(lost, line + " (ok)"), "drive");
    expect.soft(check(), line).toBeUndefined();
  }
});

test("ambiguous Background refusals never settle replay", () => {
  const key = "press cmd+space";
  const refusal = key + backgroundRefusal;
  for (const [line, replies] of [
    [key, []],
    [key, [refusal, refusal]],
    [key, [refusal + " (ok)"]],
    [key, [refusal + "\n"]],
    [key, [key + " (denied: background mode)"]],
    [key, [key + " (skipped: background mode)"]],
    [key, ["press cmd+tab" + backgroundRefusal]],
    ["press cmd+shift+tab", ["press cmd+tab" + backgroundRefusal]],
    ["press cmd+option+space", [refusal]],
    ...[
      "hotkey cmd+space",
      "press cmd+space # note",
      "press cmd+s",
      "press return",
      "press cmd+shift+space",
      "press cmd+alt+space",
      "press option+cmd+space",
      "hotkey cmd+shift+tab",
    ].map((line) => [line, [line + backgroundRefusal]] as const),
  ] as const) {
    const guard = replayGuard();
    const call = act(line);
    guard.dispatched(call, "background");
    guard.received(result(call, ...replies), "background");
    expect.soft(guard.check(undefined, act(line), "drive")?.reason, line).toContain("unknown");
  }
  for (const [start, finish] of [
    ["drive", "background"],
    ["background", "drive"],
    [undefined, "background"],
    ["background", undefined],
    [undefined, undefined],
  ] as const) {
    const guard = replayGuard();
    const call = act(key);
    guard.dispatched(call, start);
    guard.received(result(call, refusal), finish);
    expect(guard.check(undefined, act(key), "drive")?.reason).toContain("unknown");
  }
});

for (const [mode, key, alternate, status] of [
  ["background", "press cmd+tab", "press cmd+space", backgroundRefusal],
  ["drive", "press #43", "press #42", edge],
  ["drive", "focus #29", "focus #30", covered],
] as const) {
  test(`a ${mode} refusal for ${key} requires the same single act, input, call and parent`, () => {
    for (const fault of ["batch", "error", "call", "parent", "tool", "copy", "changed"]) {
      const guard = replayGuard();
      const call = { ...act(key), parentToolCallId: "outer" };
      if (fault === "batch") call.input.lines.push("wait 100");
      guard.dispatched(call, mode);
      const echo = fault === "changed" ? alternate : key;
      if (fault === "changed") call.input.lines[0] = echo;
      const receipt = result(call, echo + status);
      if (fault === "error") receipt.isError = true;
      if (fault === "call") receipt.toolCallId = "other";
      if (fault === "tool") receipt.toolName = freefallToolName("point");
      if (fault === "copy") receipt.input = { lines: [key] };
      guard.received(
        { ...receipt, parentToolCallId: fault === "parent" ? "other" : "outer" },
        mode,
      );
      expect.soft(guard.check(undefined, act(key), "drive")?.reason, fault).toContain("unknown");
    }
  });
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

test("an unresolved edit protects its ends, spelling and printable keys, not unrelated edits", () => {
  const edit = 'type "Dear Sam"';
  const guard = replayGuard();
  const first = act(edit);
  guard.dispatched(first, "drive");
  const held = (...lines: string[]) =>
    Boolean(guard.check(undefined, act(...lines), "drive")?.reason);
  for (const line of [
    'type "Dear "',
    'write #2 "Sam"',
    'type "DE"',
    'type "am"',
    'type "r"',
    'type "dearSam!"',
    'type "Dear Sam."',
    'type "Dear Sam "',
    'type "dEaR SaM"',
    "press d",
    "key shift+s",
    "hotkey(⇧+d)",
    "press spacebar",
    "keypress comma",
    "press ,",
    "hold a",
  ])
    expect.soft(held(line), line).toBe(true);
  for (const line of [
    'type "Draft"',
    'type "Day"',
    'type "Same"',
    'type "other"',
    "press tab",
    "press esc",
    "press arrowleft",
    "press cmd+s",
    "release d",
    "click 20 30",
  ])
    expect.soft(held(line), line).toBe(false);
  expect.soft(held('type "dear"', 'write "sam"')).toBe(true);
  const next = act('type "Sam"');
  guard.dispatched(next, "drive");
  guard.received(result(next, 'type "Sam" (ok)'), "drive");
  expect.soft(held('type "Sam"')).toBe(true);
  guard.received(result(first, edit + " (ok)"), "drive");
  expect(held('type "Sam"', 'type "Dear "', "key d", edit)).toBe(false);
});

test("split edit evidence is bounded and only the original receipt can retire it", () => {
  const prefix = "Café " + "文字".repeat(5000);
  const suffix = "🌎".repeat(40) + " Sam";
  const first = act('type "' + prefix + suffix + '"');
  const guard = replayGuard();
  guard.dispatched(first, "drive");
  guard.received(result(first, 'type "other" (ok)'), "drive");
  for (const text of ["cafe\u0301", prefix, suffix, "🌎 sam"]) {
    expect.soft(guard.check(undefined, act("write " + text), "drive")?.reason).toContain("unknown");
  }
  expect(guard.check(undefined, act('type "note"'), "drive")?.reason).toBeUndefined();
});

test("split protection survives punctuation or whitespace folding without storing each glyph", () => {
  for (const [payload, fragment] of [
    ["...", "."],
    ["    ", " "],
    ["!?", "?"],
    ["…;:", "…"],
    ["a!", "!"],
    [".".repeat(10000), ".."],
  ]) {
    const guard = replayGuard();
    const lost = act('type "' + payload + '"');
    const retry = act('write #3 "' + fragment + '"');
    guard.dispatched(lost, "drive");
    expect.soft(guard.check(undefined, retry, "drive")?.reason, fragment).toContain("unknown");
    expect(guard.check(undefined, act('type "next"'), "drive")?.reason).toBeUndefined();
    expect(guard.check(undefined, act('type "z"'), "drive")?.reason).toBeUndefined();
    expect(guard.check(undefined, act("press tab"), "drive")?.reason).toBeUndefined();
    guard.dispatched(retry, "drive");
    guard.received(result(retry, retry.input.lines[0] + " (ok)"), "drive");
    expect.soft(guard.check(undefined, retry, "drive")?.reason, fragment).toContain("unknown");
    guard.received(result(lost, lost.input.lines[0] + " (ok)"), "drive");
    expect(guard.check(undefined, retry, "drive")?.reason).toBeUndefined();
  }
  for (const one of [".", " ", "🌎", "e\u0301"]) {
    const guard = replayGuard();
    guard.dispatched(act('type "' + one + '"'), "drive");
    expect(guard.check(undefined, act('type "z"'), "drive")?.reason, one).toBeUndefined();
  }
});

test("an acknowledged New Document still guards mouse downs but leaves releases available", () => {
  const guard = replayGuard();
  const open = act("press cmd+n");
  const document = guard.check(undefined, open, "drive")?.next;
  expect(document).toEqual({ newDocument: true });
  guard.dispatched(open, "drive");
  guard.received(result(open, "press cmd+n (ok)"), "drive");
  expect(guard.check(undefined, open, "drive")?.reason).toBeUndefined();
  for (const lines of [
    ["move 640 480", "hold mouse", "release mouse"],
    ["mouse_move(640,480)", "hold(mouse,right)", "release mouse"],
    ["hover 640 480", "HOLD MOUSE middle"],
    ["hold mouse left"],
    ["drag 640 480 640 480"],
    ["drag(６４０,４８０,６４０,４８０)"],
    ["drag 640 480 700 530"],
    ['point("Click Apply")'],
    ['point: "Click Apply"'],
    ['point "160 30"'],
    ["point 640 480", 'point "Click Apply"'],
    ["dblclick 640 480"],
    ["keypress #2"],
  ]) {
    expect
      .soft(guard.check(document, act(...lines), "drive")?.reason, lines.join())
      .toContain("document changed");
  }
  for (const line of [
    "move 640 480",
    "hover 640 480",
    "release mouse",
    "release all",
    "hold a",
    "point 640 480",
    'point(640,480,"Apply")',
    'point #3 "Apply"',
    "point ٦٤٠ ٤٨٠",
    'point ""',
    'point "unfinished',
    'type "hold mouse"',
  ]) {
    expect(guard.check(document, act(line), "drive")?.reason, line).toBeUndefined();
  }
});

test("acknowledged burst replay compares mouse-down pixels, not releases or drag endpoints", () => {
  const guard = replayGuard();
  const lines = ["click 10 20", "click 30 40", "click 640 480"];
  const burst = act(...lines);
  const previous = guard.check(undefined, burst, "drive")?.next;
  guard.dispatched(burst, "drive");
  guard.received(result(burst, ...lines.map((line) => line + " (ok)")), "drive");
  for (const retry of [
    ["mouse_move(640,480)", "hold(mouse,right)", "release mouse"],
    ["hover 640 480", "wait 100", "point 12 34", "HOLD MOUSE middle"],
    ["move 640 480", "point ١٢ ٣٤", "hold mouse left"],
    ["move,640,480", "hold,mouse,left", "release mouse"],
    ["drag,640,480,640,480"],
    ["drag(６４０,４８０,６４０,４８０)"],
    ["drag 639.5 480.5 10 20"],
    ["drag 640 480 640 480", "click 10 20"],
    ["click 10 20", "drag 640 480 10 20", "click 30 40"],
    ["click 10 20", "move 640 480", "hold mouse", "release mouse"],
    ["move 640 480", "hold mouse", "release mouse", "drag 20 30 60 80"],
    ["drag 20 30 60 80", "click 640 480"],
    ["click 10 20", "drag 20 30 60 80", "click 30 40", "click 640 480"],
    ["move 10 20", "hold mouse", "release mouse", "drag 30 40 30 40", "double 640 480"],
  ]) {
    expect
      .soft(guard.check(previous, act(...retry), "drive")?.reason, retry.join())
      .toContain("earlier click or batch");
  }
  for (const different of [
    ["move 640 480", "release mouse"],
    ["move 640 480", "hold a"],
    ["move 640 480", "move 10 20", "hold mouse"],
    ["drag 10 20 640 480"],
    ["drag 10 20 640 480", "click 30 40"],
    ["click 640 480", "click 10 20", "drag 20 30 60 80"],
    ["click 640 480", "move 10 20", "hold mouse", "release mouse", "click 30 40"],
    ["point 640 480"],
    ['type "hold mouse"'],
  ]) {
    expect(
      guard.check(previous, act(...different), "drive")?.reason,
      different.join(),
    ).toBeUndefined();
  }
});

test("an unresolved click and a mouse down share protection in both directions", () => {
  for (const alternate of [
    ["move 640 480", "hold mouse", "release mouse"],
    ["hold mouse left"],
    ["drag 640 480 640 480"],
    ["drag(６４０,４８０,６４０,４８０)"],
  ]) {
    const click = ["click 640 480"];
    for (const [first, again] of [
      [click, alternate],
      [alternate, click],
    ] as const) {
      const guard = replayGuard();
      const step = act(...first);
      guard.dispatched(step, "drive");
      expect
        .soft(guard.check(undefined, act(...again), "drive")?.reason, first.join())
        .toContain("unknown");
      expect(guard.check(undefined, act("release mouse"), "drive")?.reason).toBeUndefined();
      const echoes = first.map((line) => line.replace(/^drag\((.*)\)$/, "drag $1") + " (ok)");
      guard.received(result(step, ...echoes), "drive");
      expect(guard.check(undefined, act(...again), "drive")?.reason, first.join()).toBeUndefined();
    }
  }
  const guard = replayGuard();
  guard.dispatched(act("click 640 480"), "drive");
  expect(guard.check(undefined, act("drag 10 20 30 40"), "drive")?.reason).toBeUndefined();
  expect(guard.check(undefined, act("move 10 20", "hold mouse"), "drive")?.reason).toBeUndefined();
});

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

for (const { lost, retry } of [
  { lost: ["press a"], retry: 'type "a"' },
  { lost: ['type "Dear "', 'type "Sam"'], retry: 'type "Dear Sam"' },
]) {
  test("a typed retry of unresolved " + lost.join(" then ") + " waits for confirmation", () => {
    const guard = replayGuard();
    guard.dispatched(act(...lost), "drive");
    expect(guard.check(undefined, act(retry), "drive")?.reason).toContain("unknown");
  });
}

test("unanswered printable keys protect typed retries in either direction", () => {
  for (const [key, value] of [
    ["press a", "A"],
    ["hold a", "a"],
    ["key shift+s", "S"],
    ["keypress spacebar", " "],
    ["press comma", ","],
    ["press ++", "+"],
    ["hotkey(⇧+1)", "!"],
    ["press option+s", "ß"],
    ["press a", "ф"],
  ] as const) {
    const text = 'write #2 "' + value + '"';
    for (const [issued, retry] of [
      [key, text],
      [text, key],
    ] as const) {
      const guard = replayGuard();
      guard.dispatched(act(issued), "drive");
      expect.soft(guard.check(undefined, act(retry), "drive")?.reason, issued).toContain("unknown");
    }
  }
});

test("physical typing does not merge distinct keys, navigation, shortcuts or unrelated edits", () => {
  for (const [issued, retry] of [
    ["press a", 'type "b"'],
    ["press a", "press b"],
    ["press a", 'type "another"'],
    ["hold a", "release a"],
    ["press option+s", 'type "sample"'],
    ["press spacebar", 'type "s"'],
    ["press cmd+s", 'type "s"'],
    ["press ,+cmd", 'type ","'],
    ["press ctrl+a", 'type "a"'],
    ["press tab", 'type "t"'],
    ["press left", 'type "L"'],
    ["press #3", 'type "3"'],
  ] as const) {
    const guard = replayGuard();
    guard.dispatched(act(issued), "drive");
    expect.soft(guard.check(undefined, act(retry), "drive")?.reason, issued).toBeUndefined();
  }
});

test("a literal comma and its key name protect each other without turning a shortcut into text", () => {
  for (const [first, second, held] of [
    ["press ,", "key comma", true],
    ["hotkey(,)", "keypress comma", true],
    ["press , // punctuation", 'type ","', true],
    ["press cmd+,", "key comma+command", true],
    ["press ,+cmd", "key cmd+comma", true],
    ["press ,+cmd", 'type ","', false],
    ["press cmd+,", "press comma", false],
    ["press ,", "press period", false],
    // Freefall takes the first nonempty token outside a chord.
    ["press ,a", "press a", true],
    ["press ,a", "press comma", false],
    ["press a,b", "press comma", false],
  ] as const) {
    for (const [issued, retry] of [
      [first, second],
      [second, first],
    ] as const) {
      const guard = replayGuard();
      guard.dispatched(act(issued), "drive");
      const reason = guard.check(undefined, act(retry), "drive")?.reason;
      expect.soft(Boolean(reason), issued + " then " + retry).toBe(held);
    }
  }
});

test("a seventh stroke cannot acknowledge a batch or retire any replay claims", () => {
  const six = Array.from({ length: 6 }, (_, i) => `drag ${i} 2 90 50`);
  for (const extra of [
    [],
    ["drag 6 2 90 50"],
    ["drag(6,2,90,50)"],
    ["hold mouse right", "release all"],
  ]) {
    const lines = [...six, ...extra, "press cmd+n"];
    const guard = replayGuard();
    const first = act(...lines);
    guard.dispatched(first, "drive");
    const receipt = result(
      first,
      ...lines.map((line) => line.replace(/^drag\((.*)\)$/, "drag $1") + " (ok)"),
    );
    expect.soft(confirmedAct(lines, receipt, "drive")).toBe(!extra.length);
    guard.received(receipt, "drive");
    for (const line of [six[0]!, "press cmd+n"]) {
      expect
        .soft(Boolean(guard.check(undefined, act(line), "drive")?.reason), line)
        .toBe(!!extra.length);
    }
    expect(guard.check(undefined, act("release all"), "drive")?.reason).toBeUndefined();
  }
});

test("an impossible seventh stroke cannot confirm a later Return", () => {
  for (const count of [6, 7]) {
    const guard = returnGuard();
    const strokes = Array.from({ length: count }, (_, i) => `drag ${i} 2 90 50`);
    const call = act(...strokes, "press return");
    guard.dispatched(call, "drive");
    guard.received(result(call, ...call.input.lines.map((line) => line + " (ok)")), "drive");
    expect(guard.heldBy(call.toolCallId)).toBe(count === 7);
  }
});

test("combined edit ends cross line boundaries only within the same target", () => {
  const long = "🌎".repeat(32);
  for (const [first, second, prefix, suffix] of [
    ["Dear ", "Sam", "Dear S", "r Sam"],
    ["abcdefghijklmnop", "qrst", "abcdefghijklmnopq", "pqrst"],
    ["abcd", "efghijklmnopqrst", "abcde", "defghijklmnopqrst"],
    ["Dear ", long + " Sam", "Dear " + long.slice(0, 40), "r " + long + " Sam"],
    ["Dear " + long, "Sam", "Dear " + long + " S", long.slice(0, 40) + " Sam"],
  ] as const) {
    const lines = [`type #3 "${first}"`, `type #3 "${second}"`];
    const guard = replayGuard();
    const original = act(...lines);
    const retry = (text: string) => guard.check(undefined, act(`write "${text}"`), "drive")?.reason;
    guard.dispatched(original, "drive");
    expect.soft(retry(prefix)).toContain("unknown");
    expect.soft(retry(suffix)).toContain("unknown");
    expect(retry("another")).toBeUndefined();
    guard.received(result(original, ...lines.map((line) => line + " (ok)")), "drive");
    expect(retry(prefix)).toBeUndefined();
    expect(retry(suffix)).toBeUndefined();
  }
});

test("a long physical run protects a typed retry crossing either end of the run", () => {
  for (const [first, last, retry, unrelated] of [
    [
      "press a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q",
      'type "rst"',
      "abcdefghijklmnopqr",
      "xbcdefghijklmnopqr",
    ],
    [
      'type "abc"',
      "press d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t",
      "cdefghijklmnopqrst",
      "cdefghijklmnopqrsx",
    ],
    [
      "press shift+a+2+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q",
      'type "rst"',
      "A@CDEFGHIJKLMNOPQr",
      "A2CDEFGHIJKLMNOPQr",
    ],
  ] as const) {
    const guard = replayGuard();
    const original = act(first, last);
    const check = (text: string) => guard.check(undefined, act(`type "${text}"`), "drive")?.reason;
    guard.dispatched(original, "drive");
    expect.soft(check(retry), retry).toContain("unknown");
    expect.soft(check(unrelated), unrelated).toBeUndefined();
    guard.received(result(original, first + " (ok)", last + " (ok)"), "drive");
    expect.soft(check(retry), retry).toBeUndefined();

    guard.dispatched(act(first, "press tab", last), "drive");
    expect.soft(check(retry), retry).toBeUndefined();
  }
});

test("a combined retry compares contiguous edits that can share a field", () => {
  for (const [lines, retry, held] of [
    [['type "Dear "', 'note "progress"', 'type "Sam"'], "Dear Sam", true],
    [['type "Dear "', 'say "progress"', 'type "Sam"'], "Dear Sam", true],
    [['type "Dear "', "inspect 10 20 60 30", 'type "Sam"'], "Dear Sam", true],
    [['type #3 "Dear "', "point #4", "point 30 40", 'type #3 "Sam"'], "Dear Sam", true],
    [['type "Dear "', "point ١٢ ٣٤", 'type "Sam"'], "Dear Sam", true],
    [['type "Dear "', 'point(１２,３４,"Note")', 'type "Sam"'], "Dear Sam", true],
    [["press shift+h", "point #٣", "press i"], "Hi", true],
    [['type #3 "Dear "', "point ١٢ ٣٤", 'type #4 "Sam"'], "Dear Sam", false],
    [['type "Dear "', 'point "١٢ ٣٤"', 'type "Sam"'], "Dear Sam", false],
    [["press shift+h", "box 10 20 30 40", "clear", "press i"], "Hi", true],
    [['type "Dear "', 'point "Click the other field"', 'type "Sam"'], "Dear Sam", false],
    [['type #3 "Dear "', 'note "progress"', 'type #4 "Sam"'], "Dear Sam", false],
    [['type "Dear "', "point #4", "press #4", 'type "Sam"'], "Dear Sam", false],
    [['type "Dear "', 'note "progress"', 'type "Sam"'], "Dear Pat", false],
    [['type "prefix"', 'type "Dear "', 'write("Sam")', 'type "end"'], "dearSAM.", true],
    [['type #٣ "Dear "', "wait 100", 'write #03 "Sam"'], "Dear Sam", true],
    [['type #3 "Dear "', 'type "Sam"'], "Dear Sam", true],
    [['type "Dear "', 'type #3 "Sam"'], "Dear Sam", true],
    [['type "x"', 'type "y"', 'type "z"'], "xyz", true],
    [["press a", "hold b"], "ab", true],
    [["press a", "key spacebar", "keypress b"], "A b", true],
    [["press a+b", "key c"], "abc", true],
    [["press a+b"], "ab", true],
    [["press shift+h", "press i"], "Hi", true],
    [["hotkey(⇧+h+i)", "key j"], "hij", true],
    [["press shift+h", "press i"], "Ho", false],
    [["press shift+1", "key i"], "1i", false],
    [["press option+shift+h", "key i"], "Hi", false],
    [["press cmd+shift+h", "key i"], "Hi", false],
    [["press ctrl+shift+h", "key i"], "Hi", false],
    [["press shift+h", "press tab", "key i"], "Hi", false],
    [["hold a", "release a", "press b"], "ab", true],
    [["hold a", "release all", "press b"], "ab", true],
    [["hold a", "hold b", "release ALL", "press c"], "abc", true],
    [["press a", "hold b", "hold b", "release all", "press c"], "abc", true],
    [["hold equal", "hold plus", "release all", "press b"], "=+b", true],
    [["hold plus", "hold equal", "release all", "press b"], "+=b", true],
    [["hold plus", "hold +", "release all", "press b"], "+b", true],
    [["hold plus", "hold +", "release all", "press b"], "++b", false],
    [["hold plus", "release +", "hold plus", "press b"], "++b", true],
    [["press a+plus+b"], "a+b", true],
    [["press a+plus+b"], "a=b", true],
    [["press a", "hold plus", "release plus", "press b"], "a=b", true],
    [['type "a+b"'], "a=b", false],
    [['type #3: "x" on textfield "y"', "press plus"], "x+", true],
    [['type #3: "x" on textfield "y"', "press plus"], "x=", true],
    [['type #3: "x" on textfield "y"', "press plus"], 'x" on textfield "y+', true],
    [['type #3: "x" on textfield "y"', "press plus"], 'x" on textfield "y=', true],
    [["hold plus", 'type #3: "x" on textfield "y"'], "=x", true],
    [["hold plus", 'type #3: "x" on textfield "y"'], '+"x" on textfield "y"', false],
    [["press a", "hold b", "hold B", "release b", "press c"], "abc", true],
    [["hold a", "hold b", "hold a", "release all", "press c"], "abc", true],
    [["press a", "hold b", "release all", "hold b", "press c"], "abbc", true],
    [["press a", "hold b", "release all", "hold b", "press c"], "abc", false],
    [["hold a", "hold b", "release a", "release all", "press c"], "abc", true],
    [["hold mouse", "hold a", "release all", "press b"], "ab", false],
    [["hold tab", "hold a", "release all", "press b"], "ab", false],
    [["hold mouse", "release mouse", "hold a", "release all", "press b"], "ab", true],
    [["hold a", "release all", "press b", "release all", "press c"], "abc", false],
    [["hold a", "focus #4", "release all", "press b"], "ab", false],
    [["hold a", "wait 20", "release A", "press b"], "ab", true],
    [["hold a", "release mouse", "press b"], "ab", false],
    [["hold a", "release c", "press b"], "ab", false],
    [["hold a", "focus #4", "release a", "press b"], "ab", false],
    [['type "De"', "wait 100", "press a", "key r"], "dear", true],
    [["press a", "press b"], "ac", false],
    [["press a", "press tab", "press b"], "ab", false],
    [["press a+tab+b"], "ab", false],
    [["press cmd+a+b"], "ab", false],
    [["press a", "press ctrl+r", "press b"], "ab", false],
    [['type "Cafe"', 'type "\u0301!"'], "Café!", true],
    [['type #3: "Dear " on textfield "Title"', 'type #3 "Sam"'], "Dear Sam", true],
    [['type #3 "Dear "', 'type #4 "Sam"'], "Dear Sam", false],
    [['type #3 "Dear "', 'type #4 "Sam"'], "Dear S", false],
    [['type "Dear "', "press tab", 'type "Sam"'], "r Sam", false],
    [['type "Dear "', 'note "progress"', 'type "Sam"'], "Dear S", true],
    [['type #3 "Dear "', 'type "Sam"', 'type #4 "Smith"'], "Dear Sam Smith", false],
    [['type "Dear "', "press tab", 'type "Sam"'], "Dear Sam", false],
    [['type "Dear "', "focus #4", 'type "Sam"'], "Dear Sam", false],
    [['type "Dear "', "click 30 50", 'type "Sam"'], "Dear Sam", false],
    [['type "Dear "', 'type "Sam"'], "Dear Pat", false],
  ] as const) {
    const guard = replayGuard();
    guard.dispatched(act(...lines), "drive");
    const next = guard.check(undefined, act('type "' + retry + '"'), "drive");
    expect.soft(Boolean(next?.reason), lines.join(", ")).toBe(held);
  }
});

test("shifted spaces join equivalent edits in both directions until the receipt arrives", () => {
  for (const keys of [
    ["press shift+a+space+b"],
    ["keypress rightshift+a+spacebar+b"],
    ["key ⇧+a", "press shift+space", "press shift+b"],
    ["press a", "hotkey rightshift+spacebar", "press b"],
  ]) {
    const typed = ['type "A B"'];
    for (const [first, second] of [
      [keys, typed],
      [typed, keys],
    ] as const) {
      const guard = replayGuard();
      const lost = act(...first);
      const check = () => guard.check(undefined, act(...second), "drive")?.reason;
      guard.dispatched(lost, "drive");
      expect.soft(check(), first.join()).toContain("unknown");
      guard.received(result(lost, ...first.map((line) => line + " (ok)")), "drive");
      expect.soft(check(), first.join()).toBeUndefined();
    }
  }
});

test("shifted punctuation protects the exact US edit without removing the symbol", () => {
  for (const [keys, text, unrelated] of [
    [["press shift+a+1+b"], "A!B", ["AB", "A1B", "A?B"]],
    [["press shift+a+2+b"], "A@B", ["AB", "A2B"]],
    [["press shift+a+slash+b"], "A?B", ["AB", "A/B"]],
    [["press shift+a+b+1+c+d"], "AB!CD", ["ABCD", "AB1CD"]],
    [["press shift+a", "press shift+1", "press shift+b"], "A!B", ["AB", "A1B"]],
    [["key rightshift+a+spacebar+1", "keypress ⇧+b"], "A !B", ["A B", "A 1B"]],
    [['type "Hi"', "press shift+1", "key i"], "Hi!i", ["Hii", "Hi1i"]],
    [["press shift+a+equals+b"], "A+B", ["A=B", "AB"]],
    [["press plus", "press shift+2"], "=@", ["=2", "+2"]],
    [["press plus", "press shift+2"], "+@", ["=2", "+2"]],
    [["press shift+equals", "press plus", "press shift+2"], "+=@", ["==@", "=+@"]],
    [["press shift+2", "press a+plus"], "@a=", ["2a=", "a=@"]],
    [["press shift+a+2+slash+3+b"], "A@?#B", ["A@#B", "A2/3B"]],
    [["press shift+1+2+3+4+5+6+7+8+9+0"], "!@#$%^&*()", ["1234567890"]],
  ] as const) {
    const typed = [`type "${text}"`];
    for (const [first, retry] of [
      [keys, typed],
      [typed, keys],
    ] as const) {
      const guard = replayGuard();
      const lost = act(...first);
      const check = () => guard.check(undefined, act(...retry), "drive")?.reason;
      guard.dispatched(lost, "drive");
      expect.soft(check(), first.join()).toContain("unknown");
      if (first === keys)
        for (const other of unrelated)
          expect
            .soft(guard.check(undefined, act(`type "${other}"`), "drive")?.reason, other)
            .toBeUndefined();
      guard.received(result(lost, ...first.map((line) => line + " (ok)")), "drive");
      expect.soft(check(), first.join()).toBeUndefined();
    }
  }
});

test("exact shifted fragments cross edit boundaries without losing punctuation", () => {
  const long = "abcdefghijklmno0123456789pqrstuvwxyz";
  for (const [keys, held, unrelated] of [
    [
      ["press plus", "press shift+2+3"],
      ["=@", "+@"],
      ["=2", "+2", "=#", "+#"],
    ],
    [
      ["press shift+3+2", "press plus"],
      ["@=", "@+"],
      ["2=", "2+", "#=", "#+"],
    ],
    [["press shift+equals", "press shift+3+2"], ["+#"], ["=#", "+3", "+@"]],
    [
      ["press shift+a+1", "press shift+2+b"],
      ["A!@", "!@B"],
      ["AB", "A@B", "A!B"],
    ],
    [["press plus", "press shift+tab+2+3"], [], ["=@", "+@"]],
    [["press shift+2+3", "press tab", "press plus"], [], ["#=", "#+"]],
    [
      ["press shift+1+2", 'type "' + long + '"'],
      ["!@" + long.slice(0, 21)],
      ["@" + long.slice(0, 21), "12" + long.slice(0, 21)],
    ],
    [
      ['type "' + long + '"', "press shift+2+3"],
      [long.slice(-21) + "@#"],
      [long.slice(-21) + "@", long.slice(-21) + "23"],
    ],
  ] as const) {
    const guard = replayGuard();
    const lost = act(...keys);
    const retry = (text: string) => guard.check(undefined, act('type "' + text + '"'), "drive");
    guard.dispatched(lost, "drive");
    for (const text of held) expect.soft(retry(text)?.reason ?? "", text).toContain("unknown");
    for (const text of unrelated) expect.soft(retry(text)?.reason, text).toBeUndefined();
    guard.received(result(lost, ...keys.map((line) => line + " (ok)")), "drive");
    for (const text of held) expect.soft(retry(text)?.reason, text).toBeUndefined();
  }
});

test("shifted punctuation is not an edit under a held shortcut modifier", () => {
  for (const key of ["command", "ctrl", "option", "fn"]) {
    const guard = replayGuard();
    const line = "press shift+a+1+b";
    const check = () => guard.check(undefined, act('type "A!B"'), "drive")?.reason;
    guard.dispatched(act("hold " + key, line), "drive");
    expect.soft(check(), key).toBeUndefined();
    guard.dispatched(act("hold " + key, "release " + key, line), "drive");
    expect(check()).toContain("unknown");
  }
});

test("navigation within one chord separates the printable edits on each side", () => {
  for (const [line, held, unrelated] of [
    ["press a+b+tab", ["ab"], ["ba"]],
    ["key tab+a+a+b", ["aab"], ["aba"]],
    ["press a+b+tab+a+b", ["ab"], ["abab"]],
    ["hotkey(a+b+arrowleft+c+d+pgdn+e+f)", ["ab", "cd", "ef"], ["bc", "de", "abcd", "cdef"]],
    ["keypress a+spacebar+b+home+c+slash+d", ["a b", "c/d"], ["a bc/d"]],
    ["press a+b+rightshift+tab+c+d", ["AB", "CD"], ["ABCD"]],
    ["press shift+a+b+1+c+d", ["AB", "CD"], ["AB1CD", "ABCD"]],
    ["press shift+a+space+b+tab+c+space+d", ["A B", "C D"], ["ABCD", "BC"]],
    ["press shift+a+b+space+c+d", ["AB", "CD", "AB CD"], ["BC", "AC"]],
    ["press shift+a+space+1+b", [], ["A B", "A 1B"]],
    ["press shift+a+slash+b", [], ["A B", "A/B"]],
    ["press option+shift+a+space+b", [], ["A B"]],
    ["press shift+a+1+b+tab+c+slash+d", ["A!B", "C?D"], ["A!BC?D", "ABCD"]],
    ["press option+shift+a+1+b", [], ["A!B"]],
    ["press command+shift+a+1+b", [], ["A!B"]],
    ["press ctrl+shift+a+slash+b", [], ["A?B"]],
    ["press a+b+command+tab+c+d", [], ["ab", "cd"]],
    ["press control+a+b+tab", [], ["ab"]],
    ["press option+a+b+tab", [], ["ab"]],
  ] as const) {
    const guard = replayGuard();
    const lost = act(line);
    guard.dispatched(lost, "drive");
    const retry = (text: string) => guard.check(undefined, act('type "' + text + '"'), "drive");
    for (const text of held) expect.soft(retry(text)?.reason, line).toContain("unknown");
    for (const text of unrelated) expect.soft(retry(text)?.reason, line).toBeUndefined();
    const echo = line.startsWith("hotkey(") ? "hotkey a+b+arrowleft+c+d+pgdn+e+f" : line;
    guard.received(result(lost, echo + " (ok)"), "drive");
    for (const text of held) expect.soft(retry(text)?.reason, line).toBeUndefined();
  }
});

test("only the nearest printable run joins adjacent typing and its cuts", () => {
  const guard = replayGuard();
  const lost = act('type "Dear "', "key a+b+tab+c+d", 'write " Sam"');
  guard.dispatched(lost, "drive");
  const retry = (text: string) => guard.check(undefined, act('type "' + text + '"'), "drive");
  for (const text of ["Dear ab", "Dear a", "cd Sam", "d Sam"])
    expect.soft(retry(text)?.reason, text).toContain("unknown");
  for (const text of ["Dear abc", "bc", "bcd Sam", "Dear Sam", "Dear abcd Sam"])
    expect.soft(retry(text)?.reason, text).toBeUndefined();
  guard.received(
    result(lost, 'type "Dear " (ok)', "key a+b+tab (ok)", 'write " Sam" (ok)'),
    "drive",
  );
  expect(retry("cd Sam")?.reason).toContain("unknown");
});

test("a long repeated chord keeps key order without manufacturing every substring", () => {
  const guard = replayGuard();
  const chars = "ab".repeat(800);
  const call = act("press " + chars.split("").join("+"), "press c");
  guard.dispatched(call, "drive");
  const retry = (text: string) => guard.check(undefined, act('type "' + text + '"'), "drive");
  expect(retry(chars + "c")?.reason).toContain("unknown");
  expect(retry("abab")?.reason).toBeUndefined();
  guard.received(result(call, ...call.input.lines.map((line) => line + " (ok)")), "drive");
  expect(retry(chars + "c")?.reason).toBeUndefined();
});

test("only the complete original acknowledgement retires its related edit claims", () => {
  for (const [lines, retry] of [
    [["press a"], 'type "A"'],
    [["press a", "key b"], 'type "ab"'],
    [["press shift+h", "press i"], 'type "Hi"'],
    [["hold a", "release a", "press b"], 'type "ab"'],
    [['type "Dear "', 'type "Sam"'], 'type "Dear Sam"'],
    [['type "Dear "', 'note "progress"', 'type "Sam"'], 'type "Dear Sam"'],
  ] as const) {
    const guard = replayGuard();
    const first = act(...lines);
    const again = act(...lines);
    const replies = lines.map((line) => line + " (ok)");
    const held = () => guard.check(undefined, act(retry), "drive")?.reason;
    guard.dispatched(first, "drive");
    guard.dispatched(again, "drive");
    guard.received(result(again, ...replies), "drive");
    expect(held()).toContain("unknown");
    guard.received(result(first, ...replies), "drive");
    expect(held()).toBeUndefined();
    const lost = act(...lines);
    guard.dispatched(lost, "drive");
    guard.received(result(lost, ...replies.slice(1)), "drive");
    guard.received(result(lost, ...replies), "drive");
    expect(held()).toContain("unknown");
  }
});

test("waits and overlays keep only the last move in the current mouse gesture", () => {
  for (const overlay of [["wait 100"], ["point 12 34"], ["wait 10", "point ١٢ ٣٤"]]) {
    const gesture = act("move 640 480", ...overlay, "hold mouse", "release mouse");
    for (const [click, repeat] of [
      ["click 10 20", false],
      ["click 640 480", true],
    ] as const) {
      for (const [first, next] of [
        [act(click), gesture],
        [gesture, act(click)],
      ] as const) {
        const guard = replayGuard();
        guard.dispatched(first, "drive");
        expect.soft(!!guard.check(undefined, next, "drive")?.reason, overlay.join()).toBe(repeat);
      }
    }
  }
  const guard = replayGuard();
  guard.dispatched(act("click 10 20"), "drive");
  for (const lines of [
    ["hold mouse"],
    ["move 640 480", "press tab", "hold mouse"],
    ["move 640 480", 'point "Click Apply"', "hold mouse"],
  ]) {
    expect(guard.check(undefined, act(...lines), "drive")?.reason).toContain("unknown");
  }
});

test("pointer phrases cannot earn a picture from plain acknowledgements in a mixed batch", () => {
  for (const [point, matches] of [
    ['point "Click Apply"', false],
    ['point "640 480"', false],
    ["point Click Apply", false],
    ["point 640 480", true],
    ['point 640 480:"Apply"', true],
    ['point 640 480"Apply"', true],
    ['point #3:"Apply"', true],
    ['point #100000:"Apply"', true],
    ["point -1 2", false],
    ["point 3 -0.5001", false],
    ["point -0.5 3", true],
    ["point -٠.٥ ３", true],
    ["point 2 2147483648", false],
    ["point ٢١٤٧٤٨٣٦٤٨ 2", false],
    ["point 2147483647.1 2", false],
    ["point 2147483647 2", true],
    ['point #١٠٠٠٠٠:"Apply"', true],
    ["point #0", false],
    ["point #００００００", false],
    ["point #100001", false],
    ['point #١٠٠٠٠١:"Apply"', false],
    ['point 3 4\u001c:"Apply"', true],
    ['point 3 4\ufeff:"Apply"', false],
    ['point 3 4:"\uFEFF"', false],
    ['point 3 4:"' + "a".repeat(120) + '"', true],
    ['point 3 4:"' + "a".repeat(121) + '"', false],
    ["point 640 480 Apply", false],
    ["point ٦٤٠ ٤٨٠", true],
    ['point #3 "Apply"', true],
  ] as const) {
    const lines = [point, "press cmd+n"];
    const receipt = result(act(...lines), ...lines.map((line) => line + " (ok)"));
    expect.soft(matchesActForPicture(lines, receipt.content, "ran"), point).toBe(matches);
  }
});

test("an impossible element reply never settles another input in the batch", () => {
  for (const line of [
    "click #0",
    "wait #0",
    "sleep #7",
    "inspect #8",
    "press #٠",
    "key #100001",
    "hotkey #000000",
    "keypress #１２３４５６７",
    "press #3 tab",
    "rightclick #3",
    "right_click #3",
    "right click #3",
    "dblclick #3",
    "double #3",
    "focus #0",
    "point #100001",
    "hover #3",
    "drag #3",
    "scroll #3",
    'type #0 "hi"',
    'write #100001: "hi"',
    'type #3 ""',
    "type #3 bare",
  ]) {
    const batch = act(line, "press cmd+n");
    const receipt = result(batch, line + " (ok)", "press cmd+n (ok)");
    expect.soft(confirmedAct(batch.input.lines, receipt, "drive"), line).toBe(false);
    const guard = replayGuard();
    guard.dispatched(batch, "drive");
    guard.received(receipt, "drive");
    expect.soft(guard.check(undefined, act("press cmd+n"), "drive")?.reason, line).toBeTruthy();

    const key = act(line, "press return");
    const enter = returnGuard();
    enter.dispatched(key, "drive");
    enter.received(result(key, line + " (ok)", "press return (ok)"), "drive");
    expect.soft(enter.heldBy(key.toolCallId), line).toBe(true);
    const simulated = result(key, line + " (ok, simulated)", "press return (ok, simulated)");
    expect.soft(confirmedAct(key.input.lines, simulated, "dry-run"), line).toBe(false);
    const early = act("press return", line);
    const refusal = result(early, "press return (refused: guide mode never acts)");
    expect.soft(confirmedAct(early.input.lines, refusal, "guide"), line).toBe(false);
  }
  for (const suffix of [' (ok, into textfield "Search")', secure]) {
    const line = 'type #0 "hi"';
    expect.soft(confirmedAct([line], result(act(line), line + suffix), "drive")).toBe(false);
  }
});

test("valid element IDs, quoted hashes and coordinate commands still settle", () => {
  for (const line of [
    "click #000001",
    "key #١٠٠٠٠٠",
    "focus #7",
    'type #9: "hello"',
    'write #13 "hi"',
    'type "#0"',
    'point #2 "Save"',
    "scroll 2 4 0 1",
    "double 22 44",
    "click 10 20 # note",
  ]) {
    const batch = act(line, "press cmd+n");
    expect
      .soft(
        confirmedAct(batch.input.lines, result(batch, line + " (ok)", "press cmd+n (ok)"), "drive"),
        line,
      )
      .toBe(true);
  }
});

test("a refusal for an impossible element cannot validate a later picture", () => {
  for (const [line, matches] of [
    ["click #0", false],
    ["click #2", true],
  ] as const) {
    const reply = result(act(line), line + " (denied: not confirmed)");
    expect.soft(matchesActForPicture([line], reply.content, "stopped"), line).toBe(matches);
  }
});
