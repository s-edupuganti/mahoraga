import { mkdtemp, readFile, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { SessionDriverEvent, SessionSnapshot } from "@pi-gui/session-driver";
import { createEmptyDesktopAppState } from "../../contracts/desktop-state";
import {
  levelTooLowReason,
  nobodyAnsweredReason,
  notRunReason,
  userSaidNoReason,
} from "../../contracts/held-step";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { openRunLog, redact } from "../../electron/platform/run-log";
import { screenRowWords } from "../../contracts/screen-words";
import { undoMarkOf } from "../../contracts/undo-mark";
import { FREEFALL_STOPPED_NOTE } from "../../contracts/screen-outcome";
import { createActivityLog } from "../../electron/application/activity-log";
import { INTERRUPTED } from "./screen-driver-results";

const DAY = 86_400_000;
const sessionRef = { workspaceId: "w", sessionId: "s-1" };
const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
const text = (value: string) => ({ content: [{ type: "text", text: value }] });

function setUp() {
  const lines: string[] = [];
  const activity = createActivityLog((event, fields = {}) => {
    const shown = Object.entries(fields).filter(([, value]) => value !== undefined);
    lines.push([event, ...shown.map(([key, value]) => `${key}=${String(value)}`)].join(" "));
  });
  const step = (toolName: string, input: unknown, success: boolean, output: unknown) => {
    const base = { sessionRef, callId: "c1" };
    activity.sessionEvent({
      ...base,
      type: "toolStarted",
      toolName,
      input,
      timestamp: "2026-12-26T00:00:00.000Z",
    });
    activity.sessionEvent({
      ...base,
      type: "toolFinished",
      success,
      output,
      timestamp: "2026-12-26T00:00:01.500Z",
    });
    return lines.splice(0).at(-1);
  };
  return { lines, activity, step };
}

test("each run writes its own file, one line per event, that only this person can read", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "log-")), "logs");
  const log = openRunLog({ dir });
  log.write("app.started", { version: "1.0.1", note: 'two words\nand "more"', missing: undefined });
  log.write("app.quit");
  const [name, ...others] = await readdir(dir);
  expect(others).toEqual([]);
  expect(name).toMatch(/^mahoraga-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d+\.log$/);
  const lines = (await readFile(join(dir, name!), "utf8")).split("\n");
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(
    /^\d{4}-\S+Z app\.started version=1\.0\.1 note="two words\\nand \\"more\\""$/,
  );
  expect(lines[1]).toMatch(/Z app\.quit$/);
  if (process.platform !== "win32") {
    expect((await stat(join(dir, name!))).mode & 0o777).toBe(0o600);
  }
});

test("logs older than two weeks are removed, and nothing else in the folder is", async () => {
  const dir = await mkdtemp(join(tmpdir(), "log-"));
  const old = new Date(Date.now() - 15 * DAY);
  for (const name of ["mahoraga-old-1.log", "notes.txt"]) {
    await writeFile(join(dir, name), "x");
    await utimes(join(dir, name), old, old);
  }
  await writeFile(join(dir, "mahoraga-recent-1.log"), "x");
  openRunLog({ dir }).write("app.started");
  const names = await readdir(dir);
  expect(names).toContain("notes.txt");
  expect(names).toContain("mahoraga-recent-1.log");
  expect(names).not.toContain("mahoraga-old-1.log");
});

test("a folder that cannot be written does not stop the app", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "log-")), "file");
  await writeFile(file, "");
  expect(() => openRunLog({ dir: file }).write("app.started")).not.toThrow();
});

test("keys, tokens, addresses and sign-in links are taken out", () => {
  const secrets = [
    "sk-proj-abcdefghijklmnop1234",
    "AIzaSyA1234567890abcdefghijklmnopqrstu",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcDEF123",
    "0123456789abcdef0123456789abcdef01234567",
    "person@example.com",
  ];
  for (const secret of secrets) {
    expect(redact(`Incorrect key: ${secret}. Try again`)).not.toContain(secret);
  }
  expect(redact("Bearer abc123")).toBe("Bearer [removed]");
  expect(redact("api_key=short1 and token: short2")).not.toMatch(/short/);
  expect(redact("open https://auth.example.com/login?code=77&state=9#x now")).toBe(
    "open https://auth.example.com/[removed] now",
  );
  expect(
    redact(
      "model_not_found: \"The 'gpt-5.5' model is not supported\" model_not_in_accessible_catalog",
    ),
  ).toBe(
    "model_not_found: \"The 'gpt-5.5' model is not supported\" model_not_in_accessible_catalog",
  );
});

