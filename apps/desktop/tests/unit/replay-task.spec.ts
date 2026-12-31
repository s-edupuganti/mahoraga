import { expect, test } from "@playwright/test";
import { freefallToolName } from "../../contracts/screen-tools";
import { replayGuard } from "../../electron/mahoraga/screen-replay";

const text = "Click Apply";
const start = { task_id: 1, title: text, origin: "model", notes: [], state: "active" };
const done = { ...start, notes: ["Finished"], state: "done", outcome: "completed" };

function call(tool: string, input: Record<string, unknown>, parentToolCallId?: string) {
  return {
    type: "tool_call" as const,
    toolName: freefallToolName(tool),
    input,
    toolCallId: tool,
    parentToolCallId,
  };
}

function result(issued: ReturnType<typeof call>, json: string) {
  const content = [{ type: "text" as const, text: json }];
  return {
    ...issued,
    type: "tool_result" as const,
    content,
    structuredContent: { content },
    details: { server: "freefall", tool: "freefall_" + issued.toolCallId },
    isError: false,
  };
}

const task = () => call("run_task", { text });
const poll = (id = 1) => call("task_status", { id });
const act = (...lines: string[]) => call("act", { lines });
const point = () => call("point", { instruction: text });

function pending() {
  const guard = replayGuard();
  const issue = (step: ReturnType<typeof call>, body: object) => {
    guard.dispatched(step);
    guard.received(result(step, JSON.stringify(body)));
  };
  const held = (step = task()) => Boolean(guard.check(undefined, step)?.reason);
  return { ...guard, issue, held };
}

test("an unresolved task overlaps every input but never blocks observation, Stop or release", () => {
  for (const step of [point(), act("click 10 20"), act("point 'Click Apply'"), act("press tab")]) {
    const a = pending();
    a.dispatched(step);
    expect(a.held()).toBe(true);
    const b = pending();
    b.issue(task(), start);
    expect(b.held(step)).toBe(true);
    for (const read of ["observe", "stop", "task_status", "tasks"]) {
      const other = call(read, {});
      expect(b.held(other)).toBe(false);
      b.issue(other, done);
    }
    expect(b.held(act("release all", "point #3"))).toBe(false);
    expect(b.held(step)).toBe(true);
  }
});

test("only a single acknowledged task can be settled by a later matching poll", () => {
  for (const job of [
    {},
    { task_id: 1 },
    { ...start, list: [1, 2] },
    { ...start, title: "other" },
    { ...start, origin: "user" },
    { ...start, state: "done" },
    { ...start, outcome: "completed" },
  ]) {
    const g = pending();
    g.issue(task(), job);
    g.issue(poll(), done);
    expect(g.held(), JSON.stringify(job)).toBe(true);
  }
  for (const status of [
    { ...done, task_id: 2 },
    { ...done, title: "other" },
    { ...done, state: "active" },
    { ...done, outcome: "needs_input" },
    { ...done, outcome: "stopped" },
    { ...done, notes: null },
    { ...done, origin: "user" },
    { ...done, error: "stale" },
  ]) {
    const g = pending();
    g.issue(task(), start);
    g.issue(poll(), status);
    expect(g.held(), JSON.stringify(status)).toBe(true);
  }
});

test("mismatched or ambiguous raw start and poll receipts never release input", () => {
  for (const first of [true, false]) {
    const json = JSON.stringify(first ? start : done);
    const step = first ? task() : poll();
    const valid = result(step, json);
    for (const [reason, reply] of Object.entries({
      wrapper: { ...valid, toolName: "screen_task" },
      error: { ...valid, isError: true },
      details: { ...valid, details: { ...valid.details, server: "other" } },
      parent: { ...valid, parentToolCallId: "other" },
      id: { ...valid, toolCallId: "other" },
      extra: { ...valid, content: [...valid.content, ...valid.content] },
      duplicate: result(step, '{"task_id":2,' + json.slice(1)),
      conflict: { ...valid, structuredContent: { content: [] } },
      missing: { ...valid, structuredContent: undefined },
      changed: valid,
    })) {
      const g = pending();
      if (!first) g.issue(task(), start);
      g.dispatched(step);
      if (reason === "changed") step.input.id = 2;
      g.received(reply);
      if (first) g.issue(poll(), done);
      expect(g.held(), reason).toBe(true);
    }
  }
});

