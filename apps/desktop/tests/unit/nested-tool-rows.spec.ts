import { expect, test } from "@playwright/test";
import { sessionKey, type SessionDriverEvent } from "@pi-gui/session-driver";
import type { TranscriptMessage } from "../../contracts/timeline-types";
import {
  applyTimelineEvent,
  timelineFromDriverTranscript,
} from "../../electron/conversation/app-store-timeline";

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
    start: (callId: string, toolName: string, parentCallId?: string) =>
      send({
        type: "toolStarted",
        sessionRef,
        timestamp,
        callId,
        toolName,
        ...(parentCallId ? { parentCallId } : {}),
      }),
    finish: (callId: string, success = true) =>
      send({ type: "toolFinished", sessionRef, timestamp, callId, success, output: {} }),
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