test("a step says its kind, decision, outcome and time, and never its content", () => {
  const { step } = setUp();
  const read = step("bash", { command: "cat secret-plan.txt" }, true, text("the plan"));
  expect(read).toBe(
    "step.finished thread=s-1 call=c1 tool=bash surface=shell kind=read decision=allowed ok=true ms=1500",
  );
  const keys = `osascript -e 'tell application "System Events" to keystroke "the plan"'`;
  expect(step("bash", { command: keys }, true, text(""))).toBe(
    "step.finished thread=s-1 call=c1 tool=bash surface=shell kind=drive decision=allowed ok=true ms=1500",
  );
  expect(step("bash", { command: "screencapture plan.png" }, true, text(""))).toMatch(
    /surface=shell kind=capture decision=allowed/,
  );
  expect(step("write", { path: "a", content: "b" }, false, text("disk full: b"))).toMatch(
    /kind=write decision=allowed ok=false/,
  );
  expect(step("write", {}, false, text(levelTooLowReason("shell", "write", "talk")))).toMatch(
    /decision=blocked ok=false/,
  );
  expect(step("write", {}, false, text(userSaidNoReason("shell")))).toMatch(
    /decision=refused ok=false/,
  );
  expect(step("write", {}, false, text(nobodyAnsweredReason("shell")))).toMatch(
    /decision=blocked ok=false/,
  );
  const ended = notRunReason("shell", "the run ended before the question was answered.");
  expect(step("write", {}, false, text(ended))).toMatch(/decision=not-run ok=false/);
  // Mahoraga itself held this one back.
  const refused = notRunReason("shell", "screen input cannot run beside a script.");
  expect(step("write", {}, false, text(refused))).toMatch(/decision=blocked ok=false/);
  // Pi says this of a step that had begun too, so it is no proof that nothing ran.
  expect(step("write", {}, false, text("Operation aborted"))).toMatch(
    /decision=allowed ok=false/,
  );
});

test("a screen step says Freefall's mode and outcome words, but not what was typed", () => {
  const { step } = setUp();
  const act = step(screen("act"), { lines: ['type "hunter2 (ok)"'] }, true, {
    content: [
      { type: "text", text: 'type "hunter2 (ok)" (simulated)' },
      { type: "text", text: "click 1 2 (error: stale_target)" },
      { type: "text", text: "say (hunter2)" },
    ],
    details: { screenMode: "dry-run" },
  });
  expect(act).toMatch(
    /kind=point .*mode=dry-run outcome=unclear replies=simulated,error:stale_target,unknown/,
  );
  expect(act).not.toContain("hunter2");
  const refused = "click 1 2 (error: mode_unavailable)";
  expect(
    step(screen("act"), { lines: ["click 1 2"] }, true, {
      content: [refused, FREEFALL_STOPPED_NOTE].map((line) => ({ type: "text", text: line })),
    }),
  ).toMatch(/ outcome=stopped replies=error:mode_unavailable( |$)/);
  expect(
    step(screen("observe"), {}, true, text('{"mode":"dry-run","label":"Paused","seq":4}')),
  ).toMatch(/kind=observe .*mode=dry-run label=Paused/);
  expect(
    step(screen("set_mode"), { mode: "drive" }, false, text("mode unavailable on this client")),
  ).toMatch(/ok=false .*asked=drive reason=mode unavailable on this client/);
});

