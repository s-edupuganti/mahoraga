import { expect, test } from "@playwright/test";
import type { TimelineToolStatus, TimelineTranscriptItem } from "../../contracts/timeline-types";
import { buildDisplayTimelineItems } from "../../src/features/conversation/timeline-turns";
import { writtenFiles } from "../../src/features/conversation/written-files";

const FOLDER = { id: "folder", path: "/home/me/plans" };
const createdAt = "2027-01-01T00:00:00Z";

const says = (id: string, role: "user" | "assistant"): TimelineTranscriptItem => ({
  kind: "message",
  id,
  role,
  text: id,
  createdAt,
});
let steps = 0;
const step = (
  toolName: string,
  path?: string,
  status: TimelineToolStatus = "success",
): TimelineTranscriptItem => {
  const id = `step-${++steps}`;
  return { kind: "tool", id, callId: id, toolName, status, label: id, createdAt, input: { path } };
};
const filesOf = (...items: TimelineTranscriptItem[]) =>
  writtenFiles([says("ask", "user"), ...items], FOLDER, false).map(({ files, mayBeMore }) => ({
    files: files.map(({ path }) => path),
    mayBeMore,
  }));

test("lists each file once that the agent's own tools wrote in the folder", () => {
  expect(
    filesOf(
      step("write", "list.txt"),
      step("edit", "./list.txt"),
      step("edit", "/home/me/plans/notes/../list.txt"),
      step("write", "@notes/plan.md"),
      step("read", "secret.txt"),
      step("write", "not-done.txt", "error"),
    ),
  ).toEqual([{ files: ["list.txt", "notes/plan.md"], mayBeMore: false }]);
});

test("says when more may have changed, and nothing at all when no file is known", () => {
  const more = [{ files: ["list.txt"], mayBeMore: true }];
  expect(filesOf(step("write", "list.txt"), step("bash"))).toEqual(more);
  expect(filesOf(step("write", "list.txt"), step("bash", undefined, "error"))).toEqual(more);
  for (const elsewhere of ["../other.txt", "/home/me/plans-old/a.txt", "~/a.txt", "file:///a", ""])
    expect(filesOf(step("write", "list.txt"), step("write", elsewhere))).toEqual(more);
  // A tool of an extension can name a path that is no file of this folder.
  expect(filesOf(step("write", "list.txt"), step("apply_patch", "there.txt"))).toEqual(more);
  expect(filesOf(step("apply_patch", "there.txt"), step("bash"))).toEqual([]);
  expect(filesOf(step("write", "../other.txt"))).toEqual([]);
  expect(filesOf(step("read", "list.txt"))).toEqual([]);
});

test("stands at the end of its turn, and not while the turn still runs", () => {
  const transcript = [
    says("first", "user"),
    step("write", "a.txt"),
    says("first answer", "assistant"),
    says("second", "user"),
    step("write", "b.txt"),
  ];
  const kinds = (isRunning: boolean) =>
    buildDisplayTimelineItems(transcript, {
      turnChanges: writtenFiles(transcript, FOLDER, isRunning),
    }).map((row) => (row.kind === "turn-changes" ? row.turn.files[0]?.path : row.kind));
  expect(kinds(false)).toEqual(["message", "tool", "message", "a.txt", "message", "tool", "b.txt"]);
  expect(kinds(true)).toEqual(["message", "tool", "message", "a.txt", "message", "tool"]);
});
