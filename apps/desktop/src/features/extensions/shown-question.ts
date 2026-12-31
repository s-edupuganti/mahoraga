import type {
  SessionExtensionDialogRecord,
  SessionExtensionUiStateRecord,
} from "../../../contracts/desktop-state";

/** What a window shows of the questions of the thread that it has open. */
export interface ShownQuestion {
  readonly dialog?: SessionExtensionDialogRecord | undefined;
  readonly hasEnded: boolean;
  /** Whether it was drawn while the window could be seen. */
  readonly wasSeen: boolean;
  /** Whether the person said no to it or closed it, so that its end is no news to them. */
  readonly isClosed: boolean;
  /** The last question that the window has heard to have ended. */
  readonly lastEnded: string | undefined;
}

/**
 * What to show after this news. The app knows which questions wait and which have ended, but only
 * the window knows what was on its screen, so that is decided here. A question that ended there
 * stays, to say so, until it is closed. One that nobody could see never covers one that waits.
 */
export function nextQuestion(
  before: ShownQuestion | undefined,
  ui: Pick<SessionExtensionUiStateRecord, "pendingDialogs" | "endedDialogs"> | undefined,
): ShownQuestion {
  const { pendingDialogs = [], endedDialogs = [] } = ui ?? {};
  const news = endedDialogs.at(-1);
  const lastEnded = news?.requestId;
  const shown = before?.dialog;
  const isShown = ({ requestId }: { readonly requestId: string }) => requestId === shown?.requestId;

  if (before && shown) {
    if (pendingDialogs.some(isShown)) return update(before, { lastEnded });
    const hasEnded = !before.isClosed && (before.hasEnded || endedDialogs.some(isShown));
    if (hasEnded && (before.wasSeen || pendingDialogs.length === 0))
      return update(before, { hasEnded, lastEnded });
  }
  const fresh = { wasSeen: false, isClosed: false, lastEnded };
  if (pendingDialogs[0]) return { ...fresh, dialog: pendingDialogs[0], hasEnded: false };
  // It was over before it could be drawn. In a thread that was not open then, it is no news.
  if (before && news && lastEnded !== before.lastEnded && !isShown(news))
    return { ...fresh, dialog: { ...news, kind: "confirm", message: "" }, hasEnded: true };
  return before && !shown ? update(before, { lastEnded }) : { ...fresh, hasEnded: false };
}

/** The same object as long as nothing changes, so that the window is not drawn again. */
function update(before: ShownQuestion, changes: Partial<ShownQuestion>): ShownQuestion {
  const after = { ...before, ...changes };
  return after.hasEnded === before.hasEnded && after.lastEnded === before.lastEnded
    ? before
    : after;
}