test("a step of the built-in driver says what it came to, but not what was typed", () => {
  const { step } = setUp();
  const input = { text: "hunter2" };
  for (const [reply, success, outcome] of [
    ["✅ typed 7 character(s) in window 9 of pid 4. Seen: hunter2.", true, "ran"],
    ["Partly done: typed hunter2.", true, "partly"],
    ["Refused: hunter2.", true, "failed"],
    ["Sent, but probably had no effect: hunter2.", true, "unclear"],
    [INTERRUPTED, false, "unclear"],
    ["window not found", false, "failed"],
    ["MCP request timed out after 120000ms", false, "unclear"],
  ] as const) {
    const line = step(builtInScreenToolName("type_text"), input, success, text(reply));
    expect(line, reply).toMatch(new RegExp(` outcome=${outcome}( |$)`));
    expect(line).not.toContain("hunter2");
  }
  for (const [tool, success, reply] of [
    ["type_text", false, userSaidNoReason("screen")],
    ["get_window_state", true, "tree"],
  ] as const) {
    expect(step(builtInScreenToolName(tool), input, success, text(reply))).not.toContain(
      "outcome=",
    );
  }
});

test("a permission question and its answer are written without the command it quotes", () => {
  const { activity, lines } = setUp();
  const ask = (requestId: string, title: string) =>
    activity.sessionEvent({
      type: "hostUiRequest",
      sessionRef,
      timestamp: "2026-12-26T00:00:00.000Z",
      request: {
        kind: "confirm",
        requestId,
        title,
        message: "“rm plan.txt” needs the write level",
        step: "rm plan.txt",
      },
    });
  ask("q1", "Allow this shell step?");
  activity.questionAnswered(sessionRef, { requestId: "q1", confirmed: true });
  ask("q2", "Allow a change to Pi's own settings?");
  activity.questionAnswered(sessionRef, { requestId: "q2", cancelled: true });
  ask("q3", "Send plan.txt to Ann?");
  expect(lines).toEqual([
    "permission.asked thread=s-1 question=Allow this shell step?",
    "permission.answered thread=s-1 question=Allow this shell step? answer=yes",
    "permission.asked thread=s-1 question=Allow a change to Pi's own settings?",
    "permission.answered thread=s-1 question=Allow a change to Pi's own settings? answer=no",
  ]);
});

test("a provider's refusal is kept word for word, and messages are not", () => {
  const { activity, lines } = setUp();
  const base = { sessionRef, timestamp: "2026-12-26T00:00:00.000Z" };
  const events: SessionDriverEvent[] = [
    { ...base, type: "assistantDelta", text: "my private answer" },
    { ...base, type: "runFailed", error: { message: "OpenAI API error (400): model_not_found" } },
  ];
  for (const event of events) activity.sessionEvent(event);
  expect(lines).toEqual(["run.failed thread=s-1 error=OpenAI API error (400): model_not_found"]);
});

test("a finished run says how often the model was asked and how long it took", () => {
  const { activity, lines } = setUp();
  const at = (second: number) => ({
    sessionRef,
    timestamp: `2026-12-26T00:00:0${second}.000Z`,
  });
  const run = (status: "running" | "idle") => ({ status }) as SessionSnapshot;
  const events: SessionDriverEvent[] = [
    { ...at(0), type: "sessionUpdated", snapshot: run("running") },
    { ...at(1), type: "assistantMessageEnded" },
    { ...at(3), type: "assistantMessageEnded" },
    { ...at(4), type: "runCompleted", snapshot: run("idle") },
    { ...at(5), type: "sessionUpdated", snapshot: run("running") },
    { ...at(6), type: "assistantMessageEnded" },
    { ...at(7), type: "runFailed", error: { message: "no" } },
  ];
  for (const event of events) activity.sessionEvent(event);
  expect(lines).toEqual([
    "run.started thread=s-1",
    "run.finished thread=s-1 roundTrips=2 ms=4000",
    "run.started thread=s-1",
    "run.failed thread=s-1 error=no roundTrips=1 ms=2000",
  ]);
});

