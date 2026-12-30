import { expect, test } from "@playwright/test";
import { parseScreenCommandLine } from "../../contracts/screen-command";
import { matchesScreenReply } from "../../contracts/screen-outcome";
import { withScreenMode } from "../../contracts/screen-tools";
import { screenRefusalWords, screenRowWords } from "../../contracts/screen-words";
import type { TimelineToolStatus } from "../../contracts/timeline-types";

const CLICK = { lines: ["click 10 20"] };

function row(
  tool: string,
  input: unknown = {},
  mode?: string,
  status: TimelineToolStatus = "success",
) {
  return screenRowWords({
    toolName: `mcp__freefall__freefall_${tool}`,
    input,
    status,
    output:
      mode === undefined
        ? { content: [{ type: "text", text: "[]" }], details: { server: "freefall" } }
        : { content: [], details: withScreenMode({ server: "freefall" }, mode) },
  });
}

test("a finished step that never clicks says what it did", () => {
  expect(row("observe")).toBe("Looked at the screen");
  expect(row("decide", { questions: [] })).toBe("Asked about the screen");
  expect(row("task_status", { id: 7 })).toBe("Checked on a screen task");
  expect(row("tasks")).toBe("Listed the screen tasks");
  expect(row("stop")).toBe("Stopped the screen work");
  expect(row("set_mode", { mode: "drive" })).toBe("Switched the screen to drive mode");
  expect(row("set_mode")).toBe("Switched the screen mode");
  expect(row("run_task", { text: "Export the chart", mode: "drive" })).toBe(
    "Started a screen task: Export the chart",
  );
});

test("a pointing mode reads as pointed and a clicking mode as clicked", () => {
  const instruction = { instruction: "Click the Apply button" };
  for (const mode of ["dry-run", "guide"]) {
    expect(row("act", CLICK, mode), mode).toBe("Pointed: click 10 20");
    expect(row("point", instruction, mode), mode).toBe("Pointed: Click the Apply button");
  }
  for (const mode of ["background", "drive"]) {
    expect(row("act", CLICK, mode), mode).toBe("Clicked: click 10 20");
    expect(row("point", instruction, mode), mode).toBe("Clicked: Click the Apply button");
  }
});

test("only clicks read as clicked", () => {
  expect(row("act", { lines: ["click #3", "double 4 5"] }, "drive")).toBe(
    "Clicked: click #3; double 4 5",
  );
  expect(row("act", { lines: ['type "hi"'] }, "drive")).toBe('Acted: type "hi"');
  expect(row("act", { lines: ["click 1 2", "press cmd+s"] }, "background")).toBe(
    "Acted: click 1 2; press cmd+s",
  );
  expect(row("point", { instruction: "Scroll down" }, "drive")).toBe("Acted: Scroll down");
});

test("a step whose mode is unknown claims neither pointing nor clicking", () => {
  expect(row("act", CLICK)).toBe("Screen step: click 10 20");
  expect(row("act", CLICK, "something new")).toBe("Screen step: click 10 20");
  expect(row("point", { instruction: "Click Send" })).toBe("Screen step: Click Send");
  expect(
    screenRowWords({ toolName: "mcp__freefall__freefall_act", input: CLICK, status: "running" }),
  ).toBe("Screen step: click 10 20");
});

test("a running or failed step is named by what was asked, not as done", () => {
  for (const status of ["running", "error"] as const) {
    expect(row("observe", {}, undefined, status)).toBe("Look at the screen");
    expect(row("set_mode", { mode: "drive" }, undefined, status)).toBe(
      "Switch the screen to drive mode",
    );
    expect(row("run_task", { text: "Export" }, undefined, status)).toBe(
      "Start a screen task: Export",
    );
    expect(row("act", CLICK, "drive", status)).toBe("Screen step: click 10 20");
  }
});

test("an unknown or malformed Freefall step still has a readable name", () => {
  expect(row("read_menu_bar")).toBe("Screen step: read menu bar");
  expect(row("constructor")).toBe("Screen step: constructor");
  expect(row("act", { lines: [] }, "drive")).toBe("Screen step: act");
  expect(row("point", undefined, "guide")).toBe("Screen step: point");
  expect(row("run_task")).toBe("Started a screen task");
  expect(row("")).toBe("Screen step");
  expect(
    screenRowWords({ toolName: "mcp__freefall__write_marker", input: {}, status: "success" }),
  ).toBe("Screen step: write marker");
});

