import { expect, test } from "@playwright/test";
import type { SessionRef, SessionSnapshot, WorkspaceRef } from "@pi-gui/session-driver";
import type {
  DesktopAppState,
  SessionRecord,
  TranscriptMessage,
} from "../../contracts/desktop-state";
import type { ScheduledTaskRecord } from "../../contracts/scheduled-tasks";
import {
  createScheduledTaskOwner,
  type ScheduledTaskOwnerHost,
} from "../../electron/scheduled-tasks/app-store-scheduled-tasks";
import {
  createScheduledTaskRuntimeTools,
  updateScheduledTaskToolName,
} from "../../electron/scheduled-tasks/scheduled-task-runtime";

const workspaceId = "ws-1";
const sessionId = "session-1";
const sessionRef: SessionRef = { workspaceId, sessionId };
const workspaceRef: WorkspaceRef = { workspaceId, path: "/tmp" };

interface ScheduledTaskTestHost extends ScheduledTaskOwnerHost {
  tasks: ScheduledTaskRecord[];
  deliverCalls: { readonly sessionRef: SessionRef; readonly text: string }[];
  transcripts: Map<string, TranscriptMessage[]>;
}

function sessionRecord(status: SessionRecord["status"] = "idle"): SessionRecord {
  return {
    id: sessionId,
    title: "Target",
    updatedAt: "2026-09-21T12:00:00.000Z",
    preview: "",
    status,
    hasUnseenUpdate: false,
  };
}

function dueIntervalTask(overrides: Partial<ScheduledTaskRecord> = {}): ScheduledTaskRecord {
  return {
    id: "task-1",
    title: "Ping",
    instruction: "Say ping",
    status: "active",
    schedule: { kind: "interval", everyMs: 60_000 },
    target: { kind: "existing-thread", workspaceId, sessionId },
    createdAt: "2026-09-21T11:00:00.000Z",
    updatedAt: "2026-09-21T11:00:00.000Z",
    nextRunAt: "2026-09-21T12:00:00.000Z",
    runs: [],
    ...overrides,
  };
}

function snapshotFrom(host: ScheduledTaskTestHost, lastError?: string): DesktopAppState {
  return {
    scheduledTasks: host.tasks,
    lastError,
  } as DesktopAppState;
}

function createHost(
  options: {
    readonly tasks?: ScheduledTaskRecord[];
    readonly sessionStatus?: SessionRecord["status"];
    readonly deliver?: (sessionRef: SessionRef, text: string) => Promise<string | undefined>;
  } = {},
): ScheduledTaskTestHost {
  const host: ScheduledTaskTestHost = {
    tasks: [...(options.tasks ?? [])],
    deliverCalls: [],
    transcripts: new Map(),
    driver: {
      createSession: async () => {
        throw new Error("createSession should not run in these tests");
      },
    },
    initialize: async () => undefined,
    scheduledTasks: () => host.tasks,
    replaceScheduledTasks: (tasks) => {
      host.tasks = [...tasks];
    },
    persistScheduledTasks: async () => undefined,
    rescheduleScheduledTasks: () => undefined,
    canWriteScheduledTasks: () => true,
    runsAreStopped: () => false,
    emit: () => snapshotFrom(host),
    refreshState: async () => snapshotFrom(host),
    withError: async (error) =>
      snapshotFrom(host, error instanceof Error ? error.message : String(error)),
    selectedWorkspaceId: () => workspaceId,
    selectedSessionId: () => sessionId,
    workspaces: () => [],
    workspaceRefFromState: (id) => (id === workspaceId ? workspaceRef : undefined),
    sessionFromState: (ref) =>
      ref.sessionId === sessionId ? sessionRecord(options.sessionStatus) : undefined,
    createForegroundSession: async () => snapshotFrom(host),
    seedSession: (_snapshot: SessionSnapshot) => undefined,
    ensureSessionSubscription: async () => undefined,
    ensureSessionReady: async () => undefined,
    buildCreateSessionOptions: async () => ({}),
    updateComposerDraft: async () => snapshotFrom(host),
    deliverBackgroundInstruction: async (ref, text) => {
      host.deliverCalls.push({ sessionRef: ref, text });
      if (options.deliver) {
        return options.deliver(ref, text);
      }
      const message: TranscriptMessage = {
        id: "msg-1",
        kind: "message",
        role: "user",
        text,
        createdAt: "2026-09-21T12:00:00.400Z",
      };
      host.transcripts.set(`${ref.workspaceId}:${ref.sessionId}`, [message]);
      return message.id;
    },
    transcriptFor: (ref) => host.transcripts.get(`${ref.workspaceId}:${ref.sessionId}`) ?? [],
  };
  return host;
}

