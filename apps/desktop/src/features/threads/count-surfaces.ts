import { wasHeldBack } from "../../../contracts/held-step";
import { freefallStepOf } from "../../../contracts/screen-outcome";
import { isFastScreenTool } from "../../../contracts/screen-tools";
import { groupScreenSteps } from "../../../contracts/screen-work-steps";
import type { TimelineToolCall, TimelineTranscriptItem } from "../../../contracts/timeline-types";
import { surfaceOf } from "../../../contracts/tool-surface";

function held(item: TimelineToolCall) {
  const step = freefallStepOf(item);
  return step.status === "error" && wasHeldBack(step.output);
}

export function countSurfaces(timeline: readonly TimelineTranscriptItem[]) {
  const counts = { shell: 0, screen: 0 };
  const calls: TimelineToolCall[] = [];
  // A fast tool in this thread owns its evidence rows, even if a child arrived first.
  const batches = new Map<string, { step: TimelineToolCall; childRan?: boolean }>();
  for (const item of timeline) {
    if (item.kind === "tool" && isFastScreenTool(item.toolName)) {
      batches.set(item.callId, { step: item });
    }
  }
  for (const item of timeline) {
    if (item.kind !== "tool") continue;
    const surface = surfaceOf(item.toolName);
    if (surface === "shell") counts.shell += 1;
    if (surface !== "screen" || isFastScreenTool(item.toolName)) continue;

    const parent = item.parentCallId === undefined ? undefined : batches.get(item.parentCallId);
    if (parent) parent.childRan ||= !held(item);
    else calls.push(item);
  }
  for (const group of groupScreenSteps(calls)) {
    if (group.some((item) => !held(item))) counts.screen += 1;
  }
  for (const { step, childRan } of batches.values()) {
    // Reopened script calls can lose the wrapper's output but retain a held child.
    if (childRan !== false && !held(step)) counts.screen += 1;
  }
  return counts;
}