test("a long step is shortened to one line", () => {
  const words = row("act", { lines: [`type "${"a".repeat(200)}"`, "press\nenter"] }, "drive");
  expect(words).toHaveLength("Acted: ".length + 80);
  expect(words).toMatch(/…$/);
});

test("other tools keep their own wording", () => {
  for (const toolName of ["bash", "read", "codemode", "mcp__github__create_issue"]) {
    expect(screenRowWords({ toolName, input: {}, status: "success" }), toolName).toBeUndefined();
  }
});

function replied(tool: string, input: unknown, mode: string | undefined, ...reply: string[]) {
  return screenRowWords({
    toolName: `mcp__freefall__freefall_${tool}`,
    input,
    status: "success",
    output: {
      content: reply.map((text) => ({ type: "text", text })),
      details: mode === undefined ? {} : withScreenMode({ server: "freefall" }, mode),
    },
  });
}

test("a click Freefall ran reads as clicked, whatever its text looks like", () => {
  expect(replied("act", CLICK, "drive", "click 10 20 (ok)")).toBe("Clicked: click 10 20");
  const typed = 'type "(denied: no)"';
  expect(replied("act", { lines: [typed] }, "drive", `${typed} (ok)`)).toBe(`Acted: ${typed}`);
});

test("command spelling labels actions from their verb while keeping their original words", () => {
  const clicks = ["- dblclick(1, 2)", "1. right-click 2 3", "`click #4`"];
  expect(row("act", { lines: clicks }, "drive")).toBe("Clicked: " + clicks.join("; "));
  for (const [line, echo, verb] of [
    ["- point 1 2", "point 1 2", "Pointed"],
    ["1. sleep(100)", "sleep 100", "Waited"],
    ['write "dblclick(1, 2)"', 'write "dblclick(1, 2)"', "Acted"],
  ] as const) {
    expect(replied("act", { lines: [line] }, "drive", echo + " (ok)")).toBe(verb + ": " + line);
  }
});

test("legacy left clicks retain their timeline label without relabeling typed text", () => {
  for (const verb of ["left click", "left-click", "left_click", "leftclick"]) {
    const line = verb + " 1 2";
    expect(replied("act", { lines: [line] }, "drive", line + " (ok)")).toBe("Clicked: " + line);
    const typed = 'type "' + line + '"';
    expect(row("act", { lines: [typed] }, "drive")).toBe("Acted: " + typed);
  }
});

test("comment parsing preserves element numbers and long internal whitespace", () => {
  const click = "click" + " ".repeat(100_000) + "1 2";
  const parsed = parseScreenCommandLine(click);
  expect(parsed.echo).toBe(click);
  expect(parsed.args).toBe("1 2");
  expect(parseScreenCommandLine("click #42  \t # note").echo).toBe("click #42");
  expect(parseScreenCommandLine("press #12 \t // note").echo).toBe("press #12");
  const multiline = "click 1 2 // note\nclick 3 4";
  expect(parseScreenCommandLine(multiline).echo).toBe(multiline);
  const typed = 'type "left click #42 // note"';
  expect(parseScreenCommandLine(typed).echo).toBe(typed);
});

test("Unicode element numbers stay in the exact reply without lowering point permissions", () => {
  for (const [line, echo, args] of [
    ["click #٣ #３", "click #٣", "#٣"],
    ["press #３ // target", "press #３", "#３"],
    ["1. click(#𝟛 // target)", "click #𝟛", "#𝟛"],
  ] as const) {
    expect(parseScreenCommandLine(line), line).toMatchObject({ echo, args });
    expect(matchesScreenReply(line, echo + " (ok)", "ok")).toBe(true);
    expect(matchesScreenReply(line, echo.replace(args, "#3") + " (ok)", "ok")).toBe(false);
    expect(parseScreenCommandLine("point " + args).plain).toBe(false);
  }
});

test("a multiline command stays non-plain without rescanning whitespace", () => {
  const line = "point" + " ".repeat(50_000) + "1 2\nclick 3 4";
  const parsed = parseScreenCommandLine(line);
  expect(parsed.plain).toBe(false);
  expect(parseScreenCommandLine("point  \t  1 2").plain).toBe(true);
  expect(parseScreenCommandLine("point  \t\u001c1 2").plain).toBe(false);
});

