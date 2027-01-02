import type {
  CreateScheduledTaskInput,
  ScheduledTaskRecord,
  ScheduledTaskSchedule,
  ScheduledTaskTarget,
  UpdateScheduledTaskInput,
  WorkspaceRecord,
} from "../../../contracts/desktop-state";
import {
  hostTimeZone,
  MAX_SCHEDULE_INTERVAL_MS,
  MIN_SCHEDULE_INTERVAL_MS,
  parseClockTime,
  scheduledTaskSchedulesEqual,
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
  /** Once it was sent to be saved: the tasks that were there before. Only a new task needs it. */
  readonly tasksBefore?: readonly string[];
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

export function isChanged({ start, form }: OpenTaskForm): boolean {
  return Object.entries(form).some(
    ([field, value]) => String(value) !== String(start[field as keyof TaskForm]),
  );
}

/** The fields that say where it runs. A thread that is not used is left out. */
function whereOf({ workspaceId, targetKind, sessionId }: TaskForm): string {
  return JSON.stringify([workspaceId, targetKind === "existing-thread" && sessionId]);
}

/** The fields that say when it runs. Those that the frequency does not use are left out. */
export function whenOf({ frequency, onceAt, clock, days, minutes }: TaskForm): string {
  const when = { once: onceAt, daily: clock, weekly: [clock, ...days], interval: Number(minutes) };
  return JSON.stringify([frequency, when[frequency]]);
}

/** Whether two forms ask for the same, as far as it is shown. */
export function saysTheSame(one: TaskForm, other: TaskForm): boolean {
  const whatOf = (form: TaskForm) =>
    JSON.stringify([form.title.trim(), form.instruction.trim(), whereOf(form), whenOf(form)]);
  return whatOf(one) === whatOf(other);
}

/** Send only edits. Another window or the agent can change the task even while Save waits. */
export function editsOf(
  { start, form }: OpenTaskForm,
  task?: ScheduledTaskRecord,
): UpdateScheduledTaskInput {
  const { title, instruction, schedule, target } = inputOf(form, task);
  const rescheduled = whenOf(form) !== whenOf(start);
  return {
    ...(title !== start.title.trim() && { title }),
    ...(instruction !== start.instruction.trim() && { instruction }),
    ...(whereOf(form) !== whereOf(start) && { target }),
    ...(rescheduled && { schedule }),
    ...(rescheduled && task?.status === "completed" && { status: "active" }),
  };
}

/** A save can be taken back. Check only what this form asked to save. */
export function isSavedAs(
  { title, instruction, schedule, target, status }: UpdateScheduledTaskInput,
  task: ScheduledTaskRecord,
): boolean {
  return (
    (title === undefined || task.title === title) &&
    (instruction === undefined || task.instruction === instruction) &&
    (schedule === undefined || scheduledTaskSchedulesEqual(task.schedule, schedule)) &&
    (target === undefined ||
      JSON.stringify(targetFields(task.target)) === JSON.stringify(targetFields(target))) &&
    (status === undefined || task.status === status)
  );
}

/** Whether the save of a new task, for which Create was pressed, has made one. */
export function isCreated(
  { form, tasksBefore }: OpenTaskForm,
  tasks: readonly ScheduledTaskRecord[],
): boolean {
  return (
    tasksBefore !== undefined &&
    tasks.some((task) => !tasksBefore.includes(task.id) && isSavedAs(inputOf(form), task))
  );
}

/** The hour that was proposed for a task that runs once is over later, and nobody chose it. */
function proposalOf({ start, form }: OpenTaskForm, now: TaskForm): Partial<TaskForm> {
  return form.frequency !== "once" && form.onceAt === start.onceAt ? { onceAt: now.onceAt } : {};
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
  const proposed = proposalOf(kept, fresh);
  return {
    start: { ...kept.start, ...chosen, ...proposed },
    form: { ...kept.form, ...chosen, ...proposed },
  };
}

/**
 * The form of a task, with what was changed in it before and is not saved yet. The task can be
 * another one by now, so when it runs is taken over as a whole, as it was shown, and so is where.
 */
export function openTask(saved: TaskForm, kept: OpenTaskForm | undefined): OpenTaskForm {
  if (!kept) return { start: saved, form: saved };
  const { start, form } = kept;
  const { title, instruction, workspaceId, targetKind, sessionId } = form;
  const { frequency, onceAt, clock, days, minutes } = form;
  return {
    start: saved,
    form: {
      ...saved,
      ...(title !== start.title && { title }),
      ...(instruction !== start.instruction && { instruction }),
      ...(whereOf(form) !== whereOf(start) && { workspaceId, targetKind, sessionId }),
      ...(whenOf(form) !== whenOf(start) && {
        ...{ frequency, onceAt, clock, days, minutes },
        ...proposalOf(kept, saved),
      }),
    },
  };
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
