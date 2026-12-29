import { expect, test } from "@playwright/test";
import { userSaidNoReason } from "../../contracts/held-step";
import { freefallToolName } from "../../contracts/screen-tools";
import type { TimelineToolCall, TimelineTranscriptItem } from "../../contracts/timeline-types";
import { countSurfaces } from "../../src/features/threads/count-surfaces";

function tool(toolName: string, id: string, parentCallId?: string): TimelineToolCall {
  return {
    kind: "tool",
    id: "row-" + id,
    callId: id,
    ...(parentCallId === undefined ? {} : { parentCallId }),
    toolName,
    status: "success",
    label: toolName,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

test("counts shell and screen tool rows and leaves chat ones out", () => {
  const timeline: TimelineTranscriptItem[] = [
    tool("bash", "1"),
    tool("read", "2"),
    tool("mcp__freefall__click", "3"),
    tool("web_search", "4"),
    tool("screen_do", "6"),
    {
      kind: "activity",
      id: "5",
      label: "bash",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  expect(countSurfaces(timeline)).toEqual({ shell: 2, screen: 2 });
});

test("an empty thread has no steps", () => {
  expect(countSurfaces([])).toEqual({ shell: 0, screen: 0 });
});

test("a batch and a task each count once, including when the child arrives first", () => {
  const timeline = [
    tool(freefallToolName("act"), "first", "batch"),
    tool("screen_do", "batch"),
    tool(freefallToolName("observe"), "next", "batch"),
    tool("screen_task", "job"),
    tool(freefallToolName("run_task"), "start", "job"),
    tool(freefallToolName("observe"), "look", "job"),
  ];
  expect(countSurfaces(timeline)).toEqual({ shell: 0, screen: 2 });
});

test("standalone calls, orphans and script steps count even with similar call IDs", () => {
  const timeline = [
    tool("screen_do", "batch"),
    tool(freefallToolName("observe"), "batch/1"),
    tool(freefallToolName("act"), "orphan", "absent"),
    tool("codemode", "script"),
    tool(freefallToolName("act"), "script/1", "script"),
    tool("bash", "script/2", "script"),
    tool("screen_do", "script/3", "script"),
    tool(freefallToolName("observe"), "script/3/1", "script/3"),
  ];
  expect(countSurfaces(timeline)).toEqual({ shell: 1, screen: 5 });
});

test("delegated screen work counts its calls and adds nothing when it made none", () => {
  const work = tool("screen_work", "work");
  expect(countSurfaces([work]).screen).toBe(0);
  expect(
    countSurfaces([
      work,
      tool(freefallToolName("act"), "work/1", "work"),
      tool(freefallToolName("observe"), "work/2", "work"),
    ]).screen,
  ).toBe(2);
});

test("a failed attempt counts but a denied direct or wrapped step does not", () => {
  const refusal = { type: "text", text: userSaidNoReason("screen") };
  const held = {
    ...tool(freefallToolName("act"), "direct"),
    status: "error",
    output: { content: [refusal] },
  } as const;
  const wrapper = {
    ...tool("screen_do", "batch"),
    input: { lines: ["click 1 2"] },
    output: {
      content: [refusal, { type: "text", text: "No fresh picture" }],
      details: { step: { status: "error", replies: 1 } },
    },
  };
  expect(countSurfaces([wrapper]).screen).toBe(0);
  expect(
    countSurfaces([held, wrapper, { ...held, callId: "child", parentCallId: "batch" }]).screen,
  ).toBe(0);
  expect(
    countSurfaces([{ ...held, output: { content: [{ type: "text", text: "no screen frame" }] } }])
      .screen,
  ).toBe(1);
});

test("replayed script batches use child evidence when the wrapper lost its output", () => {
  const script = tool("codemode", "script");
  const batch = tool("screen_do", "batch", "script");
  const act = tool(freefallToolName("act"), "act", "batch");
  const look = tool(freefallToolName("observe"), "look", "batch");
  const denied = {
    status: "error",
    output: { content: [{ type: "text", text: userSaidNoReason("screen") }] },
  } as const;
  expect(countSurfaces([script, batch, { ...act, ...denied }]).screen).toBe(0);
  expect(countSurfaces([script, batch, act, { ...look, ...denied }]).screen).toBe(1);
});
