import { expect, test } from "@playwright/test";
import { sessionKey, type SessionDriverEvent } from "@pi-gui/session-driver";
import { userSaidNoReason } from "../../contracts/held-step";
import { SCREEN_DO, SCREEN_TASK, SCREEN_WORK } from "../../contracts/screen-tools";
import { screenRowWords } from "../../contracts/screen-words";
import type { TranscriptMessage } from "../../contracts/timeline-types";
import {
  applyTimelineEvent,
  timelineFromDriverTranscript,
} from "../../electron/conversation/app-store-timeline";
import { editRowLabel } from "../../src/features/conversation/write-tool";

const sessionRef = { workspaceId: "workspace", sessionId: "session" };
const timestamp = "2026-10-13T12:00:00.000Z";

function fixture() {
  const cache = new Map<string, readonly TranscriptMessage[]>();
  const state: Parameters<typeof applyTimelineEvent>[2] = {
    activeAssistantMessageBySession: new Map(),
    pendingAssistantMessageBySession: new Map(),
    extensionToolLabels: () => new Map(),
    runningSinceBySession: new Map(),
    runMetricsBySession: new Map(),
  };
  const send = (event: SessionDriverEvent) => applyTimelineEvent(cache, event, state);
  return {
    start: (callId: string, toolName: string, parentCallId?: string, input?: unknown) =>
      send({
        type: "toolStarted",
        sessionRef,
        timestamp,
        callId,
        toolName,
        ...(input === undefined ? {} : { input }),
        ...(parentCallId ? { parentCallId } : {}),
      }),
    finish: (callId: string, success = true, output: unknown = {}) =>
      send({ type: "toolFinished", sessionRef, timestamp, callId, success, output }),
    items: () => cache.get(sessionKey(sessionRef)) ?? [],
    rows: () =>
      (cache.get(sessionKey(sessionRef)) ?? []).map((item) =>
        item.kind === "tool" ? `${item.callId} ${item.toolName} ${item.status}` : item.kind,
      ),
  };
}

test("a script's steps sit under the script in start order, even beside another call", () => {
  const h = fixture();
  h.start("a", "codemode");
  h.start("b", "bash");
  h.start("a/1", "bash", "a");
  h.start("a/2", "read", "a");
  h.start("a/1/1", "grep", "a/1");
  h.finish("a/1");
  h.finish("a/2", false);
  h.start("a/3", "bash", "a");
  expect(h.rows()).toEqual([
    "a codemode running",
    "a/1 bash success",
    "a/2 read error",
    "a/1/1 grep running",
    "a/3 bash running",
    "b bash running",
  ]);
});

test("a step whose script has no row yet is still shown", () => {
  const h = fixture();
  h.start("other", "bash");
  h.start("a/1", "bash", "a");
  expect(h.rows()).toEqual(["other bash running", "a/1 bash running"]);
});

const screen = (tool: string) => `mcp__freefall__freefall_${tool}`;

test("a waiting screen task shows its start and its look, not every check in between", () => {
  const h = fixture();
  const inner = ["run_task", "task_status", "task_status", "observe"];
  h.start("a", "screen_task");
  for (const [index, tool] of inner.entries()) {
    h.start(`a/${index + 1}`, screen(tool), "a");
    h.finish(`a/${index + 1}`);
  }
  h.finish("a");
  h.start("b", screen("task_status"));
  const rows = [
    "a screen_task success",
    `a/1 ${screen("run_task")} success`,
    `a/4 ${screen("observe")} success`,
  ];
  expect(h.rows()).toEqual([...rows, `b ${screen("task_status")} running`]);

  const saved = timelineFromDriverTranscript(
    [["a", "screen_task"], ...inner.map((tool, index) => [`a/${index + 1}`, screen(tool)])].map(
      ([callId = "", toolName = ""]) => ({
        kind: "tool" as const,
        id: callId,
        callId,
        ...(callId === "a" ? {} : { parentCallId: "a" }),
        toolName,
        status: "success" as const,
        createdAt: timestamp,
      }),
    ),
    new Map(),
  );
  expect(
    saved.map((item) =>
      item.kind === "tool" ? `${item.callId} ${item.toolName} ${item.status}` : item.kind,
    ),
  ).toEqual(rows);
});