test("a fast screen step says what became of it, without its text", () => {
  const { step } = setUp();
  const line = step("screen_do", { lines: ['type "hunter2"'] }, true, {
    content: [{ type: "text", text: 'type "hunter2" (denied: risk 1.00)' }],
    details: { step: { status: "success", replies: 1 }, screenMode: "drive" },
  });
  expect(line).toMatch(/tool=screen_do surface=screen kind=observe .*mode=drive outcome=stopped/);
  expect(line).not.toContain("hunter2");
});

/** One run in one thread, fed second by second, and the line it ends with. */
type Used = Readonly<Record<"input" | "cacheRead" | "cacheWrite", number>>;

function screenRuns() {
  const { activity, lines } = setUp();
  const at = (second: number, sessionId = "s-1") => ({
    sessionRef: { workspaceId: "w", sessionId },
    timestamp: new Date(Date.UTC(2026, 11, 26, 0, 0, 0, second * 1000)).toISOString(),
  });
  const snapshot = (status: "running" | "idle", used?: Used) =>
    ({ status, ...(used ? { usage: { totals: used } } : {}) }) as SessionSnapshot;
  return {
    start: (second: number, sessionId?: string, used?: Used) =>
      activity.sessionEvent({
        ...at(second, sessionId),
        type: "sessionUpdated",
        snapshot: snapshot("running", used),
      }),
    stop: (second: number) =>
      activity.sessionEvent({
        ...at(second),
        type: "sessionUpdated",
        snapshot: snapshot("idle"),
      }),
    begin: (second: number, callId: string, toolName: string, sessionId?: string) =>
      activity.sessionEvent({
        ...at(second, sessionId),
        type: "toolStarted",
        callId,
        toolName,
        input: {},
        // Pi names a call another tool made `<parent id>/<n>`.
        ...(callId.includes("/") ? { parentCallId: callId.slice(0, callId.lastIndexOf("/")) } : {}),
      }),
    end: (second: number, callId: string, output: unknown, sessionId?: string, success = true) =>
      activity.sessionEvent({
        ...at(second, sessionId),
        type: "toolFinished",
        callId,
        success,
        output,
      }),
    finish: (second: number, sessionId?: string, used?: Used): string | undefined => {
      activity.sessionEvent({
        ...at(second, sessionId),
        type: "runCompleted",
        snapshot: snapshot("idle", used),
      });
      return lines.at(-1);
    },
    fail: (second: number): string | undefined => {
      activity.sessionEvent({ ...at(second), type: "runFailed", error: { message: "no" } });
      return lines.at(-1);
    },
  };
}

const seen = (seq: number) => JSON.stringify({ seq, label: "Listening", mode: "drive", tasks: [] });
const look = (seq: number) => ({
  content: [
    { type: "text", text: seen(seq) },
    { type: "image", data: "", mimeType: "image/jpeg" },
  ],
});
const did = (line: string, seq?: number) => ({
  content: [{ type: "text", text: line }, ...(seq === undefined ? [] : look(seq).content)],
  details: { step: { status: "success", replies: 1 } },
});

test("a run with screen steps says how many, how long and how often a look was old", () => {
  const run = screenRuns();
  run.start(0);
  for (const [index, seq] of [7, 7, 8, 7].entries()) {
    run.begin(index * 2, `c${index}`, screen("observe"));
    run.end(index * 2 + 1, `c${index}`, look(seq));
  }
  run.begin(8, "b", "bash");
  run.end(9, "b", text(seen(7)));
  expect(run.finish(10)).toBe(
    "run.finished thread=s-1 roundTrips=0 ms=10000 screenSteps=4 screenMs=4000 staleFrames=1",
  );
});

test("a look inside screen_do is found after the replies and compared with the one before", () => {
  const run = screenRuns();
  run.start(0);
  run.begin(0, "c0", screen("observe"));
  run.end(1, "c0", look(7));
  run.begin(1, "c1", "screen_do");
  run.end(2, "c1", did('type "{\\"seq\\":9}" (ok)', 7));
  run.begin(2, "c2", "screen_do");
  run.end(3, "c2", did("click 1 2 (ok)", 8));
  // No look followed this one, so the next is compared with the look before it.
  run.begin(3, "c3", "screen_do");
  run.end(4, "c3", did("click 1 2 (error: mode_unavailable)"));
  run.begin(4, "c4", "screen_do");
  run.end(5, "c4", did("click 1 2 (ok)", 8));
  expect(run.finish(6)).toMatch(/ screenSteps=5 screenMs=5000 staleFrames=2$/);
});

