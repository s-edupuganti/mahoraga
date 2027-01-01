import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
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
 * What is shown of an open thread: what its session has, for that is what the model knows. All that
 * this app adds or goes to ends the file. So if the file ends with an entry that the session does not
 * have, another program went on with the thread, and the file is shown. That holds only for a file
 * that says it is this thread's: another one can have been put in its place.
 */
export function shownSession({ isStreaming, sessionManager }: AgentSession): SessionManager {
  const file = sessionManager.getSessionFile();
  // Until an answer is whole, and while something waits to be saved, the file tells less.
  if (!file || isStreaming || hasUnsavedEntries(sessionManager)) return sessionManager;
  let saved: SessionManager;
  try {
    saved = viewSession(file);
  } catch {
    // It is gone or cannot be read, and the session still has it all.
    return sessionManager;
  }
  if (saved.getSessionId() !== sessionManager.getSessionId()) return sessionManager;
  const last = saved.getLeafId();
  return last === null || sessionManager.getEntry(last) ? sessionManager : saved;
}
