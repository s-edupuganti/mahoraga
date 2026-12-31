import { expect, test } from "@playwright/test";
import type { SessionDriverEvent, SessionTranscriptItem } from "@pi-gui/session-driver";
import {
  levelTooLowReason,
  nobodyAnsweredReason,
  notRunReason,
  stoppedStep,
  userSaidNoReason,
  wasHeldBack,
} from "../../contracts/held-step";
import type { TranscriptMessage } from "../../contracts/desktop-state";
import type { TimelineToolCall } from "../../contracts/timeline-types";
import { undoMarkOf } from "../../contracts/undo-mark";
import { createActivityLog } from "../../electron/application/activity-log";
import {
  applyTimelineEvent,
  timelineFromDriverTranscript,
} from "../../electron/conversation/app-store-timeline";
import { countSurfaces } from "../../src/features/threads/count-surfaces";

const STOPPED = "Operation aborted";
const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;
/** A failed step's result as the driver passes it on: Pi's words, and whether Pi started the tool. */
const failed = (text: string, started?: boolean) => ({
  content: [{ type: "text", text }],
  details: {},
  ...(started === undefined ? {} : { started }),
});
const STEPS = [
  ["a push", "bash", { command: "git push" }, "Publishes commits"],
  ["a delete", "bash", { command: "rm -rf build" }, "Deletes files"],
  ["a new file", "write", { path: "a.txt", content: "a" }, undefined],
  ["a click", screen("act"), { lines: ["click 1 2"] }, "May have acted in a live app"],
  ["a whole task", screen("run_task"), { text: "Pay" }, "May have acted in a live app"],
  ["a combined step", "screen_do", { lines: ["click 1 2"] }, "May have acted in a live app"],
] as const;

for (const [what, toolName, input, mark] of STEPS) {
  test(`${what} keeps its mark unless Pi certainly did not start it`, () => {
    const markOf = (output: unknown, more: Partial<TimelineToolCall> = {}) =>
      undoMarkOf({ toolName, input, status: "error", output, ...more });
    expect(markOf(failed(STOPPED, false))).toBeUndefined();
    // The same words from a step that was stopped while it ran.
    expect(markOf(failed(STOPPED, true))).toBe(mark);
    expect(markOf(failed("Command aborted", true))).toBe(mark);
    expect(markOf(failed("exit code 1", true))).toBe(mark);
    // Threads from before Pi recorded it, inner steps read back from a thread, and lost steps.
    expect(markOf(failed(STOPPED))).toBe(mark);
    expect(markOf(failed(STOPPED), { callId: "a/1", parentCallId: "a" })).toBe(mark);
    expect(markOf({ ...failed("It may have run in full."), details: { unreported: true } })).toBe(
      mark,
    );
    expect(markOf(undefined)).toBe(mark);
    // Another extension kept Pi from doing it, and can have done it itself.
    expect(markOf(failed("Done elsewhere", false))).toBe(mark);
    expect(markOf({ ...failed(STOPPED, false), started: "false" })).toBe(mark);
  });
}

test("only a stopped step says whether it had begun, and an inner one only if that is known", () => {
  expect(stoppedStep({ output: failed(STOPPED, false) })).toBe("not-run");
  expect(stoppedStep({ output: failed(STOPPED, true) })).toBeUndefined();
  expect(stoppedStep({ output: failed(STOPPED) })).toBe("unknown");
  expect(stoppedStep({ output: failed(STOPPED, false), parentCallId: "a" })).toBe("not-run");
  expect(stoppedStep({ output: failed(STOPPED), parentCallId: "a" })).toBeUndefined();
  for (const text of ["Command aborted", `${STOPPED}.`, `${STOPPED}\n${STOPPED}`, "Not allowed"])
    expect(stoppedStep({ output: failed(text, false) }), text).toBeUndefined();
  expect(stoppedStep({ output: undefined })).toBeUndefined();
});

test("a step held back for a reason stays held back, whatever is known of its start", () => {
  for (const reason of [
    userSaidNoReason("shell"),
    levelTooLowReason("shell", "write", "talk"),
    nobodyAnsweredReason("screen"),
    notRunReason("screen", "a correction replaced it."),
  ]) {
    for (const started of [false, true, undefined])
      expect(wasHeldBack(failed(reason, started))).toBe(true);
    expect(stoppedStep({ output: failed(reason, false) })).toBeUndefined();
  }
});

test("a saved thread uses the past tense only for a step that is not in doubt", () => {
  const label = (output: unknown, more: Partial<SessionTranscriptItem> = {}) => {
    const [row] = timelineFromDriverTranscript(
      [
        {
          kind: "tool",
          id: "a",
          callId: "a",
          toolName: "bash",
          status: "error",
          input: { command: "git push" },
          output,
          createdAt: "2026-12-30T12:00:00.000Z",
          ...more,
        } as SessionTranscriptItem,
      ],
      new Map(),
    );
    return row?.kind === "tool" ? row.label : undefined;
  };
  expect(label(failed(STOPPED, false))).toBe("Run bash: git push");
  expect(label(failed(STOPPED))).toBe("Run bash: git push");
  expect(label(failed(STOPPED, true))).toBe("Ran bash: git push");
  expect(label(failed(STOPPED), { parentCallId: "s" })).toBe("Ran bash: git push");
});