test("safety comparisons ignore trailing notes without inventing a successful receipt", () => {
  // Pinned Freefall unwraps a function before it cuts a comment. Some variants
  // are rejected there but must still trigger conservative local checks.
  for (const [call, arg, shortcut] of [
    ["hotkey", "cmd+n", "cmd+n"],
    ["keypress", "⌘+n", "cmd+n"],
    ["key", "shift+command+t", "cmd+shift+t"],
    ["press", "#3", "#3"],
    ["click", "#3", undefined],
    ["double_click", "#3", undefined],
    ["dblclick", "1,2", undefined],
  ] as const) {
    for (const prefix of ["", "1. "]) {
      for (const marker of ["#", "//"]) {
        for (const [command, receipt] of [
          [`${call}(${arg})`, `${call} ${arg}`],
          [`${call}(${arg} ${marker} note)`, `${call} ${arg}`],
          [`${call}((${arg}) ${marker} note)`, `${call} (${arg})`],
          [`${call}(${arg}) ${marker} note`, `${call}(${arg})`],
          [`${call}(${arg}) ${marker} note (blank)`, `${call} ${arg})`],
          [`${call}(${arg}); ${marker} note (blank)`, `${call} ${arg});`],
        ] as const) {
          const line = prefix + command;
          expect(parseScreenCommandLine(line), line).toMatchObject({
            args: arg,
            shortcut,
            echo: receipt,
          });
        }
      }
    }
  }
});

test("shortcut punctuation stays literal in receipts and typed text", () => {
  for (const [line, echo] of [
    ["press cmd+n;", "press cmd+n;"],
    ["key `cmd+n` // note", "key `cmd+n`"],
    ["hotkey((cmd)+(n));", "hotkey (cmd)+(n)"],
    ["keypress rightcmd+(n); # blank", "keypress rightcmd+(n);"],
  ] as const) {
    expect(parseScreenCommandLine(line), line).toMatchObject({ shortcut: "cmd+n", echo });
    const typed = 'type "' + line + '"';
    expect(parseScreenCommandLine(typed)).toMatchObject({ shortcut: undefined, echo: typed });
  }
});

test("Freefall accepts Unicode separators around shortcut and target comments", () => {
  for (const gap of ["\u2028", "\u2029", "\u0085", "\u001c"]) {
    expect(parseScreenCommandLine("press cmd+n" + gap + "// note")).toMatchObject({
      shortcut: "cmd+n",
      echo: "press cmd+n",
    });
    expect(parseScreenCommandLine("click(#3" + gap + "// note)")).toMatchObject({
      args: "#3",
      echo: "click #3",
    });
  }
});

test("a long backtick run in typed text stays literal without stalling the timeline", () => {
  const typed = 'type "' + "`".repeat(150_000) + 'x"';
  const parsed = parseScreenCommandLine("```" + typed + "```");
  expect(parsed.echo).toBe(typed);
  expect(parsed.verb).toBe("type");
});

test("a step Freefall stopped reads as not done", () => {
  for (const outcome of [
    "denied: risk 1.00 (not confirmed)",
    'denied: risky element button "Send (ok)" (not confirmed)',
    "refused: background mode",
    "skipped: interrupted",
    "error: stale_target",
    "error: mode_unavailable",
    "error: off_target_window: blocked by another app's window",
  ]) {
    expect(replied("act", CLICK, "drive", `click 10 20 (${outcome})`), outcome).toBe(
      "Not done: click 10 20",
    );
  }
  expect(replied("act", CLICK, "guide", "click 10 20 (refused: guide mode never acts)")).toBe(
    "Not done: click 10 20",
  );
  expect(replied("act", CLICK, undefined, "click 10 20 (denied: risk 1.00)")).toBe(
    "Not done: click 10 20",
  );
});

