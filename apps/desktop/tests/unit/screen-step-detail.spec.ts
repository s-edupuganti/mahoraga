import { expect, test } from "@playwright/test";
import { builtInScreenToolName } from "../../contracts/screen-driver-tools";
import { freefallToolName, SCREEN_DO } from "../../contracts/screen-tools";
import { sessionKey } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/timeline-types";
import {
  applyTimelineEvent,
  timelineFromDriverTranscript,
} from "../../electron/conversation/app-store-timeline";
import { INTERRUPTED } from "./screen-driver-results";

const advice = "Read the window again before you repeat it.";

test("a reopened driver row leaves the model advice in the full result", () => {
  const output = {
    content: [
      { type: "image", mimeType: "image/png", data: "" },
      { type: "text", text: INTERRUPTED },
      { type: "text", text: advice },
    ],
  };
  const saved = (toolName: string) =>
    timelineFromDriverTranscript(
      [
        {
          id: "step",
          callId: "step",
          kind: "tool",
          toolName,
          status: "error",
          output,
          createdAt: "2027-01-01T12:00:00Z",
        },
      ],
      new Map(),
    )[0];
  expect(saved(builtInScreenToolName("click"))).toMatchObject({ detail: INTERRUPTED, output });
  for (const name of ["read", freefallToolName("act")]) {
    expect(saved(name)).toMatchObject({ detail: `${INTERRUPTED} ${advice}`, output });
  }
  expect(output.content.at(-1)?.text).toBe(advice);
});

test("only screen tools count as screen steps, even when names and inputs resemble file searches", () => {
  const sessionRef = { workspaceId: "folder", sessionId: "thread" };
  const timestamp = "2027-01-01T12:00:00Z";
  const summary = (...tools: string[]) => {
    const cache = new Map<string, readonly TranscriptMessage[]>();
    const state: Parameters<typeof applyTimelineEvent>[2] = {
      activeAssistantMessageBySession: new Map(),
      pendingAssistantMessageBySession: new Map(),
      extensionToolLabels: () => new Map(),
      runningSinceBySession: new Map(),
      runMetricsBySession: new Map(),
    };
    for (const [index, toolName] of tools.entries()) {
      applyTimelineEvent(
        cache,
        {
          type: "toolStarted",
          sessionRef,
          timestamp,
          toolName,
          callId: String(index),
          input: toolName === freefallToolName("observe") ? "search /notes" : {},
        },
        state,
      );
    }
    applyTimelineEvent(
      cache,
      {
        type: "runCompleted",
        sessionRef,
        timestamp,
        snapshot: {
          ref: sessionRef,
          workspace: { workspaceId: "folder", path: "/folder" },
          status: "idle",
          title: "Thread",
          updatedAt: timestamp,
        },
      },
      state,
    );
    const row = cache.get(sessionKey(sessionRef))?.at(-1);
    return row?.kind === "summary" ? row.label : undefined;
  };
  const list = builtInScreenToolName("list_windows");
  const look = freefallToolName("observe");
  expect(summary(list)).toBe("1 screen step");
  expect(summary(look)).toBe("1 screen step");
  expect(summary(list, look, SCREEN_DO)).toBe("3 screen steps");
  expect(summary(list, "read", look)).toBe("Explored 1 file");
  expect(summary("read", "ls")).toBe("Explored 2 files");
  expect(summary(list, "bash")).toBe("Used 2 tools");
});
