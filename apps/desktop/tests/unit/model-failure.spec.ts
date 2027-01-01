import { expect, test } from "@playwright/test";
import {
  MODEL_FAILURE_WORDS,
  modelFailureSentence,
  sessionKey,
  type ModelFailureReason,
  type SessionDriverEvent,
} from "@pi-gui/session-driver";
import type { TimelineTranscriptItem, TranscriptMessage } from "../../contracts/timeline-types";
import {
  appendAssistantDelta,
  applyTimelineEvent,
  timelineFromDriverTranscript,
} from "../../electron/conversation/app-store-timeline";
import { failedTurn, sentenceInBox } from "../../src/features/conversation/model-failure";
import { translatorFor } from "../../src/i18n/translate";
import { en } from "../../src/i18n/messages/en";
import { zhCN } from "../../src/i18n/messages/zh-CN";

const sessionRef = { workspaceId: "workspace", sessionId: "session" };
const key = sessionKey(sessionRef);
const reasons = Object.keys(MODEL_FAILURE_WORDS) as ModelFailureReason[];

test("the notification and the thread have the same words, and Chinese has all of them", () => {
  for (const reason of reasons) {
    expect(en[`modelFailure.${reason}`]).toBe(MODEL_FAILURE_WORDS[reason]);
    expect(zhCN[`modelFailure.${reason}`], reason).toBeTruthy();
  }
  for (const word of ["retrying", "stepsDone", "writeAgain", "openProviders", "details"] as const)
    expect(zhCN[`modelFailure.${word}`], word).toBeTruthy();
});

test("a refused key is not called an expired one", () => {
  for (const words of Object.values(MODEL_FAILURE_WORDS)) expect(words).not.toMatch(/expire/i);
});

test("the sentence about a message in the box is said in the app's language, and others are left", () => {
  const zh = translatorFor("zh-CN");
  expect(sentenceInBox(zh, modelFailureSentence("noKey", "Acme AI"))).toBe(
    "Acme AI 在这里还没有密钥或登录。请在“提供方”中添加。",
  );
  expect(sentenceInBox(zh, "Something else.")).toBe("Something else.");
});

const at = { createdAt: "2026-10-02T10:00:00.000Z" };
const said = (role: "user" | "assistant", id: string): TimelineTranscriptItem => ({
  kind: "message",
  role,
  text: id,
  id,
  ...at,
});
const step: TimelineTranscriptItem = {
  kind: "tool",
  id: "step",
  callId: "step",
  toolName: "bash",
  status: "success",
  label: "Ran",
  ...at,
};
const failure = (id: string): TimelineTranscriptItem => ({
  kind: "activity",
  id,
  label: "401: no",
  tone: "error",
  detail: "keyRefused",
  metadata: "acme",
  ...at,
});
const note: TimelineTranscriptItem = { kind: "activity", id: "note", label: "Model set", ...at };
const unsent: TimelineTranscriptItem = {
  kind: "activity",
  id: "unsent",
  label: "no room",
  tone: "error",
  detail: "SEND_FAILED",
  ...at,
};

test("only the last turn can have a message to send again, and only if nothing was done for it", () => {
  const turn = (rowId: string, stepsDone = false) => ({ rowId, reason: "keyRefused", stepsDone });
  expect(failedTurn([said("user", "one"), failure("a")])).toEqual(turn("a"));
  expect(failedTurn([said("user", "one"), failure("a"), note, unsent])).toEqual(turn("a"));
  // Part of an answer is no step.
  expect(failedTurn([said("user", "one"), said("assistant", "par"), failure("a")])).toEqual(
    turn("a"),
  );
  expect(failedTurn([said("user", "one"), step, failure("a")])).toEqual(turn("a", true));
  expect(failedTurn([failure("a")])).toEqual(turn("a", true));
  expect(failedTurn([said("user", "one"), failure("a"), said("user", "two")])).toBeUndefined();
  expect(
    failedTurn([said("user", "one"), failure("a"), said("user", "two"), said("assistant", "yes")]),
  ).toBeUndefined();
  expect(failedTurn([said("user", "one"), unsent])).toBeUndefined();
  expect(failedTurn([])).toBeUndefined();
});