test("steps of the built-in driver count, alone or handed over, and one held back does not", () => {
  const run = screenRuns();
  const click = builtInScreenToolName("click");
  run.start(0);
  run.begin(0, "c0", builtInScreenToolName("get_window_state"));
  run.end(1, "c0", text("tree"));
  run.begin(1, "c1", click);
  run.end(3, "c1", text("✅ Clicked."));
  run.begin(3, "c2", click);
  run.end(9, "c2", text(userSaidNoReason("screen")), "s-1", false);
  run.begin(9, "w", "screen_work");
  run.begin(10, "w/1", click);
  run.end(11, "w/1", text("✅ Clicked."));
  run.end(15, "w", text("Done."));
  expect(run.finish(15)).toMatch(/ screenSteps=3 screenMs=4000 staleFrames=0$/);
});

test("the steps screen_do makes are part of it: one step, one look, one stretch of time", () => {
  const run = screenRuns();
  run.start(0);
  for (const [index, seq] of [4, 5].entries()) {
    const second = index * 4;
    run.begin(second, `d${index}`, "screen_do");
    run.begin(second, `d${index}/1`, screen("act"));
    run.end(second + 1, `d${index}/1`, text("click 1 2 (ok)"));
    run.begin(second + 2, `d${index}/2`, screen("observe"));
    run.end(second + 3, `d${index}/2`, look(seq));
    run.end(second + 3, `d${index}`, did("click 1 2 (ok)", seq));
  }
  expect(run.finish(8)).toMatch(/ screenSteps=2 screenMs=6000 staleFrames=0$/);
});

test("a script and screen_work are no screen steps themselves, but what they do on the screen is", () => {
  const run = screenRuns();
  run.start(0);
  run.begin(0, "s", "codemode");
  run.begin(1, "s/1", "screen_do");
  run.begin(1, "s/1/1", screen("observe"));
  run.end(2, "s/1/1", look(4));
  run.end(2, "s/1", {
    content: look(4).content,
    details: { step: { status: "success", replies: 2 } },
  });
  run.end(5, "s", text("done"));
  run.begin(5, "w", "screen_work");
  run.begin(6, "w/1", screen("act"));
  run.end(7, "w/1", text("click 1 2 (ok)"));
  run.begin(7, "w/2", screen("observe"));
  run.end(8, "w/2", look(4));
  run.end(20, "w", text("Done."));
  expect(run.finish(20)).toMatch(/ screenSteps=3 screenMs=3000 staleFrames=1$/);
});

test("two delegated actions time their own checks including a failed second look, not model or refusal time", () => {
  const run = screenRuns();
  run.start(0);
  run.begin(0, "w", "screen_work");
  run.begin(1, "w/1", screen("act"));
  run.end(2, "w/1", text("click 1 2 (ok)"));
  run.begin(3, "w/2", screen("observe"));
  run.end(4, "w/2", look(7));
  run.begin(8, "w/3", screen("act"));
  run.end(9, "w/3", text("press cmd+n (ok)"));
  run.begin(10, "w/4", screen("observe"));
  run.end(11, "w/4", look(7));
  run.begin(12, "w/5", screen("observe"));
  run.end(13, "w/5", text("no frame"), "s-1", false);
  run.begin(15, "w/6", screen("act"));
  run.end(17, "w/6", text(userSaidNoReason("screen")), "s-1", false);
  run.end(20, "w", {
    details: { screenWorkCalls: [["w/1", "w/2"], ["w/3", "w/4", "w/5"], ["w/6"]] },
  });
  expect(run.finish(21)).toMatch(/ screenSteps=2 screenMs=8000 staleFrames=1$/);
});

