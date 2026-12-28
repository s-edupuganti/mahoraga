import { expect, test } from "@playwright/test";
import type { TimelineTranscriptItem } from "../../contracts/timeline-types";
import { countSurfaces } from "../../src/features/threads/count-surfaces";

function tool(toolName: string, id: string): TimelineTranscriptItem {
  return {
    kind: "tool",
    id,
    callId: id,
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
