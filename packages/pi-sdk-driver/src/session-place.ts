import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { AgentSession, SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { viewSession } from "./session-history.js";
import { hasUnsavedEntries } from "./session-saving.js";

/**
 * Where a thread is in its history. Pi keeps that in memory only, and whoever opens the file goes on
 * from its last entry. So whenever a thread is put at another place, an entry there ends the file.
 */

/** Goes to another entry of an open thread, as Pi's own tree does, and ends the file there. */
export async function moveTo(
  session: AgentSession,
  target: string,
  options?: Parameters<AgentSession["navigateTree"]>[1],
): ReturnType<AgentSession["navigateTree"]> {
  const { sessionManager } = session;
  const before = sessionManager.getLeafId();
  try {
    return await session.navigateTree(target, options);
  } catch (error) {
    // Pi goes there before it saves a summary or a label. When that fails, the model has what it had.
    const last = sessionManager.getLeafEntry();
    if (last && last.id !== before && (last.type === "branch_summary" || last.type === "label")) {
      goTo(sessionManager, before);
    }
    throw error;
  } finally {
    endHere(sessionManager);
  }
}

export function goTo(manager: SessionManager, entry: string | null): void {
  if (entry === null) manager.resetLeaf();
  else manager.branch(entry);
}

/** Makes the place where an open thread is the end of its file, if something else came last. */
export function endHere(manager: SessionManager): void {
  const here = manager.getLeafId();
  if ((manager.getEntries().at(-1)?.id ?? null) === here) return;
  try {
    manager.appendCustomEntry("pi-gui-goes-on-here");
  } catch {
    // It waits to be saved with what comes next, which must not follow an entry that is not there.
    goTo(manager, here);
  }
}

/**
 * The thread as its file has it, if another program added something to it that the open one does not
 * have. That holds only for a file that says it is this thread's: another one can have been put in
 * its place.
 */
export function addedElsewhere({
  isStreaming,
  sessionManager,
}: AgentSession): SessionManager | undefined {
  const file = sessionManager.getSessionFile();
  // Until an answer is whole, and while something waits to be saved, the file tells less.
  if (!file || isStreaming || hasUnsavedEntries(sessionManager)) return undefined;
  let saved: SessionManager;
  try {
    saved = viewSession(file);
  } catch {
    // It is gone or cannot be read, and the session still has it all.
    return undefined;
  }
  if (saved.getSessionId() !== sessionManager.getSessionId()) return undefined;
  return saved.getEntries().some(({ id }) => !sessionManager.getEntry(id)) ? saved : undefined;
}

/**
 * What is shown of an open thread: what its session has, for that is what the model knows. All that
 * this app adds or goes to ends the file. So if the file ends with an entry that the session does not
 * have, another program went on with the thread, and the file is shown.
 */
export function shownSession(session: AgentSession): SessionManager {
  const saved = addedElsewhere(session);
  return saved && !isHere(session, saved) ? saved : session.sessionManager;
}

/** Whether the file still ends where this app left the thread, whatever else was added to it. */
function isHere({ sessionManager }: AgentSession, saved: SessionManager): boolean {
  const last = saved.getLeafId();
  return last === null || sessionManager.getEntry(last) !== undefined;
}

/** How long the file is, if it ends within a line: someone is writing it, or was stopped there. */
export function halfWritten(file: string): number | undefined {
  let handle: number;
  try {
    handle = openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const { size } = fstatSync(handle);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(handle, last, 0, 1, size - 1) === 1 && last.toString() !== "\n"
      ? size
      : undefined;
  } finally {
    closeSync(handle);
  }
}

const NO_ANSWER =
  "Another program went on with this chat and has no answer yet, so nothing was sent. It may still be working. Wait until it is done, or send this again to go on anyway.";
const ELSEWHERE =
  "Another program went on with this chat from an earlier place, so nothing was sent. The chat is shown as it is now. What came last here is still in its history: type /tree to go back to it. Send this again to go on from what is shown.";
const ASIDE =
  "Another program added something to this chat while it also went on here. That is on a branch of its own: type /tree to see it.";

/**
 * What a person has to know about what another program added. `first` before anything is sent from
 * there. `seen` is the end of what was shown of that already.
 */
export function newsOf(
  session: AgentSession,
  saved: SessionManager,
  seen: string | undefined,
): { readonly first?: string; readonly aside?: string } {
  if (isHere(session, saved)) return { aside: ASIDE };
  const branch = saved.getBranch();
  if (isUnanswered(branch)) return { first: NO_ANSWER };
  const ids = new Set(branch.map(({ id }) => id));
  const isLeft = session.sessionManager
    .getBranch()
    .some((entry) => isTold(entry) && !ids.has(entry.id));
  return isLeft && !(seen && ids.has(seen)) ? { first: ELSEWHERE } : {};
}

/** Whether this is a part of the conversation, unlike a title or Pi's own instructions. */
const isTold = (entry: SessionEntry) =>
  entry.type === "message"
    ? entry.message.role !== "system"
    : entry.type === "custom_message" ||
      entry.type === "compaction" ||
      entry.type === "branch_summary";

/** Whether a run goes on at this end of a thread, or was broken off. Nothing tells which. */
function isUnanswered(branch: readonly SessionEntry[]): boolean {
  // Pi leaves a failed reply behind when it is about to ask again.
  const left = new Set(
    branch.flatMap((entry) =>
      entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [],
    ),
  );
  const last = branch
    .filter((entry) => isTold(entry) && entry.type !== "custom_message" && !left.has(entry.id))
    .at(-1);
  if (last?.type !== "message") return false;
  const { message } = last;
  return (
    message.role === "user" ||
    message.role === "toolResult" ||
    (message.role === "assistant" && message.stopReason === "toolUse")
  );
}

/**
 * Ends a session whose thread `next` has by now. Its extensions can still save and change something as
 * they end. All of that belongs to where the thread goes on: at its own place it would end the file
 * there.
 */
export async function endFor(
  next: AgentSession,
  session: AgentSession,
  end: () => Promise<void>,
): Promise<void> {
  const { sessionManager } = next;
  Object.assign(session, { sessionManager });
  try {
    await end();
  } finally {
    const { model, thinkingLevel } = sessionManager.buildSessionContext();
    const chosen = model && next.modelRuntime.getModel(model.provider, model.modelId);
    if (chosen) next.agent.state.model = chosen;
    next.agent.state.thinkingLevel = thinkingLevel as AgentSession["thinkingLevel"];
    next.refreshContext();
  }
}