test("screen steps side by side do not count the same time twice", () => {
  const run = screenRuns();
  run.start(0);
  run.begin(0, "a", screen("tasks"));
  run.begin(1, "b", screen("observe"));
  run.end(3, "b", look(1));
  run.end(2, "a", text("[]"));
  expect(run.finish(4)).toMatch(/ screenSteps=2 screenMs=3000 staleFrames=0$/);
});

test("a failed screen step counts, and one that was held back does not", () => {
  const held = text(userSaidNoReason("screen"));
  const run = screenRuns();
  run.start(0);
  run.begin(0, "c0", screen("act"));
  run.end(5, "c0", held, "s-1", false);
  run.begin(5, "c1", "screen_do");
  run.begin(5, "c1/1", screen("act"));
  run.end(7, "c1/1", held, "s-1", false);
  run.end(7, "c1", {
    content: [...held.content, { type: "text", text: "There is no fresh picture" }],
    details: { step: { status: "error", replies: 1 } },
  });
  expect(run.finish(8)).toBe("run.finished thread=s-1 roundTrips=0 ms=8000");
  run.start(10);
  run.begin(10, "c2", screen("observe"));
  run.end(12, "c2", text("no screen frame"), "s-1", false);
  expect(run.fail(13)).toBe(
    "run.failed thread=s-1 error=no roundTrips=0 ms=3000 screenSteps=1 screenMs=2000 staleFrames=0",
  );
});

test("a run without screen steps has no screen numbers", () => {
  const run = screenRuns();
  run.start(0, "s-1", { input: 0, cacheRead: 0 });
  run.begin(0, "c0", "bash");
  run.end(1, "c0", text("ok"));
  expect(run.finish(2, "s-1", { input: 10, cacheRead: 30 })).toBe(
    "run.finished thread=s-1 roundTrips=0 ms=2000",
  );
});

test("a stopped run passes nothing on to the next, and threads do not mix", () => {
  const run = screenRuns();
  run.start(0);
  run.begin(0, "c0", screen("observe"));
  run.end(1, "c0", look(3));
  run.begin(1, "c1", screen("observe"));
  run.stop(2);
  // The stopped run's step ends late, in the next run.
  run.start(3);
  run.start(3, "s-2");
  run.end(4, "c1", look(3));
  run.begin(4, "c2", screen("observe"));
  run.begin(4, "c2", screen("observe"), "s-2");
  run.end(5, "c2", look(3));
  run.end(6, "c2", look(3), "s-2");
  expect(run.finish(7)).toMatch(/ screenSteps=1 screenMs=1000 staleFrames=0$/);
  expect(run.finish(7, "s-2")).toMatch(/^run\.finished thread=s-2 .* screenMs=2000 staleFrames=0$/);
});

test("a run with screen steps says how much of what it sent was cached", () => {
  type Totals = readonly [input: number, cacheRead: number, cacheWrite?: number];
  const cached = (before: Totals | undefined, after: Totals | undefined) => {
    const used = (totals: Totals | undefined) =>
      totals && { input: totals[0], cacheRead: totals[1], cacheWrite: totals[2] ?? 0 };
    const run = screenRuns();
    run.start(0, "s-1", used(before));
    run.begin(0, "c0", screen("observe"));
    run.end(1, "c0", look(3));
    return / cacheHitPct=(\S+)$/.exec(run.finish(2, "s-1", used(after)) ?? "")?.[1];
  };
  // The totals are the whole session's, so only what this run added counts.
  expect(cached([1000, 0], [1100, 200])).toBe("67");
  // Claude counts what it writes to the cache apart from the rest of what it was sent.
  expect(cached([10, 1000, 500], [20, 1600, 890])).toBe("60");
  expect(cached([0, 0, 0], [0, 0, 400])).toBe("0");
  expect(cached([5, 5], [5, 5])).toBeUndefined();
  expect(cached(undefined, [10, 10])).toBeUndefined();
  expect(cached([0, 0], undefined)).toBeUndefined();
});