test("a row says the same of a step live and reopened, and one that worked counts as run", () => {
  const sessionRef = { workspaceId: "w", sessionId: "s" };
  const at = "2026-12-30T12:00:00.000Z";
  const input = { command: "git push" };
  const live = (success: boolean, output: unknown, parent: object) => {
    const transcript = new Map<string, TranscriptMessage[]>();
    const state: Parameters<typeof applyTimelineEvent>[2] = {
      activeAssistantMessageBySession: new Map(),
      pendingAssistantMessageBySession: new Map(),
      extensionToolLabels: () => new Map(),
      runningSinceBySession: new Map(),
      runMetricsBySession: new Map(),
    };
    const step = { sessionRef, timestamp: at, runId: "r", callId: "a", ...parent };
    applyTimelineEvent(
      transcript,
      { ...step, type: "toolStarted", toolName: "bash", input },
      state,
    );
    applyTimelineEvent(transcript, { ...step, type: "toolFinished", success, output }, state);
    return [...transcript.values()][0]!;
  };
  const saved = (success: boolean, output: unknown, parent: object) =>
    timelineFromDriverTranscript(
      [
        {
          ...{ kind: "tool", id: "a", callId: "a", toolName: "bash", input, output, createdAt: at },
          status: success ? "success" : "error",
          ...parent,
        } as SessionTranscriptItem,
      ],
      new Map(),
    );
  const REASONS = [userSaidNoReason("shell"), nobodyAnsweredReason("shell")];
  for (const rowsOf of [live, saved]) {
    for (const parent of [{}, { parentCallId: "s" }]) {
      const verb = (success: boolean, output: unknown) => {
        const row = rowsOf(success, output, parent).find(({ kind }) => kind === "tool");
        return row?.kind === "tool" ? row.label?.replace(" bash: git push", "") : undefined;
      };
      for (const words of [STOPPED, ...REASONS]) {
        expect(verb(true, failed(words)), words).toBe("Ran");
        expect(verb(false, failed(words, false)), words).toBe("Run");
      }
      expect(verb(false, failed(STOPPED, true))).toBe("Ran");
      expect(verb(false, failed("exit code 1"))).toBe("Ran");
      // Not known: only an inner step is given the past tense then, as too little is saved of it.
      expect(verb(false, failed(STOPPED))).toBe("parentCallId" in parent ? "Ran" : "Run");
    }
  }
});

test("the run log does not say allowed of a step that was stopped before it began", () => {
  const lines: string[] = [];
  const log = createActivityLog((event, fields = {}) =>
    lines.push(`${event} decision=${String(fields.decision)}`),
  );
  const decision = (toolName: string, input: unknown, output: unknown) => {
    const base = {
      sessionRef: { workspaceId: "w", sessionId: "s" },
      callId: "c",
      timestamp: "2026-12-30T12:00:00.000Z",
    };
    log.sessionEvent({ ...base, type: "toolStarted", toolName, input });
    log.sessionEvent({ ...base, type: "toolFinished", success: false, output });
    return lines.splice(0).at(-1);
  };
  for (const [what, toolName, input] of STEPS) {
    const of = (output: unknown) => decision(toolName, input, output);
    expect(of(failed(STOPPED, false)), what).toBe("step.finished decision=not-started");
    expect(of(failed(STOPPED, true)), what).toBe("step.finished decision=allowed");
    expect(of(failed("Done elsewhere", false)), what).toBe("step.finished decision=allowed");
    expect(of(failed(userSaidNoReason("shell"), false)), what).toBe(
      "step.finished decision=refused",
    );
    expect(of(failed(nobodyAnsweredReason("shell"), false)), what).toBe(
      "step.finished decision=blocked",
    );
  }
});

test("a stopped screen step counts, with its time, only if it had begun", () => {
  const lines: string[] = [];
  const log = createActivityLog((event, fields = {}) =>
    lines.push(`${event} screenSteps=${String(fields.screenSteps)}`),
  );
  const sessionRef = { workspaceId: "w", sessionId: "s" };
  const at = (seconds: number) => new Date(Date.UTC(2026, 11, 30, 12, 0, seconds)).toISOString();
  const run = (started: boolean) => {
    const snapshot = { status: "running" } as never;
    const events: SessionDriverEvent[] = [
      { type: "sessionUpdated", sessionRef, timestamp: at(0), snapshot },
      {
        type: "toolStarted",
        sessionRef,
        timestamp: at(1),
        callId: "c",
        toolName: screen("act"),
        input: { lines: ["click 1 2"] },
      },
      {
        type: "toolFinished",
        sessionRef,
        timestamp: at(9),
        callId: "c",
        success: false,
        output: failed(STOPPED, started),
      },
      { type: "runCompleted", sessionRef, timestamp: at(10), snapshot },
    ];
    for (const event of events) log.sessionEvent(event);
    return lines.splice(0).at(-1);
  };
  expect(run(false)).toBe("run.finished screenSteps=undefined");
  expect(run(true)).toBe("run.finished screenSteps=1");

  const row = (started: boolean): TimelineToolCall => ({
    kind: "tool",
    id: "row",
    callId: "c",
    toolName: screen("act"),
    status: "error",
    label: "act",
    createdAt: at(1),
    output: failed(STOPPED, started),
  });
  expect(countSurfaces([row(false)]).screen).toBe(0);
  expect(countSurfaces([row(true)]).screen).toBe(1);
});
