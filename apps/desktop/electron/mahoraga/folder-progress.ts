interface FolderIdentity {
  /** Scoped to the current connection to the selected controller. */
  readonly sessionId: string;
  readonly requestId: string;
  readonly commandId: string;
  readonly confirmationId: string;
}

export interface FolderConfirmation extends FolderIdentity {
  readonly startedAtMs: number;
  /** Fixed server deadline expressed on the same monotonic clock as local receipt times. */
  readonly deadlineMs: number;
}

export interface FolderUpdate extends FolderIdentity {
  readonly receivedAtMs: number;
  readonly kind:
    | "displayed"
    | "hovered"
    | "unavailable"
    | "declined"
    | "expired"
    | "interrupted"
    | "stopped"
    | "disconnected"
    | "lost"
    | "dispatched";
}

const guidance = {
  preparing: "Checking the folder in TextEdit. Wait for Freefall’s prompt.",
  displayed: "Check the folder in TextEdit, then answer Freefall’s prompt.",
  unavailable:
    "Freefall couldn’t show the prompt. Bring Freefall into view and check the Save panel.",
  declined: "Folder selection was declined. Check the Save panel before starting a new request.",
  expired: "The folder prompt expired. Check the Save panel before starting a new request.",
  interrupted: "Folder selection stopped. Check the active document and folder.",
  uncertain: "The folder may have changed. Inspect the Save panel before doing anything else.",
  checking: "Checking the selected folder and filename. Wait for verification.",
};

function view(status: keyof typeof guidance) {
  return { status, text: guidance[status] } as const;
}

/**
 * Read-only progress for either Pi route. Supply the active confirmation's history
 * in local receipt order and refresh at its deadline even when no updates arrive.
 * Only Freefall's native prompt can accept a decision. Return never proves Save.
 */
export function folderProgress(
  active: FolderConfirmation | undefined,
  updates: readonly FolderUpdate[],
  nowMs: number,
) {
  if (
    !active ||
    ![active.sessionId, active.requestId, active.commandId, active.confirmationId].every(
      (id) => typeof id === "string" && id.trim(),
    ) ||
    !Number.isFinite(active.startedAtMs) ||
    !Number.isFinite(active.deadlineMs) ||
    !Number.isFinite(nowMs) ||
    nowMs < active.startedAtMs
  )
    return;

  let displayed = false;
  let dispatched = false;
  let last = active.startedAtMs;
  for (const update of updates) {
    if (
      update.sessionId !== active.sessionId ||
      update.requestId !== active.requestId ||
      update.commandId !== active.commandId ||
      update.confirmationId !== active.confirmationId ||
      !Number.isFinite(update.receivedAtMs) ||
      update.receivedAtMs < last ||
      update.receivedAtMs > nowMs
    )
      continue;
    last = update.receivedAtMs;
    if (!dispatched && last >= active.deadlineMs) return view("expired");
    if (update.kind === "stopped" || update.kind === "interrupted") return view("interrupted");
    if (update.kind === "disconnected" || update.kind === "lost") return view("uncertain");
    // A dispatched Return ends the prompt. A duplicate cannot reopen it.
    if (dispatched) continue;
    switch (update.kind) {
      case "displayed":
        displayed = true;
        break;
      case "hovered":
        break;
      case "unavailable":
        return view(displayed ? "interrupted" : "unavailable");
      case "declined":
        return view(displayed ? "declined" : "uncertain");
      case "expired":
        return view("expired");
      case "dispatched":
        if (!displayed) return view("uncertain");
        dispatched = true;
        break;
    }
  }
  if (dispatched) return view("checking");
  if (nowMs >= active.deadlineMs) return view("expired");
  return view(displayed ? "displayed" : "preparing");
}