test("a step Freefall ran only part of says so", () => {
  const two = { lines: ["click 1 2", "click 3 4"] };
  const words = "Partly done: click 1 2; click 3 4";
  expect(replied("act", two, "drive", "click 1 2 (ok)", "click 3 4 (denied: risk 1.00)")).toBe(
    words,
  );
  expect(
    replied("act", two, "drive", "click 1 2 (ok)", "click 3 4 (error: mode_unavailable)"),
  ).toBe(words);
  expect(replied("act", two, "drive", "click 1 2 (ok)")).toBe(words);
  const half = ["click 1 2 (ok)", "click 3 4 (denied: risk 1.00)"];
  const shown = { lines: ["point 1 2", "click 3 4"] };
  expect(
    replied("act", shown, "guide", "point 1 2 (ok)", "click 3 4 (refused: guide mode never acts)"),
  ).toBe("Partly pointed: point 1 2; click 3 4");
  expect(replied("act", two, undefined, ...half)).toBe("Screen step: click 1 2; click 3 4");
  expect(replied("act", two, "drive", "click 1 2 (denied: risk 1.00)")).toBe(
    "Not done: click 1 2; click 3 4",
  );
});

test("a step that only drew or pointed reads as pointed, whatever the mode", () => {
  const drawing = { lines: ['point 10 20 "Here"', "badge 1 30 40", "wait 5"] };
  const reply = ['point 10 20 "Here" (ok)', "badge 1 30 40 (ok)", "wait 5 (ok)"];
  const asked = drawing.lines.join("; ");
  for (const mode of ["guide", "background", "drive", undefined]) {
    expect(replied("act", drawing, mode, ...reply), mode).toBe(`Pointed: ${asked}`);
    expect(
      replied("act", drawing, mode, reply[0] ?? "", "badge 1 30 40 (not drawn: too many)"),
      mode,
    ).toBe(`Partly pointed: ${asked}`);
    expect(replied("act", drawing, mode, "something unexpected"), mode).toBe(
      `Screen step: ${asked}`,
    );
  }
  expect(replied("act", { lines: ["badge 1 30 40"] }, "dry-run", "badge 1 30 40 (ok)")).toBe(
    "Pointed: badge 1 30 40",
  );
  expect(
    replied(
      "act",
      { lines: ["point 1 2", "click 3 4"] },
      "drive",
      "point 1 2 (ok)",
      "click 3 4 (ok)",
    ),
  ).toBe("Acted: point 1 2; click 3 4");
});

test("a pointer step is judged by the lines it ran", () => {
  const input = { instruction: "Click the Apply button" };
  const ended = (summary: string) => `point "Click the Apply button" (${summary})`;
  expect(
    replied("point", input, "drive", "click 1 2 (ok)", ended("pointer done, 1 steps, setup 9 ms")),
  ).toBe("Clicked: Click the Apply button");
  expect(
    replied(
      "point",
      input,
      "drive",
      "move 1 2 (ok)",
      "click 1 2 (denied: risk 1.00 (not confirmed))",
      ended("pointer stopped (command not run: click 1 2), setup 9 ms"),
    ),
  ).toBe("Not done: Click the Apply button");
  expect(replied("point", input, "drive", ended("error: no pointer lane"))).toBe(
    "Not done: Click the Apply button",
  );
  expect(replied("point", input, "drive", ended("pointer done, 1 steps, setup 9 ms"))).toBe(
    "Screen step: Click the Apply button",
  );
});

test("a reply that does not say whether the step ran makes no claim", () => {
  for (const reply of [
    "something unexpected",
    "click 10 20 (error: no acknowledgement)",
    "click 10 20 (error: target_changed)",
    "click 10 20 (maybe)",
    "click 10 20 (denied: risky element (ok)",
    "click 10 20 (ok, simulatedElsewhere)",
    "(ok)",
  ]) {
    expect(replied("act", CLICK, "drive", reply), reply).toBe("Screen step: click 10 20");
  }
});

test("a step Freefall only simulated reads as practised", () => {
  const words = "Only practised: click 10 20";
  for (const mode of ["dry-run", undefined]) {
    expect(replied("act", CLICK, mode, "click 10 20 (ok, simulated)")).toBe(words);
    expect(replied("act", CLICK, mode, "click 10 20 (ok, simulated, would ask user)")).toBe(words);
  }
  const input = { instruction: "Click the Apply button" };
  expect(
    replied(
      "point",
      input,
      "dry-run",
      "click 1 2 (ok, simulated)",
      'point "Click the Apply button" (pointer pressed, 1 steps, setup 9 ms)',
    ),
  ).toBe("Only practised: Click the Apply button");
});