function thread() {
  const transcript = new Map<string, readonly TranscriptMessage[]>();
  const state: Parameters<typeof applyTimelineEvent>[2] = {
    activeAssistantMessageBySession: new Map(),
    pendingAssistantMessageBySession: new Map(),
    extensionToolLabels: () => new Map(),
    runningSinceBySession: new Map(),
    runMetricsBySession: new Map(),
  };
  const event = { sessionRef, timestamp: at.createdAt };
  const modelFailure = { reason: "notReached", provider: "acme" } as const;
  const error = { message: "Connection error.", code: "ERROR", modelFailure };
  const apply = (next: SessionDriverEvent) => applyTimelineEvent(transcript, next, state);
  return {
    apply,
    event,
    error,
    retry: () => apply({ ...event, type: "runRetrying", error }),
    delta: () =>
      appendAssistantDelta(transcript, state.activeAssistantMessageBySession, sessionRef, "An"),
    rows: () =>
      (transcript.get(key) ?? []).map((item) =>
        item.kind === "activity" ? [item.tone, item.detail, item.metadata, item.label] : item.kind,
      ),
  };
}
const RETRYING = ["neutral", "notReached", "acme", "Connection error."];
const FAILED = ["error", "notReached", "acme", "Connection error."];

test("there is one line while the model is asked again, until something else is to be seen", () => {
  const ends: readonly (readonly [(of: ReturnType<typeof thread>) => void, readonly unknown[]])[] =
    [
      [({ delta }) => delta(), ["message"]],
      [
        ({ apply, event }) =>
          apply({ ...event, type: "toolStarted", toolName: "bash", callId: "step", input: {} }),
        ["tool"],
      ],
      [({ apply, event, error }) => apply({ ...event, type: "runFailed", error }), [FAILED]],
      [
        ({ apply, event }) =>
          apply({
            ...event,
            type: "sessionUpdated",
            snapshot: {
              ref: sessionRef,
              workspace: { workspaceId: "workspace", path: "/tmp/workspace" },
              title: "Thread",
              status: "idle",
              updatedAt: event.timestamp,
            },
          }),
        [],
      ],
    ];
  for (const [end, rows] of ends) {
    const of = thread();
    of.retry();
    of.retry();
    expect(of.rows()).toEqual([RETRYING]);
    end(of);
    expect(of.rows()).toEqual(rows);
  }
});

test("a message that is in the box again has no row, and a refused model keeps what came back", () => {
  const { apply, event, error, rows } = thread();
  apply({ ...event, type: "runFailed", error: { ...error, code: "SEND_FAILED" } });
  expect(rows()).toEqual([]);
  apply({
    ...event,
    type: "runFailed",
    error: {
      message: "Acme says your API key cannot use Nine.",
      details: "404: no such model",
      code: "ERROR",
      refusedModel: { providerId: "acme", modelId: "nine" },
      modelFailure: { reason: "modelMissing", provider: "acme" },
    },
  });
  expect(rows()).toEqual([["error", "modelMissing", "acme", "404: no such model"]]);
});

test("a failure from the thread's file is the same row as a live one", () => {
  const live = thread();
  live.apply({ ...live.event, type: "runFailed", error: live.error });
  const [row] = timelineFromDriverTranscript(
    [
      {
        kind: "failure",
        id: "failure:1",
        message: "Connection error.",
        reason: "notReached",
        provider: "acme",
        ...at,
      },
    ],
    new Map(),
  );
  expect(row).toMatchObject({ kind: "activity", id: "failure:1", ...at });
  expect(row?.kind === "activity" && [row.tone, row.detail, row.metadata, row.label]).toEqual(
    live.rows()[0],
  );
});
