import { Fragment, useEffect, useRef } from "react";
import { effectivePermissionLevel, type SessionRecord } from "../../../contracts/desktop-state";
import type { TimelineTranscriptItem } from "../../../contracts/timeline-types";
import { RunningLabel } from "../conversation/running-label";
import { activeStepWord } from "../conversation/working-words";
import type { PermissionLevelState } from "../settings/permission-level-picker";
import { countSurfaces } from "./count-surfaces";
import { ThreadActionsMenu } from "./thread-actions";
import type { ThreadAction } from "./thread-actions";
import type { ThreadMenuState } from "./hooks/use-thread-actions";
import { formatRelativeTime } from "../../lib/string-utils";

interface ChatHeaderActionsProps {
  readonly session: SessionRecord;
  readonly timeline: readonly TimelineTranscriptItem[];
  readonly levelState: PermissionLevelState;
  readonly threadMenu: ThreadMenuState;
  readonly actions: readonly ThreadAction[] | undefined;
}

/**
 * The status text and actions button the topbar shows for an open thread. The
 * menu list itself comes from the shared thread actions, so every surface
 * offers the same set.
 */
export function ChatHeaderActions({
  session,
  timeline,
  levelState,
  threadMenu,
  actions,
}: ChatHeaderActionsProps) {
  const counts = countSurfaces(timeline);
  const steps = (["shell", "screen"] as const).filter((surface) => counts[surface] > 0);
  const menuOpen =
    threadMenu.openMenu?.surface === "header" && threadMenu.openMenu.sessionId === session.id;
  const closeHeaderMenuRef = useRef(threadMenu.closeHeaderMenu);
  closeHeaderMenuRef.current = threadMenu.closeHeaderMenu;
  useEffect(() => {
    closeHeaderMenuRef.current(session.id);
  }, [session.id]);
  useEffect(() => () => closeHeaderMenuRef.current(), []);
  return (
    <>
      {steps.length > 0 ? (
        <div className="chat-header__surface-counts" data-testid="thread-surface-counts">
          {steps.map((surface, index) => (
            <Fragment key={surface}>
              {index > 0 ? " · " : null}
              <span data-surface={surface}>
                {surface} {counts[surface]}
              </span>
            </Fragment>
          ))}
        </div>
      ) : null}
      <div className="chat-header__status">
        {session.status === "running" ? (
          <RunningLabel
            startedAt={session.runningSince}
            stepWord={activeStepWord(timeline, effectivePermissionLevel(levelState))}
          />
        ) : (
          formatRelativeTime(session.updatedAt)
        )}
      </div>
      <div className="chat-header__menu-wrap" ref={menuOpen ? threadMenu.menuWrapRef : undefined}>
        <button
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label="Thread actions"
          className="icon-button"
          data-testid="thread-header-menu"
          type="button"
          onClick={() => threadMenu.toggleHeaderMenu(session.id)}
        >
          …
        </button>
        {menuOpen && actions ? (
          <ThreadActionsMenu actions={actions} className="chat-header__menu" />
        ) : null}
      </div>
    </>
  );
}