test("the picture of a fast screen step shows once, on the step itself", () => {
  const h = fixture();
  const output = { content: [{ type: "image", data: "x", mimeType: "image/jpeg" }] };
  h.start("a", "screen_do");
  h.start("a/1", screen("observe"), "a");
  h.finish("a/1", true, output);
  h.finish("a", true, output);
  expect(h.items().map((item) => (item.kind === "tool" ? item.output : item.kind))).toEqual([
    output,
    undefined,
  ]);
});

test("a saved script step is labelled like any other step", () => {
  const [row] = timelineFromDriverTranscript(
    [
      {
        kind: "tool",
        id: "a/1",
        callId: "a/1",
        parentCallId: "a",
        toolName: "bash",
        status: "success",
        input: { command: "ls" },
        createdAt: timestamp,
      },
    ],
    new Map(),
  );
  expect(row).toMatchObject({ kind: "tool", parentCallId: "a", label: "Ran bash: ls" });
});

test("a row uses the past tense only for a step that ran", () => {
  const held = { content: [{ type: "text", text: userSaidNoReason("shell") }] };
  const failed = { content: [{ type: "text", text: "exit code 1" }] };
  const command = { command: "make" };
  const h = fixture();
  const label = () => h.items().find((item) => item.kind === "tool")?.label;

  h.start("a", "bash", undefined, command);
  expect(label()).toBe("Run bash: make");
  h.finish("a");
  expect(label()).toBe("Ran bash: make");
  h.finish("a", false, failed);
  expect(label()).toBe("Ran bash: make");
  h.finish("a", false, held);
  expect(label()).toBe("Run bash: make");

  const reopened = (status: "running" | "success" | "error", output: unknown, toolName = "bash") =>
    timelineFromDriverTranscript(
      [
        {
          kind: "tool",
          id: "a",
          callId: "a",
          toolName,
          status,
          input: command,
          output,
          createdAt: timestamp,
        },
      ],
      new Map(),
    )[0];
  expect(reopened("error", held)).toMatchObject({ label: "Run bash: make" });
  expect(reopened("error", failed)).toMatchObject({ label: "Ran bash: make" });
  // A thread can be opened for the first time while its step runs.
  expect(reopened("running", undefined)).toMatchObject({
    label: "Run bash: make",
    status: "running",
  });
  expect(reopened("error", held, "send_message_to_thread")).toMatchObject({
    label: "Send message to thread: make",
  });
});

test("a step whose end nobody knows claims nothing, whatever it is", () => {
  const output = { content: [{ type: "text", text: "Lost" }], details: { unreported: true } };
  const words = (toolName: string, input: unknown) => {
    const [row] = timelineFromDriverTranscript(
      [
        {
          kind: "tool",
          id: "a",
          callId: "a",
          toolName,
          status: "error",
          input,
          output,
          createdAt: timestamp,
        },
      ],
      new Map(),
    );
    if (row?.kind !== "tool") throw new Error("Expected a step");
    return screenRowWords(row) ?? editRowLabel(row) ?? row.label;
  };
  const freefall = (tool: string) => `mcp__freefall__freefall_${tool}`;
  expect(words("bash", { command: "make" })).toBe("Run bash: make");
  expect(words("codemode", { code: "return 1" })).toBe("Run codemode");
  expect(words("edit", { path: "a.ts" })).toBe("Edit a.ts");
  expect(words("write", { path: "a.ts" })).toBe("Edit a.ts");
  expect(words("send_message_to_thread", { text: "Hi" })).toBe("Send message to thread: Hi");
  expect(words(freefall("observe"), {})).toBe("Look at the screen");
  expect(words(freefall("act"), { lines: ["click 1 1"] })).toBe("Screen step: click 1 1");
  expect(words(freefall("act"), { lines: ["point 1 1"] })).toBe("Screen step: point 1 1");
  expect(words(freefall("set_mode"), { mode: "drive" })).toBe("Switch the screen to drive mode");
  expect(words(freefall("run_task"), { text: "Pay" })).toBe("Start a screen task: Pay");
  expect(words(SCREEN_DO, { lines: ["click 1 1"] })).toBe("Do on screen: click 1 1");
  expect(words(SCREEN_TASK, { text: "Pay" })).toBe("Run a screen task: Pay");
  expect(words(SCREEN_WORK, { task: "Pay" })).toBe("Work on the screen: Pay");

  const h = fixture();
  h.start("a", "bash", undefined, { command: "make" });
  h.finish("a", false, output);
  expect(h.items()).toMatchObject([{ label: "Run bash: make" }]);
});
