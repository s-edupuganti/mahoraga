import { useMemo } from "react";
import {
  effectivePermissionLevel,
  type DesktopAppState,
  type SessionRecord,
} from "../../../../contracts/desktop-state";
import type { TurnChangeSummary } from "../../../../contracts/review";
import type { TimelineTranscriptItem } from "../../../../contracts/timeline-types";
import { buildDisplayTimelineItems } from "../timeline-turns";
import { activeStepWord } from "../working-words";

/** What the open thread shows: its transcript, with the working line while it runs. */
export function useTimelineRows(
  transcript: readonly TimelineTranscriptItem[],
  session: SessionRecord | undefined,
  turnChanges: readonly TurnChangeSummary[],
  state: DesktopAppState | null,
) {
  const running = session?.status === "running";
  const runningSince = running ? session.runningSince : undefined;
  const level = state ? effectivePermissionLevel(state) : undefined;
  return useMemo(
    () =>
      buildDisplayTimelineItems(transcript, {
        lastTurnRunning: running,
        runningSince,
        stepWord: running ? activeStepWord(transcript, level) : undefined,
        turnChanges,
      }),
    [transcript, running, runningSince, level, turnChanges],
  );
}