test("queue persist failure pauses without advancing lastRunAt or nextRunAt", async () => {
  const due = dueIntervalTask();
  const host = createHost({
    tasks: [due],
    sessionStatus: "running",
    deliver: async () => {
      throw new Error("Failed to persist queued messages");
    },
  });
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(host.deliverCalls).toHaveLength(1);
  expect(host.tasks).toHaveLength(1);
  expect(host.tasks[0]?.status).toBe("paused");
  expect(host.tasks[0]?.lastRunAt).toBeUndefined();
  expect(host.tasks[0]?.nextRunAt).toBeUndefined();
  expect(host.tasks[0]?.runs[0]?.outcome).toBe("failed");
  expect(host.tasks[0]?.lastError).toMatch(/persist queued messages/i);
});

test("successful fire records a started run after background delivery", async () => {
  const due = dueIntervalTask();
  const host = createHost({ tasks: [due] });
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(host.deliverCalls).toEqual([{ sessionRef, text: "Say ping" }]);
  expect(host.tasks[0]?.status).toBe("active");
  expect(host.tasks[0]?.lastRunAt).toBe("2026-09-21T12:00:01.000Z");
  expect(host.tasks[0]?.nextRunAt).toBe("2026-09-21T12:01:01.000Z");
  expect(host.tasks[0]?.runs[0]?.outcome).toBe("started");
});

test("a due task is claimed and persisted before its run is delivered", async () => {
  let claimSeenByDelivery: ScheduledTaskRecord | undefined;
  let persistedBeforeDelivery = 0;
  let persisted = 0;
  const host = createHost({
    tasks: [dueIntervalTask()],
    deliver: async () => {
      claimSeenByDelivery = { ...host.tasks[0]! };
      persistedBeforeDelivery = persisted;
      return undefined;
    },
  });
  host.persistScheduledTasks = async () => {
    persisted += 1;
  };
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(persistedBeforeDelivery).toBe(1);
  expect(claimSeenByDelivery?.lastRunAt).toBe("2026-09-21T12:00:01.000Z");
  expect(claimSeenByDelivery?.nextRunAt).toBe("2026-09-21T12:01:01.000Z");
});

test("scheduled-task tools and edits work while a fired run is still going", async () => {
  let finishRun: (() => void) | undefined;
  let runStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    runStarted = resolve;
  });
  const host = createHost({
    tasks: [dueIntervalTask()],
    deliver: () => {
      runStarted?.();
      return new Promise((resolve) => {
        finishRun = () => resolve(undefined);
      });
    },
  });
  const owner = createScheduledTaskOwner(host);
  const firing = owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  await started;
  const withinRun = <T>(work: Promise<T>) =>
    Promise.race([
      work,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("blocked until the run finished")), 1_000),
      ),
    ]);
  const listed = await withinRun(owner.listScheduledTasksToolResult());
  expect(listed.details.tasks).toHaveLength(1);
  await withinRun(owner.updateScheduledTask("task-1", { status: "paused" }));
  expect(host.tasks[0]?.status).toBe("paused");
  finishRun?.();
  await firing;
  expect(host.tasks[0]?.status).toBe("paused");
  expect(host.tasks[0]?.runs.map((run) => run.outcome)).toEqual(["started"]);
});

test("the timer is re-armed once a run is claimed, not only when it finishes", async () => {
  let rescheduledDuringRun = 0;
  let rescheduled = 0;
  const host = createHost({
    tasks: [dueIntervalTask()],
    deliver: async () => {
      rescheduledDuringRun = rescheduled;
      return undefined;
    },
  });
  host.rescheduleScheduledTasks = () => {
    rescheduled += 1;
  };
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(rescheduledDuringRun).toBe(1);
  expect(rescheduled).toBe(2);
});

test("a failed claim save does not leave the task stuck in flight", async () => {
  const host = createHost({ tasks: [dueIntervalTask()] });
  host.persistScheduledTasks = async () => {
    throw new Error("disk full");
  };
  const owner = createScheduledTaskOwner(host);
  await expect(owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"))).rejects.toThrow(
    "disk full",
  );
  expect(host.deliverCalls).toHaveLength(0);
  host.persistScheduledTasks = async () => undefined;
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:01:02.000Z"));
  expect(host.deliverCalls).toHaveLength(1);
});