test("stale or unrelated polls cannot settle a job", () => {
  for (const phase of [
    "before",
    "superseded",
    "different parent",
    "different id",
    "different object",
  ]) {
    const g = pending();
    const read =
      phase === "different parent"
        ? call("task_status", { id: 1 }, "other")
        : poll(phase === "different id" ? 2 : 1);
    if (phase === "before") g.dispatched(read);
    g.issue(task(), start);
    if (phase !== "before") g.dispatched(read);
    if (phase === "superseded") g.issue(poll(), { ...start, outcome: null });
    g.received(result(phase === "different object" ? poll() : read, JSON.stringify(done)));
    expect(g.held(), phase).toBe(true);
  }
});

test("even with reused Pi IDs each task needs its own acknowledgement and completion", () => {
  for (const second of ["distinct", "collision", "missing", "pointer"]) {
    const g = pending();
    g.issue(task(), start);
    if (second === "pointer") g.dispatched(point());
    else if (second === "missing") g.dispatched(task());
    else g.issue(task(), { ...start, task_id: second === "distinct" ? 2 : 1 });
    const check = poll();
    g.dispatched(check);
    const reply = result(check, JSON.stringify(done));
    g.received(reply);
    g.received(reply);
    expect(g.held()).toBe(true);
    g.issue(poll(2), { ...done, task_id: 2 });
    expect(g.held()).toBe(second !== "distinct");
  }
});

test("only an acknowledged active poll permits polling again for completion", () => {
  for (const phase of ["lost", "wrong title", "stopped", "active", "wrong owner"]) {
    const g = pending();
    g.issue(task(), start);
    if (phase === "lost") g.dispatched(poll());
    if (phase === "wrong title") g.issue(poll(), { ...done, title: "unrelated" });
    if (phase === "stopped") g.issue(poll(), { ...done, state: "stopped", outcome: "stopped" });
    if (phase === "active") g.issue(poll(), { ...start, outcome: null });
    if (phase === "wrong owner") {
      const check = poll();
      g.dispatched(check);
      const reply = result(check, JSON.stringify(done));
      g.received({ ...reply, details: { ...reply.details, server: "other" } });
    }
    g.issue(poll(), done);
    expect.soft(g.held(), phase).toBe(phase !== "active");
  }
});

test("a status after the observed mode was lost or replaced cannot release input", () => {
  for (const next of [undefined, "guide"] as const) {
    const g = pending();
    const job = task();
    g.dispatched(job, "drive");
    g.received(result(job, JSON.stringify(start)), "drive");
    const read = poll();
    g.dispatched(read, next);
    g.received(result(read, JSON.stringify(done)), next);
    expect.soft(g.held()).toBe(true);

    const explicit = pending();
    const named = call("run_task", { text, mode: "drive" });
    explicit.dispatched(named, "guide");
    explicit.received(result(named, JSON.stringify(start)));
    explicit.dispatched(read, next);
    explicit.received(result(read, JSON.stringify(done)), next);
    expect.soft(explicit.held()).toBe(true);
  }
});

test("an explicit task can finish polling before the next matching look", () => {
  const g = pending();
  const job = call("run_task", { text, mode: "drive" });
  g.dispatched(job, "guide");
  g.received(result(job, JSON.stringify(start)));
  g.issue(poll(), { ...start, outcome: null });
  g.issue(poll(), done);
  const next = act("click 10 20");
  expect(g.held(next)).toBe(true);
  expect(g.check(undefined, next, "guide")?.reason).toContain("repeat");
  expect(g.check(undefined, next, "drive")?.reason).toBeUndefined();
});
