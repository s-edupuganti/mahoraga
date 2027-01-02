import { expect, test } from "@playwright/test";
import { freefallToolName, SCREEN_DO } from "../../contracts/screen-tools";
import { inputBatchRefusal, returnGuard, screenReply } from "../../electron/mahoraga/return-guard";

function heldAfter(
  lines: string[],
  receipts: string[],
  reservesReturn = true,
  mode: "drive" | "dry-run" | "guide" = "drive",
) {
  const guard = returnGuard();
  const action = {
    toolCallId: "step-0/1",
    parentToolCallId: "step-0",
    toolName: freefallToolName("act"),
    input: { lines },
  };
  guard.dispatched({ type: "tool_call", ...action }, mode);
  expect(guard.heldBy(action.toolCallId)).toBe(reservesReturn);
  guard.received(
    {
      type: "tool_result",
      ...action,
      isError: false,
      details: {},
      content: receipts.map((text) => ({ type: "text" as const, text })),
    },
    mode,
  );
  const held = guard.heldBy(action.toolCallId);
  const next = guard.refusal("act", { surface: "screen", kind: "drive" }, false);
  if (held) expect(next).toContain("Return was not confirmed");
  else expect(next).toBeUndefined();
  return held;
}

test("Return matches only the controller's cleaned issued command", () => {
  for (const line of [
    "\u0085press return",
    "1.\u001fpress(return)\u001f;",
    "\u001c٣)\u001dpress(return)\u001e",
    "•\u0085press(return)\u2028;\u001c",
  ]) {
    expect(heldAfter([line], ["press return (ok)"]), line).toBe(false);
    for (const receipt of [
      line + " (ok)",
      "\u0085press return (ok)",
      "press return (ok)\u001f",
      "\ufeffpress return (ok)",
      "press return (denied: not confirmed) (ok)",
      "press return (ok)\n",
    ])
      expect(heldAfter([line], [receipt]), receipt).toBe(true);
  }
});

test("Return preserves BOM, quoted whitespace and comments in the expected echo", () => {
  for (const [issued, exact, changed] of [
    ["type draft\ufeff", "type draft\ufeff", "type draft"],
    ["type(“a\u001fb”)\u0085;", 'type "a\u001fb"', 'type "a b"'],
    ["\u0085press tab # keep", "press tab # keep", "press tab"],
  ] as const) {
    const lines = [issued, "press return"];
    expect(heldAfter(lines, [exact + " (ok)", "press return (ok)"])).toBe(false);
    expect(heldAfter(lines, [changed + " (ok)", "press return (ok)"])).toBe(true);
  }
});