test("a failed claim save still delivers the tasks claimed before it", async () => {
  let persisted = 0;
  const host = createHost({
    tasks: [dueIntervalTask(), dueIntervalTask({ id: "task-2", instruction: "Say pong" })],
  });
  host.persistScheduledTasks = async () => {
    persisted += 1;
    if (persisted === 2) throw new Error("disk full");
  };
  const owner = createScheduledTaskOwner(host);
  await expect(owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"))).rejects.toThrow(
    "disk full",
  );
  expect(host.deliverCalls.map((call) => call.text)).toEqual(["Say ping"]);
  expect(host.tasks.find((task) => task.id === "task-1")?.runs[0]?.outcome).toBe("started");
});

test("a failed save of a run's result is reported", async () => {
  let persisted = 0;
  const host = createHost({ tasks: [dueIntervalTask()] });
  host.persistScheduledTasks = async () => {
    persisted += 1;
    if (persisted === 2) throw new Error("disk full");
  };
  const owner = createScheduledTaskOwner(host);
  await expect(owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"))).rejects.toThrow(
    "disk full",
  );
  expect(host.deliverCalls).toHaveLength(1);
});

test("a run that fails after the task was completed keeps it completed", async () => {
  let failRun: (() => void) | undefined;
  let runStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    runStarted = resolve;
  });
  const host = createHost({
    tasks: [dueIntervalTask()],
    deliver: () => {
      runStarted?.();
      return new Promise((_, reject) => {
        failRun = () => reject(new Error("send failed"));
      });
    },
  });
  const owner = createScheduledTaskOwner(host);
  const firing = owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  await started;
  await owner.updateScheduledTask("task-1", { status: "completed" });
  failRun?.();
  await firing;
  expect(host.tasks[0]?.status).toBe("completed");
  expect(host.tasks[0]?.runs.map((run) => run.outcome)).toEqual(["failed"]);
  expect(host.tasks[0]?.lastError).toMatch(/send failed/);
});

test("a one-time task completes after delivery and can be renamed mid-run", async () => {
  let finishRun: (() => void) | undefined;
  let runStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    runStarted = resolve;
  });
  const host = createHost({
    tasks: [
      dueIntervalTask({
        schedule: { kind: "once", at: "2026-09-21T12:00:00.000Z" },
      }),
    ],
    deliver: () => {
      runStarted?.();
      return new Promise((resolve) => {
        finishRun = () => resolve(undefined);
      });
    },
  });
  const owner = createScheduledTaskOwner(host);
  const firing = owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  await started;
  const renamed = await owner.updateScheduledTask("task-1", { title: "Renamed" });
  expect(renamed.lastError).toBeUndefined();
  expect(host.tasks[0]?.status).toBe("active");
  finishRun?.();
  await firing;
  expect(host.tasks[0]?.title).toBe("Renamed");
  expect(host.tasks[0]?.status).toBe("completed");
  expect(host.tasks[0]?.runs.map((run) => run.outcome)).toEqual(["started"]);
});

test("a one-time task whose run is stopped by quitting is not shown as completed", async () => {
  const host = createHost({
    tasks: [dueIntervalTask({ schedule: { kind: "once", at: "2026-09-21T12:00:00.000Z" } })],
    deliver: async () => {
      host.runsAreStopped = () => true;
      return undefined;
    },
  });
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(host.tasks[0]).toMatchObject({ status: "active", runs: [] });
  // The next start finds it claimed and without a result.
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:05:00.000Z"));
  expect(host.tasks[0]).toMatchObject({
    status: "paused",
    lastError: "Scheduled run did not finish.",
  });
});

test("invalid timeZone pauses a due task without delivering", async () => {
  const host = createHost({
    tasks: [
      dueIntervalTask({
        schedule: { kind: "daily", hour: 9, minute: 0, timeZone: "Not/A_Zone" },
      }),
    ],
  });
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(host.deliverCalls).toHaveLength(0);
  expect(host.tasks[0]?.status).toBe("paused");
  expect(host.tasks[0]?.lastRunAt).toBeUndefined();
  expect(host.tasks[0]?.nextRunAt).toBeUndefined();
});

test("past once create is rejected", async () => {
  const host = createHost();
  const owner = createScheduledTaskOwner(host);
  const state = await owner.createScheduledTask({
    title: "Late",
    instruction: "Too late",
    schedule: { kind: "once", at: "2020-01-01T00:00:00.000Z" },
    target: { kind: "existing-thread", workspaceId, sessionId },
  });
  expect(state.lastError).toMatch(/future/i);
  expect(host.tasks).toHaveLength(0);
});