test("a click that went through never reads as pointed or practised, whatever the saved mode", () => {
  const open = 'open "Calculator"';
  for (const mode of ["guide", "dry-run"]) {
    expect(replied("act", CLICK, mode, "click 10 20 (ok)"), mode).toBe("Screen step: click 10 20");
    expect(replied("act", { lines: [open] }, mode, `${open} (ok)`), mode).toBe(
      `Screen step: ${open}`,
    );
    expect(
      replied(
        "act",
        { lines: ["click 1 2", "click 3 4"] },
        mode,
        "click 1 2 (ok)",
        "click 3 4 (refused: guide mode never acts)",
      ),
      mode,
    ).toBe("Screen step: click 1 2; click 3 4");
    expect(
      replied(
        "point",
        { instruction: "Click Apply" },
        mode,
        "click 1 2 (ok)",
        'point "Click Apply" (pointer done, 1 steps, setup 9 ms)',
      ),
      mode,
    ).toBe("Screen step: Click Apply");
  }
  expect(
    replied(
      "act",
      { lines: ["click 1 2", "click 3 4"] },
      "drive",
      "click 1 2 (ok, simulated)",
      "click 3 4 (ok)",
    ),
  ).toBe("Clicked: click 1 2; click 3 4");
});

test("in dry-run a line that changes nothing still reads as practised, and a drawing as pointed", () => {
  expect(replied("act", { lines: ["move 1 2"] }, "dry-run", "move 1 2 (ok)")).toBe(
    "Only practised: move 1 2",
  );
  expect(replied("act", { lines: ["badge 1 30 40"] }, "dry-run", "badge 1 30 40 (ok)")).toBe(
    "Pointed: badge 1 30 40",
  );
});

test("a batch that was practised and then stopped did nothing", () => {
  expect(
    replied(
      "act",
      { lines: ["click 1 2", "click 3 4"] },
      "dry-run",
      "click 1 2 (ok, simulated)",
      "click 3 4 (denied: risk 1.00)",
    ),
  ).toBe("Not done: click 1 2; click 3 4");
});

function refused(tool: string, input: unknown, text: string) {
  return {
    toolName: `mcp__freefall__freefall_${tool}`,
    input,
    status: "error" as const,
    output: { content: [{ type: "text", text }], details: { server: "freefall" } },
  };
}

test("a mode switch Freefall refused reads as not done, with Freefall's reason", () => {
  for (const reason of [
    "mode unavailable on this client",
    "drive requires explicit app consent",
    "busy, stop the active task first",
  ]) {
    const step = refused(
      "set_mode",
      { mode: "drive" },
      `Error executing tool freefall_set_mode: ${reason}`,
    );
    expect(screenRowWords(step)).toBe("Not done: switch the screen to drive mode");
    expect(screenRefusalWords(step)).toBe(`Freefall said: ${reason}`);
  }
});

test("a failure that is not Freefall's own refusal gives no reason of its", () => {
  const lost = refused("set_mode", { mode: "drive" }, "MCP server freefall disconnected");
  expect(screenRowWords(lost)).toBe("Switch the screen to drive mode");
  expect(screenRefusalWords(lost)).toBeUndefined();
  const text = "Error executing tool freefall_set_mode: no";
  expect(
    screenRefusalWords({ ...refused("set_mode", {}, text), toolName: "bash" }),
  ).toBeUndefined();
  expect(
    screenRefusalWords({ ...refused("set_mode", {}, text), status: "success" }),
  ).toBeUndefined();
});

test("a wait is not a drawing and contrary replies are not proof of success", () => {
  for (const mode of ["drive", "guide", "background", undefined]) {
    expect(replied("act", { lines: ["wait 100"] }, mode, "wait 100 (ok)")).toBe("Waited: wait 100");
    expect(replied("act", { lines: ["wait 100"] }, mode, "click 1 2 (ok)")).toBe(
      "Screen step: wait 100",
    );
  }
  expect(replied("act", CLICK, "drive", "point 10 20 (ok)")).toBe("Screen step: click 10 20");
  expect(replied("act", CLICK, "drive", "wait 50 (ok)")).toBe("Screen step: click 10 20");
  expect(replied("act", CLICK, "drive", "click 10 20 (ok, something new)")).toBe(
    "Screen step: click 10 20",
  );
});
