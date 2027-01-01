import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { DesktopAppState } from "../../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import type { TurnChangeSummary } from "../../../../contracts/review";
import type { TimelineTranscriptItem } from "../../../../contracts/timeline-types";
import { isWithoutGit } from "../../../lib/without-git";
import type { useWorkbench } from "../../workbench/use-workbench";
import { isWrittenFiles, writtenFiles } from "../written-files";

const NO_TURNS: readonly TurnChangeSummary[] = [];

/**
 * The files each captured turn of the selected thread changed. Captures finish when a run
 * settles, so the list is read when the thread opens (running or not) and again when a run
 * starts or stops; the open turn of a running thread is never listed.
 *
 * Nothing is captured in a folder without Git. There the turn lists what the agent's own tools
 * say they wrote.
 */
export function useTurnChanges({
  api,
  target,
  running,
  transcript,
  snapshot,
  workbench,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly target: SessionRef | null;
  readonly running: boolean;
  readonly transcript: readonly TimelineTranscriptItem[];
  readonly snapshot: DesktopAppState | null;
  readonly workbench: Pick<ReturnType<typeof useWorkbench>, "setChanges" | "openTool" | "showFile">;
}) {
  const [loaded, setLoaded] = useState<{
    readonly target: SessionRef;
    readonly turns: readonly TurnChangeSummary[];
  } | null>(null);
  const workbenchRef = useRef(workbench);
  workbenchRef.current = workbench;

  useEffect(() => {
    if (!api || !target) return;
    let current = true;
    void api.getTurnChanges({ target }).then(
      (result) => {
        if (current && result.state === "available") setLoaded({ target, turns: result.turns });
      },
      () => undefined, // The timeline stays usable without cards; the Changes panel reports errors.
    );
    return () => {
      current = false;
    };
  }, [api, target, running]);

  const openTurnChange = useCallback((turn: TurnChangeSummary, path: string) => {
    if (isWrittenFiles(turn)) {
      workbenchRef.current.showFile({ workspaceId: turn.checkoutId, path });
      return;
    }
    workbenchRef.current.setChanges({
      workspaceId: turn.checkoutId,
      selectedPath: path,
      scope: { kind: "turn", checkpointId: turn.checkpointId },
    });
    workbenchRef.current.openTool({ kind: "changes" });
  }, []);

  const captured = loaded && target && sameTarget(loaded.target, target) ? loaded.turns : NO_TURNS;
  const id = target?.workspaceId;
  const withoutGit = id !== undefined && isWithoutGit(snapshot, id);
  const path = snapshot?.workspaces.find((workspace) => workspace.id === id)?.path;
  const turns = useMemo(() => {
    if (!withoutGit || !path) return captured;
    // A folder can have had Git before, or have it since a moment ago.
    const known = new Set(captured.flatMap(({ entryIds }) => entryIds));
    const written = writtenFiles(transcript, { id, path }, running).filter(
      ({ entryIds }) => !entryIds.some((entryId) => known.has(entryId)),
    );
    return [...captured, ...written];
  }, [captured, id, path, running, transcript, withoutGit]);

  return { turns, openTurnChange, canCompare: !withoutGit };
}

function sameTarget(left: SessionRef, right: SessionRef): boolean {
  return left.workspaceId === right.workspaceId && left.sessionId === right.sessionId;
}