test("the level, the default model and Freefall's state are written when they change", () => {
  const { activity, lines } = setUp();
  activity.settings({ level: "look", defaultModel: undefined });
  activity.settings({ level: "look", defaultModel: "openai:gpt-5.5" });
  activity.settings({ level: "look", defaultModel: "openai:gpt-5.5" });
  activity.settings({ level: "drive", defaultModel: "openai:gpt-6-astra" });
  activity.settings({ level: "drive", defaultModel: undefined, screenModel: "eyes:eyes-1" });
  activity.settings({ level: "drive", defaultModel: undefined });
  activity.screen({ status: "needs-permission", missing: ["accessibility"] });
  activity.screen({ status: "ready", mcp: { command: "/x", args: [] }, port: 8766 });
  expect(lines).toEqual([
    "level.set level=look",
    "model.default model=openai:gpt-5.5",
    "level.set level=drive",
    "model.default model=openai:gpt-6-astra",
    "screen.model model=eyes:eyes-1",
    "screen.model model=same-as-chat",
    "freefall.state status=needs-permission missing=accessibility",
    "freefall.state status=ready port=8766",
  ]);
});

test("connecting a model says how, how it ended and who picked the default, never the key", async () => {
  const dir = await mkdtemp(join(tmpdir(), "log-"));
  const activity = createActivityLog(openRunLog({ dir }).write);
  const key = "sk-proj-abcdefghijklmnop1234";
  const state = (lastError?: string) =>
    Promise.resolve({ ...createEmptyDesktopAppState(), ...(lastError ? { lastError } : {}) });
  activity.settings({ level: "look", defaultModel: undefined });
  await activity.connecting("key", "openai", () => state(`401 Incorrect API key provided: ${key}`));
  await activity.connecting("key", "openai", () => {
    activity.settings({ level: "look", defaultModel: "openai:gpt-5.5" });
    return state();
  });
  await activity.choosingModel("person", () => {
    activity.settings({ level: "look", defaultModel: "openai:gpt-6-astra" });
    return state();
  });
  await activity.connecting("sign-in", "openai", () => state());
  const [name] = await readdir(dir);
  const log = await readFile(join(dir, name!), "utf8");
  expect(log).not.toContain(key);
  expect(
    log
      .trim()
      .split("\n")
      .map((line) => line.replace(/^\S+ /, "")),
  ).toEqual([
    "level.set level=look",
    "provider.connecting provider=openai how=key",
    'provider.failed provider=openai how=key error="401 Incorrect API key provided: [removed]"',
    "provider.connecting provider=openai how=key",
    "model.default model=openai:gpt-5.5 by=recommended",
    "provider.connected provider=openai how=key",
    "model.default model=openai:gpt-6-astra by=person",
    "provider.connecting provider=openai how=sign-in",
    "provider.connected provider=openai how=sign-in",
  ]);
});

test("a run that ended leaves no step or question behind, however it ended", () => {
  const timestamp = "2026-12-26T00:00:00.000Z";
  const other = { workspaceId: "w", sessionId: "s-10" };
  const snapshot = { ref: sessionRef, status: "idle" } as unknown as SessionSnapshot;
  const endings: readonly SessionDriverEvent[] = [
    // Stop: the run only becomes idle.
    { type: "sessionUpdated", sessionRef, timestamp, snapshot },
    { type: "runCompleted", sessionRef, timestamp, snapshot },
    { type: "runFailed", sessionRef, timestamp, error: { message: "lost" } },
    { type: "sessionClosed", sessionRef, timestamp, reason: "manual" },
  ];
  for (const ending of endings) {
    const { activity, lines } = setUp();
    for (const [index, ref] of [sessionRef, other].entries()) {
      activity.sessionEvent({
        type: "toolStarted",
        sessionRef: ref,
        timestamp,
        callId: "c1",
        toolName: "bash",
        input: { command: "ls" },
      });
      activity.sessionEvent({
        type: "hostUiRequest",
        sessionRef: ref,
        timestamp,
        request: {
          kind: "confirm",
          requestId: `q${index}`,
          title: "Allow this shell step?",
          message: "",
        },
      });
    }
    activity.sessionEvent(ending);
    lines.length = 0;
    for (const [index, ref] of [sessionRef, other].entries()) {
      activity.questionAnswered(ref, { requestId: `q${index}`, confirmed: true });
      activity.sessionEvent({
        type: "toolFinished",
        sessionRef: ref,
        timestamp,
        callId: "c1",
        success: true,
        output: text("late"),
      });
    }
    // Only the other thread, which still runs, has something to tell.
    expect(lines, ending.type).toEqual([
      expect.stringMatching(/^permission\.answered thread=s-10 /),
      expect.stringMatching(/^step\.finished thread=s-10 /),
    ]);
  }
});

