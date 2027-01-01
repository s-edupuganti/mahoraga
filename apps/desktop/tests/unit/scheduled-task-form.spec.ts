import { expect, test } from "@playwright/test";
import type { WorkspaceRecord } from "../../contracts/desktop-state";
import type { ScheduledTaskRecord, ScheduledTaskSchedule } from "../../contracts/scheduled-tasks";
import {
  formOfTask,
  inputOf,
  isChanged,
  isCreated,
  newTaskForm,
  openNewTask,
  openTask,
  problemsOf,
  type TaskForm,
} from "../../src/features/scheduled-tasks/scheduled-task-form";

const NOW = new Date(2027, 0, 1, 10, 30).getTime();
const HOUR = 60 * 60 * 1000;

const workspaces = [
  {
    id: "folder",
    name: "folder",
    sessions: [
      { id: "thread", title: "Thread" },
      { id: "old", title: "Old", archivedAt: "2026-12-01T00:00:00.000Z" },
    ],
  },
] as unknown as readonly WorkspaceRecord[];

function task(
  schedule: ScheduledTaskSchedule,
  more: Partial<ScheduledTaskRecord> = {},
): ScheduledTaskRecord {
  return {
    id: "task",
    title: "Summary",
    instruction: "Read my notes",
    status: "active",
    schedule,
    target: { kind: "new-thread", workspaceId: "folder" },
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    runs: [],
    ...more,
  };
}

const daily: ScheduledTaskSchedule = {
  kind: "daily",
  hour: 9,
  minute: 5,
  timeZone: "America/Los_Angeles",
};
const fresh = newTaskForm("folder", NOW);
const written: TaskForm = { ...fresh, title: "Summary", instruction: "Read my notes" };
const problems = (form: Partial<TaskForm>, tasks: readonly ScheduledTaskRecord[] = []) =>
  problemsOf({ ...written, ...form }, { tasks, workspaces, now: NOW });

test("only whole minutes up to a week are an interval", () => {
  for (const minutes of ["1", "10", "10080"])
    expect(problems({ frequency: "interval", minutes })).toEqual({});
  for (const minutes of ["", "0", "-1", "1.5", "10081", "ten"])
    expect(problems({ frequency: "interval", minutes })).toEqual({
      minutes: "taskEditor.need.minutes",
    });
});

test("only the fields that are used can be wrong", () => {
  const wrong = { onceAt: "", clock: "", days: [], minutes: "0", sessionId: "gone" };
  expect(Object.keys(problems({ ...wrong, frequency: "once" }))).toEqual(["onceAt"]);
  expect(Object.keys(problems({ ...wrong, frequency: "daily" }))).toEqual(["clock"]);
  expect(Object.keys(problems({ ...wrong, frequency: "weekly" }))).toEqual(["clock", "days"]);
  expect(Object.keys(problems({ ...wrong, frequency: "interval" }))).toEqual(["minutes"]);
});

test("a year that no calendar has is no time", () => {
  expect(problems({ frequency: "once", onceAt: "275760-12-31T09:00" })).toEqual({
    onceAt: "taskEditor.need.dateTime",
  });
});

test("a task needs a folder and a thread that are still there", () => {
  expect(problems({ workspaceId: "removed" })).toEqual({
    workspaceId: "taskEditor.need.workspace",
  });
  expect(problemsOf(written, { tasks: [], workspaces: [], now: NOW })).toEqual({
    workspaceId: "taskEditor.need.anyWorkspace",
  });
  const existing = { targetKind: "existing-thread" } as const;
  expect(problems({ ...existing, sessionId: "thread" })).toEqual({});
  for (const sessionId of ["", "gone", "old"])
    expect(problems({ ...existing, sessionId })).toEqual({
      sessionId: "taskEditor.need.thread",
    });
});

test("a thread has one task that is not completed", () => {
  const target = { kind: "existing-thread", workspaceId: "folder", sessionId: "thread" } as const;
  const form = { ...written, targetKind: "existing-thread", sessionId: "thread" } as const;
  const taken = task(daily, { target });
  expect(problems(form, [taken])).toEqual({ sessionId: "taskEditor.need.otherThread" });
  expect(problems(form, [task(daily, { target, status: "completed" })])).toEqual({});
  // The task itself is in its thread already.
  expect(problemsOf(form, { task: taken, tasks: [taken], workspaces, now: NOW })).toEqual({});
});

test("a time that has passed is refused, unless the task has it already", () => {
  const at = new Date(NOW - HOUR).toISOString();
  const done = task({ kind: "once", at }, { status: "completed" });
  const form = formOfTask(done, NOW);
  const context = { task: done, tasks: [done], workspaces, now: NOW };
  expect(problemsOf({ ...form, title: "Another title" }, context)).toEqual({});
  expect(problemsOf({ ...form, onceAt: "2026-12-31T09:00" }, context)).toEqual({
    onceAt: "taskEditor.need.laterTime",
  });
});