// Freefall 0.4.0 commands.py uses Python whitespace for the verb, first key and
// individual chord parts. The first five separators below are missing from JS \s.
for (const code of [0x85, 0x1c, 0x1d, 0x1e, 0x1f, 0xb, 0xc, 0x2028, 0x2029]) {
  const gap = String.fromCodePoint(code);
  const label = "U+" + code.toString(16).toUpperCase().padStart(4, "0");
  const enter = "press" + gap + "return";
  const folder = "keypress" + gap + "shift+" + gap + "cmd+g";
  const click = "click 10 20";

  test(label + " separates keys without hiding a batch boundary", () => {
    for (const line of [
      enter,
      gap + "1." + gap + "key" + gap + "enter",
      "hotkey(cmd" + gap + "+" + gap + "ret)",
      "hold" + gap + "↩,1",
      "key ctrl+" + gap + "j",
      "press return" + gap + "once",
    ]) {
      expect(inputBatchRefusal([line, "wait 100", click]), line).toContain("Return must");
      expect(inputBatchRefusal([line, "sleep" + gap + "20"])).toBeUndefined();
    }
    expect(inputBatchRefusal([folder, click])).toContain("folder shortcut");
  });

  test(label + " distinguishes syntax from literal text and quoted line breaks", () => {
    for (const line of [
      "press tab" + gap + "return",
      'write "press return"',
      gap + 'type "literal \\\\n"' + gap,
      "type" + gap + "#2:" + gap + '"not a key"',
      'type #2 "safe"' + gap + 'on textfield "go\\n"',
    ])
      expect(inputBatchRefusal([line, click]), line).toBeUndefined();
    expect(inputBatchRefusal(["type" + gap + "“hello\\n”", click])).toContain("Return must");
  });

  test(label + " in the line sent to the Mac can produce a Return", () => {
    // The Swift client reparses the dispatched line. It can retain a separator
    // even when Python stripped it while parsing the argument.
    for (const line of [
      "write" + gap + '"press return"',
      "type:" + gap + '"hello"',
      "type(" + gap + '"hello")',
      'type("hello"' + gap + ")",
      'type "one' + gap + 'two"',
      'type #2 "one' + gap + 'two"',
    ])
      expect(Boolean(inputBatchRefusal([line, click])), line).toBe(code !== 0x1f);
  });

  test(label + " protects both direct and delegated replies and their nested actions", () => {
    const calls = [enter, click].map((line, index) => ({
      type: "toolCall" as const,
      id: "step-" + index,
      name: SCREEN_DO,
      arguments: { lines: [line] },
    }));
    const reply = screenReply({
      role: "assistant",
      content: calls,
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      timestamp: 0,
      stopReason: "toolUse",
      usage: {
        input: 0,
        output: 0,
        totalTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    for (const call of calls) {
      // Only the direct caller passes its top-level ID. The worker checks the side reply.
      expect(reply.refusal(SCREEN_DO, call.arguments, call.id)).toContain("separate");
      expect(reply.refusal(SCREEN_DO, call.arguments)).toContain("separate");
    }
    // Both routes eventually use the same raw act. A missing or refused receipt holds input.
    expect(heldAfter([enter], [enter + " (denied: not confirmed)"])).toBe(true);
  });
}

test("a colon before element text changes which history can produce Return", () => {
  // Freefall 0.4.0 commands.py:375,397–401 checks history before removing
  // the colon. A bare role after the colon leaves an unquoted tail, rejected
  // before dispatch. A closing quote can instead make the whole payload text.
  for (const [line, risksReturn] of [
    ['type #4 "go\\n" on textfield', true],
    ['type #4 "go\\n" on textfield (ok)', true],
    ['type #4: "go\\n" on textfield', false],
    ['type #4 : "go\\n" on textfield (ok)', false],
    ['type #4: "go\\n"', true],
    ['type #4: "go\\n" on textfield "Path"', true],
    ['type #4: "safe" on textfield "go\\n"', true],
    ['type #4 "safe" on textfield "go\\n"', false],
    ['type #4 "go\\\\n" on textfield', false],
  ] as const) {
    const refusal = inputBatchRefusal([line, "click 1 2"]);
    if (risksReturn) expect(refusal, line).toContain("Return must");
    else expect(refusal, line).toBeUndefined();
    expect(heldAfter([line], [line + " (denied: not confirmed)"], risksReturn), line).toBe(
      risksReturn,
    );
  }
});

test("Return stays last across quoted history, Unicode element syntax and key punctuation", () => {
  for (const line of [
    'type #4 "a\u2028b" on textfield',
    "type #4 'go\\n' on textfield",
    'type #４ "go\\n"',
    'type #4\u0085"go\\n"',
    "press return;",
  ]) {
    expect(inputBatchRefusal([line, "click 1 2"]), line).toContain("Return must");
    expect(heldAfter([line], [line + " (denied: not confirmed)"]), line).toBe(true);
  }
  // NEL between the element ID and its payload is a separator, not typed text.
  const literal = 'type #4\u0085"go\\\\n"';
  expect(inputBatchRefusal([literal, "click 1 2"])).toBeUndefined();
  expect(heldAfter([literal], [literal + " (denied: not confirmed)"], false)).toBe(false);
});

test("an element label is ignored only for a recognised history suffix before colon removal", () => {
  for (const line of [
    'type #4: "safe" on textfield "go\\n"',
    'type #4 "safe" on ? "go\\n"',
    'type #4 "safe" on textfield "go\\n" "more"',
    'type #4 "go\\n" on textfield "safe"',
  ])
    expect(inputBatchRefusal([line, "click 1 2"]), line).toContain("Return must");
  expect(
    inputBatchRefusal(['type #4 "safe" on textfield in "go\\n"', "click 1 2"]),
  ).toBeUndefined();
});

for (const suffix of [
  "on textfield (ok)",
  'on textfield "Path" (ok)',
  'on textfield in "Path"\u0085(ok)',
  'on textfield "A (B)"(ok)',
  "on textfield (" + "s".repeat(300) + ")",
  // The controller also recognises an exact match against the current
  // element even outside the usual description grammar.
  "on field2 (ok)",
  'on textfield "P"ath" (ok)',
]) {
  test("element history preserves Return before " + suffix.slice(0, 30), () => {
    expect(inputBatchRefusal(['type #4 "go\\n" ' + suffix, "click 1 2"])).toContain("Return must");
    expect(inputBatchRefusal(['type #4 "go\\\\n" ' + suffix, "click 1 2"])).toBeUndefined();
  });
}

test("a history status and label do not themselves type newlines", () => {
  expect(
    inputBatchRefusal(['type #4 "safe" on textfield "Path\\n" (ok\u0085here)', "click 1 2"]),
  ).toBeUndefined();
});

test("extra keys do not erase the folder shortcut within a chord", () => {
  for (const chord of ["cmd+rightcmd+shift+g", "cmd+shift+g+t"])
    expect(inputBatchRefusal(["press " + chord, "type folder"])).toContain("folder shortcut");
  expect(inputBatchRefusal(["press cmd+shift+t", "click 1 2"])).toBeUndefined();
});

test("Guide and dry-run may echo a Unicode Return separator only in the issued key", () => {
  for (const separator of ["\u2028", "\u2029"]) {
    for (const key of ["press", "key", "hotkey", "keypress", "hold"]) {
      const echo = key + separator + "return";
      const issued = ["1.\u0085" + echo];
      // Python accepts this separator. The ordinary macOS key parser rejects it.
      expect.soft(heldAfter(issued, [echo + " (ok)"])).toBe(true);
      for (const [mode, status] of [
        ["guide", " (refused: guide mode never acts)"],
        ["dry-run", " (ok, simulated)"],
      ] as const) {
        expect.soft(heldAfter(issued, [echo + status], true, mode)).toBe(false);
        expect.soft(heldAfter(issued, [echo + status])).toBe(true);
        for (const altered of [
          key + " return" + status,
          echo + " (ok)",
          echo + status + separator,
          echo + separator + status,
          echo + " (denied: not confirmed)" + status,
        ])
          expect.soft(heldAfter(issued, [altered], true, mode)).toBe(true);
        for (const extra of [" // note", " once", separator + "press return"]) {
          const line = echo + extra;
          expect.soft(heldAfter([line], [line + status], true, mode)).toBe(true);
        }
      }
      // Incomplete batches retain the existing strict line-boundary check.
      const stopped = [echo + " (refused: guide mode never acts)"];
      expect.soft(heldAfter([...issued, "wait 10"], stopped, true, "guide")).toBe(true);
    }
  }
});
