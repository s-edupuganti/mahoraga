import type {
  CreateScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskSchedule,
  ScheduledTaskTarget,
  WorkspaceRecord,
} from "../../../contracts/desktop-state";
import {
  hostTimeZone,
  MAX_SCHEDULE_INTERVAL_MS,
  MIN_SCHEDULE_INTERVAL_MS,
  parseClockTime,
  type Weekday,
} from "../../../contracts/scheduled-tasks";
import type { MessageKey } from "../../i18n";

/** The fields of the form of a scheduled task, as they are written there. */
export interface TaskForm {
  readonly title: string;
  readonly instruction: string;
  readonly workspaceId: string;
  readonly targetKind: ScheduledTaskTarget["kind"];
  readonly sessionId: string;
  readonly frequency: ScheduledTaskSchedule["kind"];
  readonly onceAt: string;
  readonly clock: string;
  readonly days: readonly Weekday[];
  readonly minutes: string;
}

/** What is wrong with a field, in the order in which the form shows them. */
export type TaskFormProblems = { readonly [Field in keyof TaskForm]?: MessageKey };

/** What a form was opened with, and what it says now. */
export interface OpenTaskForm {
  readonly start: TaskForm;
  readonly form: TaskForm;
}

const MINUTE_MS = 60_000;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function clockOf(hour: number, minute: number): string {
  return `${pad(hour)}:${pad(minute)}`;
}