test("title-only update keeps timezone and nextRunAt", async () => {
  const nextRunAt = "2026-09-22T16:00:00.000Z";
  const host = createHost({
    tasks: [
      dueIntervalTask({
        schedule: { kind: "daily", hour: 9, minute: 0, timeZone: "America/Los_Angeles" },
        nextRunAt,
      }),
    ],
  });
  const owner = createScheduledTaskOwner(host);
  await owner.updateScheduledTask("task-1", { title: "Renamed ping" });
  expect(host.tasks[0]?.title).toBe("Renamed ping");
  expect(host.tasks[0]?.schedule).toEqual({
    kind: "daily",
    hour: 9,
    minute: 0,
    timeZone: "America/Los_Angeles",
  });
  expect(host.tasks[0]?.nextRunAt).toBe(nextRunAt);
});

async function runUpdateTool(host: ScheduledTaskTestHost, params: Record<string, unknown>) {
  const owner = createScheduledTaskOwner(host);
  const tools = createScheduledTaskRuntimeTools(
    {
      createScheduledTask: async () => {
        throw new Error("create should not run");
      },
      listScheduledTasks: () => owner.listScheduledTasksToolResult(),
      updateScheduledTask: (_ctx, input) => owner.updateScheduledTaskToolResult(input),
    },
    () => workspaceId,
  );
  const tool = tools.find((entry) => entry.name === updateScheduledTaskToolName);
  if (!tool) {
    throw new Error("update tool missing");
  }
  return tool.execute("call-1", params, undefined, undefined, {} as never);
}

test("update tool changing only the time keeps a weekly task's days and time zone", async () => {
  const host = createHost({
    tasks: [
      dueIntervalTask({
        schedule: {
          kind: "weekly",
          days: [1, 5],
          hour: 8,
          minute: 30,
          timeZone: "America/New_York",
        },
      }),
    ],
  });
  const result = await runUpdateTool(host, { task_id: "task-1", time: "09:00" });
  expect(result.details).not.toHaveProperty("error");
  expect(host.tasks[0]?.schedule).toEqual({
    kind: "weekly",
    days: [1, 5],
    hour: 9,
    minute: 0,
    timeZone: "America/New_York",
  });
});

test("update tool changing only days or the interval keeps the task's other fields", async () => {
  const weekly = createHost({
    tasks: [
      dueIntervalTask({
        schedule: { kind: "weekly", days: [1], hour: 8, minute: 30, timeZone: "UTC" },
      }),
    ],
  });
  await runUpdateTool(weekly, { task_id: "task-1", days: ["tue", "thu"] });
  expect(weekly.tasks[0]?.schedule).toEqual({
    kind: "weekly",
    days: [2, 4],
    hour: 8,
    minute: 30,
    timeZone: "UTC",
  });

  const interval = createHost({ tasks: [dueIntervalTask()] });
  await runUpdateTool(interval, { task_id: "task-1", every_minutes: 30 });
  expect(interval.tasks[0]?.schedule).toEqual({ kind: "interval", everyMs: 30 * 60_000 });
});

test("update tool with an explicit repeat still replaces the schedule", async () => {
  const host = createHost({
    tasks: [
      dueIntervalTask({
        schedule: { kind: "weekly", days: [1], hour: 8, minute: 30, timeZone: "UTC" },
      }),
    ],
  });
  await runUpdateTool(host, { task_id: "task-1", repeat: "daily", time: "07:15" });
  expect(host.tasks[0]?.schedule).toEqual({
    kind: "daily",
    hour: 7,
    minute: 15,
    timeZone: "UTC",
  });
});

test("update tool infers the schedule kind from the fields it is given", async () => {
  const daily = createHost({
    tasks: [
      dueIntervalTask({
        schedule: { kind: "daily", hour: 8, minute: 30, timeZone: "UTC" },
      }),
    ],
  });
  await runUpdateTool(daily, { task_id: "task-1", days: ["mon", "fri"] });
  expect(daily.tasks[0]?.schedule).toEqual({
    kind: "weekly",
    days: [1, 5],
    hour: 8,
    minute: 30,
    timeZone: "UTC",
  });

  const interval = createHost({ tasks: [dueIntervalTask()] });
  const result = await runUpdateTool(interval, { task_id: "task-1", time: "09:00" });
  expect(result.details).toHaveProperty("error");
  expect(interval.tasks[0]?.schedule).toEqual({ kind: "interval", everyMs: 60_000 });
});