test("a schedule that is not changed is saved exactly as it was", () => {
  // The agent can set seconds and parts of minutes, which the form does not show.
  for (const schedule of [
    { kind: "once", at: new Date(NOW + HOUR + 12_345).toISOString() },
    { kind: "interval", everyMs: 90_000 },
    daily,
  ] as const) {
    const saved = task(schedule);
    const form = { ...formOfTask(saved, NOW), title: "Another title" };
    expect(inputOf(form, saved)).toMatchObject({ title: "Another title", schedule });
  }
  const moved = { ...formOfTask(task(daily), NOW), clock: "18:45" };
  expect(inputOf(moved, task(daily)).schedule).toEqual({ ...daily, hour: 18, minute: 45 });
});

test("what was written comes back with the times that were shown with it", () => {
  const kept = { start: fresh, form: written };
  const later = newTaskForm("another", NOW + 30 * HOUR);
  const open = openNewTask(later, undefined, kept);
  // A proposed hour for a task that runs once would be over by now, and nobody chose it.
  expect(open.form).toEqual({ ...written, onceAt: later.onceAt });
  expect(isChanged({ ...open, form: { ...open.form, title: "", instruction: "" } })).toBe(false);

  const once = { ...written, frequency: "once" } as const;
  expect(openNewTask(later, undefined, { start: fresh, form: once }).form).toEqual(once);
  const chosen = { ...written, onceAt: "2027-01-01T20:00" };
  expect(openNewTask(later, undefined, { start: fresh, form: chosen }).form).toEqual(chosen);
});

test("a form that is opened from a thread is for that thread", () => {
  const target = { kind: "existing-thread", workspaceId: "folder", sessionId: "thread" } as const;
  const expected = { targetKind: "existing-thread", sessionId: "thread" };
  const empty = openNewTask(fresh, target, undefined);
  expect(empty.form).toMatchObject({ title: "", ...expected });
  expect(isChanged(empty)).toBe(false);
  const other = { ...written, targetKind: "existing-thread", sessionId: "other" } as const;
  const open = openNewTask(fresh, target, { start: fresh, form: other });
  expect(open.form).toMatchObject({ title: "Summary", ...expected });
});

test("changes that are not saved are put on the task as it is now", () => {
  const start = formOfTask(task(daily), NOW);
  const kept = { start, form: { ...start, title: "My title" } };
  const now = formOfTask(task({ ...daily, hour: 20 }, { instruction: "By the agent" }), NOW);
  const open = openTask(now, kept);
  expect(open.form).toEqual({ ...now, title: "My title" });
  expect(isChanged(open)).toBe(true);
  expect(isChanged(openTask({ ...now, title: "My title" }, kept))).toBe(false);
});

test("a schedule or a place that was chosen for a task is put on it as a whole", () => {
  const start = formOfTask(task(daily), NOW);
  const later = NOW + 30 * HOUR;
  const byAgent = task(
    { kind: "interval", everyMs: 5 * 60_000 },
    { target: { kind: "new-thread", workspaceId: "another" } },
  );
  const now = formOfTask(byAgent, later);
  const reopened = (changes: Partial<TaskForm>, saved = now) =>
    openTask(saved, { start, form: { ...start, ...changes } }).form;

  // The time that was proposed with it is what the person saw and left there.
  expect(reopened({ frequency: "once" }, formOfTask(task(daily), later))).toEqual({
    ...start,
    frequency: "once",
  });
  const { onceAt } = now;
  expect(reopened({ frequency: "weekly" })).toMatchObject({ clock: "09:05", days: [1], onceAt });
  expect(reopened({ clock: "10:00" })).toMatchObject({ frequency: "daily", clock: "10:00" });
  expect(reopened({ targetKind: "existing-thread", sessionId: "thread" })).toEqual({
    ...now,
    workspaceId: "folder",
    targetKind: "existing-thread",
    sessionId: "thread",
  });
  // What the frequency does not use was not chosen.
  expect(reopened({ onceAt: "2027-01-05T09:00", minutes: "99", sessionId: "thread" })).toEqual(now);
});

test("a new task is saved once its own save made exactly that one", () => {
  const form = { ...written, title: " Summary ", frequency: "interval", minutes: "2" } as const;
  const same = task({ kind: "interval", everyMs: 120_000 });
  const sent = { start: fresh, form, tasksBefore: ["before"] };
  expect(isCreated(sent, [same])).toBe(true);
  // Create was not pressed, or the task was there before.
  expect(isCreated({ start: fresh, form }, [same])).toBe(false);
  expect(isCreated(sent, [{ ...same, id: "before" }])).toBe(false);
  for (const other of [
    task({ kind: "interval", everyMs: 90_000 }),
    task(daily),
    { ...same, title: "Another" },
    { ...same, instruction: "Another" },
    { ...same, target: { kind: "new-thread", workspaceId: "another" } },
    { ...same, target: { kind: "existing-thread", workspaceId: "folder", sessionId: "thread" } },
  ] as const)
    expect(isCreated(sent, [other])).toBe(false);
});