test("a question Pi closed itself is forgotten", () => {
  const { activity, lines } = setUp();
  const request = (request: Extract<SessionDriverEvent, { type: "hostUiRequest" }>["request"]) =>
    activity.sessionEvent({
      type: "hostUiRequest",
      sessionRef,
      timestamp: "2026-12-26T00:00:00.000Z",
      request,
    });
  request({ kind: "confirm", requestId: "q1", title: "Allow this shell step?", message: "" });
  request({ kind: "dismiss", requestId: "q1" });
  activity.questionAnswered(sessionRef, { requestId: "q1", confirmed: true });
  expect(lines).toEqual(["permission.asked thread=s-1 question=Allow this shell step?"]);
});

test("direct Freefall replies give the log and thread one outcome and never log app text", () => {
  const { step } = setUp();
  for (const [ending, outcome, diagnostic, words, warning] of [
    [
      'denied: risky element button "secret (ok)" (not confirmed)',
      "stopped",
      "denied",
      "Not done",
      false,
    ],
    ['not run: button "secret" not found', "stopped", "not-run", "Not done", false],
    [
      "not pressed: Start is already open, and the key would close it",
      "stopped",
      "not-pressed",
      "Not done",
      false,
    ],
    ["ok, simulated, would ask user", "practised", "simulated", "Only practised", false],
    ["ok, would ask user", "practised", "simulated", "Only practised", false],
    ["ok, its menu is open now: press an item of it", "ran", "ok", "Acted", true],
    ['ok, into textfield "secret (work)"', "ran", "ok", "Acted", true],
    ["ok, did nothing", "unclear", "unconfirmed", "Screen step", true],
    ["ok, text not in the field", "unclear", "unconfirmed", "Screen step", true],
    ["sent, not verified (secret)", "unclear", "unconfirmed", "Screen step", true],
    ["sent, no acknowledgement: it may have run", "unclear", "unconfirmed", "Screen step", true],
    [
      "error: off_target_window: secret (work)",
      "stopped",
      "error:off_target_window",
      "Not done",
      false,
    ],
    ["error: secret_value", "unclear", "error", "Screen step", true],
    ["strange (secret)", "unclear", "unknown", "Screen step", true],
  ] as const) {
    const line = 'type "secret (ok)"';
    const output = { ...text(line + " (" + ending + ")"), details: { screenMode: "drive" } };
    const row = {
      toolName: screen("act"),
      input: { lines: [line] },
      status: "success" as const,
      output,
    };
    const logged = step(row.toolName, row.input, true, output);
    expect(logged, ending).toContain("outcome=" + outcome + " replies=" + diagnostic);
    expect(logged).not.toContain("secret");
    expect(screenRowWords(row), ending).toBe(words + ": " + line);
    expect(Boolean(undoMarkOf(row)), ending).toBe(warning);
  }
});

test("a nested pointer summary cannot erase a refusal or disclose an element name", () => {
  const { step } = setUp();
  const input = { instruction: "Click secret" };
  const output = {
    content: [
      "click 1 2 (denied: risk 1.00 (not confirmed))",
      'point "secret" (pointer stopped (command not run: click 1 2), setup 9 ms)',
    ].map((text) => ({ type: "text", text })),
    details: { screenMode: "drive" },
  };
  const logged = step(screen("point"), input, true, output);
  expect(logged).toContain("outcome=stopped replies=denied,pointer");
  expect(logged).not.toContain("secret");
  expect(screenRowWords({ toolName: screen("point"), input, output, status: "success" })).toBe(
    "Not done: Click secret",
  );
});