/** As an `<input type="datetime-local">` has it. */
function localDateTime(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${clockOf(date.getHours(), date.getMinutes())}`;
}

export function targetFields(
  target: ScheduledTaskTarget,
): Pick<TaskForm, "workspaceId" | "targetKind" | "sessionId"> {
  return {
    workspaceId: target.workspaceId,
    targetKind: target.kind,
    sessionId: target.kind === "existing-thread" ? target.sessionId : "",
  };
}

export function newTaskForm(workspaceId: string, now: number): TaskForm {
  const date = new Date(now);
  return {
    title: "",
    instruction: "",
    workspaceId,
    targetKind: "new-thread",
    sessionId: "",
    frequency: "daily",
    onceAt: localDateTime(now + 60 * MINUTE_MS),
    clock: clockOf(date.getHours(), date.getMinutes()),
    days: [1],
    minutes: "10",
  };
}

export function formOfTask(task: ScheduledTaskRecord, now: number): TaskForm {
  const { schedule } = task;
  return {
    ...newTaskForm(task.target.workspaceId, now),
    ...targetFields(task.target),
    title: task.title,
    instruction: task.instruction,
    frequency: schedule.kind,
    ...(schedule.kind === "once" && { onceAt: localDateTime(Date.parse(schedule.at)) }),
    ...(schedule.kind === "interval" && {
      minutes: String(Math.round(schedule.everyMs / MINUTE_MS)),
    }),
    ...("hour" in schedule && { clock: clockOf(schedule.hour, schedule.minute) }),
    ...(schedule.kind === "weekly" && { days: schedule.days }),
  };
}

function changedFields({ start, form }: OpenTaskForm): Partial<TaskForm> {
  return Object.fromEntries(
    Object.entries(form).filter(
      ([field, value]) => String(value) !== String(start[field as keyof TaskForm]),
    ),
  );
}

export function isChanged(open: OpenTaskForm): boolean {
  return Object.keys(changedFields(open)).length > 0;
}

/** The fields that say when it runs. Those that the frequency does not use are left out. */
function whenOf({ frequency, onceAt, clock, days, minutes }: TaskForm): string {
  const when = { once: onceAt, daily: clock, weekly: [clock, ...days], interval: Number(minutes) };
  return JSON.stringify([frequency, when[frequency]]);
}

/** Whether a task has all that the form says. */
export function isSavedAs(form: TaskForm, task: ScheduledTaskRecord): boolean {
  const saved = formOfTask(task, 0);
  const whatOf = (from: TaskForm) =>
    JSON.stringify([
      from.title.trim(),
      from.instruction.trim(),
      from.workspaceId,
      from.targetKind === "existing-thread" && from.sessionId,
      whenOf(from),
    ]);
  return whatOf(form) === whatOf(saved);
}

/** The form of a new task, with what was written in it before and is not saved yet. */
export function openNewTask(
  fresh: TaskForm,
  target: ScheduledTaskTarget | undefined,
  kept: OpenTaskForm | undefined,
): OpenTaskForm {
  const chosen = target && targetFields(target);
  if (!kept) {
    const start = { ...fresh, ...chosen };
    return { start, form: start };
  }
  // The hour that was proposed then is over, and nobody chose it.
  const { start, form } = kept;
  const proposed = form.frequency !== "once" &&
    form.onceAt === start.onceAt && { onceAt: fresh.onceAt };
  return {
    start: { ...start, ...chosen, ...proposed },
    form: { ...form, ...chosen, ...proposed },
  };
}

/** The form of a task, with what was changed in it before and is not saved yet. */
export function openTask(saved: TaskForm, kept: OpenTaskForm | undefined): OpenTaskForm {
  return { start: saved, form: { ...saved, ...(kept && changedFields(kept)) } };
}

export function problemsOf(
  form: TaskForm,
  {
    task,
    tasks,
    workspaces,
    now,
  }: {
    /** The task that the form changes. */
    readonly task?: ScheduledTaskRecord;
    readonly tasks: readonly ScheduledTaskRecord[];
    readonly workspaces: readonly WorkspaceRecord[];
    readonly now: number;
  },
): TaskFormProblems {
  const workspace = workspaces.find(({ id }) => id === form.workspaceId);
  const thread = workspace?.sessions.find(({ id }) => id === form.sessionId);
  const isTaken = tasks.some(
    (other) =>
      other.id !== task?.id &&
      other.status !== "completed" &&
      other.target.kind === "existing-thread" &&
      other.target.sessionId === form.sessionId,
  );
  const minutes = Number(form.minutes);
  const onceAt = Date.parse(form.onceAt);
  return {
    ...(!form.title.trim() && { title: "taskEditor.need.title" }),
    ...(!form.instruction.trim() && { instruction: "taskEditor.need.instruction" }),
    ...(!workspace && {
      workspaceId:
        workspaces.length > 0 ? "taskEditor.need.workspace" : "taskEditor.need.anyWorkspace",
    }),
    ...(form.targetKind === "existing-thread" &&
      (!thread || thread.archivedAt
        ? { sessionId: "taskEditor.need.thread" }
        : isTaken && { sessionId: "taskEditor.need.otherThread" })),
    ...(form.frequency === "once" &&
      (Number.isNaN(onceAt)
        ? { onceAt: "taskEditor.need.dateTime" }
        : onceAt <= now && !hasTimesOf(form, task) && { onceAt: "taskEditor.need.laterTime" })),
    ...((form.frequency === "daily" || form.frequency === "weekly") &&
      !parseClockTime(form.clock) && { clock: "taskEditor.need.time" }),
    ...(form.frequency === "weekly" && form.days.length === 0 && { days: "taskEditor.need.day" }),
    ...(form.frequency === "interval" &&
      (!Number.isInteger(minutes) ||
        minutes * MINUTE_MS < MIN_SCHEDULE_INTERVAL_MS ||
        minutes * MINUTE_MS > MAX_SCHEDULE_INTERVAL_MS) && { minutes: "taskEditor.need.minutes" }),
  };
}

function hasTimesOf(form: TaskForm, task: ScheduledTaskRecord | undefined): boolean {
  return task !== undefined && whenOf(form) === whenOf(formOfTask(task, 0));
}

/** What the form asks for. It has to be without problems. */
export function inputOf(form: TaskForm, task?: ScheduledTaskRecord): CreateScheduledTaskInput {
  const { workspaceId, sessionId } = form;
  return {
    title: form.title.trim(),
    instruction: form.instruction.trim(),
    // The form shows whole minutes, and the agent can have set a time more exactly.
    schedule: task && hasTimesOf(form, task) ? task.schedule : scheduleOf(form, task?.schedule),
    target:
      form.targetKind === "existing-thread"
        ? { kind: "existing-thread", workspaceId, sessionId }
        : { kind: "new-thread", workspaceId },
  };
}

function scheduleOf(
  { frequency, onceAt, clock, days, minutes }: TaskForm,
  before: ScheduledTaskSchedule | undefined,
): ScheduledTaskSchedule {
  if (frequency === "once") return { kind: "once", at: new Date(onceAt).toISOString() };
  if (frequency === "interval") return { kind: "interval", everyMs: Number(minutes) * MINUTE_MS };
  const [hour = 0, minute = 0] = clock.split(":").map(Number);
  const timeZone = before && "timeZone" in before ? before.timeZone : hostTimeZone();
  return frequency === "weekly"
    ? { kind: "weekly", days, hour, minute, timeZone }
    : { kind: "daily", hour, minute, timeZone };
}
