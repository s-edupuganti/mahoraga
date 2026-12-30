import { SCREEN_WORK, screenToolName } from "./screen-tools";

type Call = {
  readonly callId: string;
  readonly toolName: string;
  readonly parentCallId?: string | undefined;
  readonly output?: unknown;
};

/** Pi saves all the worker's calls as siblings. Only its own complete record can join them. */
function workerSteps<T extends Call>(output: unknown, children: T[]): T[][] | undefined {
  if (!output || typeof output !== "object" || !("details" in output)) return;
  const { details } = output;
  if (!details || typeof details !== "object" || !("screenWorkCalls" in details)) return;
  const ids = details.screenWorkCalls;
  if (
    !Array.isArray(ids) ||
    ids.length > children.length ||
    new Set(children.map((child) => child.callId)).size !== children.length
  )
    return;
  const steps: T[][] = [];
  let next = 0;
  for (const group of ids) {
    // One look, or an action with up to two checks. Never guess from adjacent rows.
    if (!Array.isArray(group) || !group.length || group.length > 3) return;
    const step: T[] = [];
    for (const id of group) {
      const child = children[next++];
      if (!child || typeof id !== "string" || !id.trim() || id !== child.callId) return;
      const tool = screenToolName(child.toolName);
      if (tool !== "act" && tool !== "observe") return;
      if (group.length > 1 && tool !== (step.length ? "observe" : "act")) return;
      step.push(child);
    }
    steps.push(step);
  }
  return next === children.length ? steps : undefined;
}

/** The header and the run log count the same steps, without replacing any evidence rows. */
export function groupScreenSteps<T extends Call>(calls: readonly T[]): T[][] {
  const work = new Map<string, { output: unknown; children: T[] }>();
  for (const call of calls) {
    if (call.toolName !== SCREEN_WORK || !call.callId) continue;
    work.set(call.callId, {
      output: work.has(call.callId) ? undefined : call.output,
      children: [],
    });
  }
  const steps: T[][] = [];
  for (const call of calls) {
    if (call.toolName === SCREEN_WORK) continue;
    const parent = call.parentCallId && work.get(call.parentCallId);
    if (parent) parent.children.push(call);
    else steps.push([call]);
  }
  for (const { output, children } of work.values()) {
    const grouped = workerSteps(output, children);
    if (grouped) {
      for (const step of grouped) steps.push(step);
    } else {
      for (const child of children) steps.push([child]);
    }
  }
  return steps;
}
