import type { TimelineTranscriptItem } from "../../../contracts/timeline-types";
import { surfaceOf } from "../../../contracts/tool-surface";

export function countSurfaces(timeline: readonly TimelineTranscriptItem[]) {
  const counts = { shell: 0, screen: 0 };
  for (const item of timeline) {
    if (item.kind !== "tool") continue;
    const surface = surfaceOf(item.toolName);
    if (surface !== "chat") counts[surface] += 1;
  }
  return counts;
}