const userMessage = (id: string, text: string, createdAt: string): TranscriptMessage => ({
  id,
  kind: "message",
  role: "user",
  text,
  createdAt,
});

test("a thread is on a scheduled run from delivery until someone else's message", async () => {
  const seen: (string | undefined)[] = [];
  const transcript: TranscriptMessage[] = [];
  const host = createHost({
    tasks: [dueIntervalTask()],
    deliver: async (_ref, text) => {
      transcript.push(userMessage("m-1", text, new Date().toISOString()));
      seen.push(owner.scheduledTaskBehind(sessionId));
      transcript.push(userMessage("m-2", "Do it another way.", new Date().toISOString()));
      seen.push(owner.scheduledTaskBehind(sessionId));
      return "m-1";
    },
  });
  host.transcripts.set(`${workspaceId}:${sessionId}`, transcript);
  const owner = createScheduledTaskOwner(host);
  expect(owner.scheduledTaskBehind(sessionId)).toBeUndefined();
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(seen).toEqual(["Ping", undefined]);
});

test("a run is still scheduled when its task is deleted while it goes on", async () => {
  const transcript: TranscriptMessage[] = [];
  let behind: string | undefined;
  const host = createHost({
    tasks: [dueIntervalTask()],
    deliver: async (_ref, text) => {
      transcript.push(userMessage("m-1", text, new Date().toISOString()));
      await owner.deleteScheduledTask("task-1");
      behind = owner.scheduledTaskBehind(sessionId);
      return "m-1";
    },
  });
  host.transcripts.set(`${workspaceId}:${sessionId}`, transcript);
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(behind).toBe("Ping");
});

test("an instruction queued behind a busy thread is a scheduled run once it is taken up", async () => {
  const key = `${workspaceId}:${sessionId}`;
  const host = createHost({
    tasks: [dueIntervalTask()],
    sessionStatus: "running",
    deliver: async () => undefined,
  });
  const before = userMessage("m-0", "Tidy up.", "2026-09-21T11:59:00.000Z");
  host.transcripts.set(key, [before]);
  const owner = createScheduledTaskOwner(host);
  await owner.fireDueScheduledTasks(new Date("2026-09-21T12:00:01.000Z"));
  expect(owner.scheduledTaskBehind(sessionId)).toBeUndefined();

  const taken = userMessage("m-1", "Say ping", new Date().toISOString());
  host.transcripts.set(key, [before, taken]);
  expect(owner.scheduledTaskBehind(sessionId)).toBe("Ping");

  // The same words from the person are the person's own.
  const typed = userMessage("m-2", "Say ping", new Date().toISOString());
  host.transcripts.set(key, [before, taken, typed]);
  expect(owner.scheduledTaskBehind(sessionId)).toBeUndefined();
});

test("what an agent does with scheduled tasks is told to the agent, and a person's message stays", async () => {
  const host = createHost();
  let above: string | undefined = "Not stopped. Press Stop again.";
  host.emit = () => snapshotFrom(host, above);
  host.refreshState = async (options) => {
    if (options?.clearLastError) above = undefined;
    return host.emit();
  };
  host.withError = async (error) => {
    above = String(error);
    return host.emit();
  };
  const owner = createScheduledTaskOwner(host);
  const input = {
    title: "Ping",
    instruction: "Say ping",
    schedule: { kind: "interval", everyMs: 60_000 },
    target: { kind: "existing-thread", workspaceId, sessionId },
  } as const;
  const create = () => owner.createScheduledTaskToolResult(sessionRef, input);
  const update = (taskId: string) =>
    owner.updateScheduledTaskToolResult({ taskId, patch: { title: "Pong" } });

  const { taskId } = (await create()).details;
  expect(host.tasks.map(({ id }) => id)).toEqual([taskId]);
  expect((await create()).details.error).toBe("This thread already has a scheduled task.");
  expect((await update(taskId!)).details.error).toBeUndefined();
  expect(host.tasks.map(({ title }) => title)).toEqual(["Pong"]);
  expect((await update("gone")).details.error).toBe("Unknown scheduled task: gone");
  expect(above).toBe("Not stopped. Press Stop again.");

  await owner.createScheduledTask(input);
  expect(above).toBe("This thread already has a scheduled task.");
  await owner.updateScheduledTask(taskId!, { title: "Ping" });
  expect(above).toBeUndefined();
});
