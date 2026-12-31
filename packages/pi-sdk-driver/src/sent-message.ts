import { readFileSync } from "node:fs";
import type {
  AgentSession,
  ExtensionFactory,
  PromptOptions,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { MessageSentError } from "@pi-gui/session-driver";

/** The managers of sessions whose model was asked since their newest message was started. */
const asked = new WeakSet<object>();

/** Pi fires `context` right before each request, once it has saved the message. */
export const sentMessageExtension: ExtensionFactory = (pi) => {
  pi.on("context", (_event, { sessionManager }) => {
    asked.add(sessionManager);
  });
};

/**
 * Prompts an idle session with one message. Pi can fail while it saves the message, before it asks
 * the model, or while it saves the answer, and says no more than the error. Here a message that is in
 * the thread fails with `MessageSentError`. With any other error it was not sent, and Pi no longer
 * has it either, so it can be sent again. The caller lets no other message start before this ends.
 */
export async function sendOnce(
  session: AgentSession,
  text: string,
  options: PromptOptions,
  onStarted: () => void,
): Promise<void> {
  const { sessionManager } = session;
  let started: { readonly after: string | null } | undefined;
  let failure: { readonly error: unknown } | undefined;
  try {
    await session.prompt(text, {
      ...options,
      preflightResult: (disposition) => {
        if (disposition !== "started") return;
        // Pi has the turn for this message alone from here on. What was seen before is not about it.
        asked.delete(sessionManager);
        started = { after: sessionManager.getLeafId() };
        onStarted();
      },
    });
  } catch (error) {
    failure = { error };
  }
  const message = started && messageAfter(sessionManager, started.after);
  const isSent = () =>
    started !== undefined &&
    (asked.has(sessionManager) || (message !== undefined && isSaved(sessionManager, message)));
  // Something else, such as a compaction, can be using the thread, and give the message to the model.
  if (message && !isSent()) await session.waitForIdle();
  if (isSent()) {
    if (failure) throw new MessageSentError(failure.error);
    return;
  }
  if (message) {
    const { errorMessage } = session.agent.state;
    await takeBack(session, message);
    // If it could still save its own note about the failure, Pi ends the run without an error.
    failure ??= {
      error: new Error(errorMessage ?? "The message could not be saved, so it was not sent."),
    };
  }
  if (failure) throw failure.error;
}

/** Pi keeps a message that it could not save, and would send it along with the next one. */
async function takeBack(session: AgentSession, message: string): Promise<void> {
  const { sessionManager } = session;
  const parent = sessionManager.getEntry(message)?.parentId ?? null;
  await session.navigateTree(message).catch((error: unknown) => {
    console.warn("[pi-sdk-driver] Pi could not leave a message that was not sent:", error);
  });
  // An extension can forbid that, but this is no choice of a person that it could be about.
  if (sessionManager.getBranch().some(({ id }) => id === message)) {
    goTo(sessionManager, parent);
    session.agent.state.messages = sessionManager.buildSessionProjection().messages;
  }
  endHere(sessionManager);
}

function goTo(manager: SessionManager, entry: string | null): void {
  if (entry === null) manager.resetLeaf();
  else manager.branch(entry);
}

/**
 * A thread is opened again at its last line, and the message that was taken back can have left some:
 * Pi's note about the failure, or what is saved again later. This line comes after them.
 */
function endHere(manager: SessionManager): void {
  const here = manager.getLeafId();
  try {
    manager.appendCustomEntry("pi-gui-message-not-sent");
  } catch {
    // It is not in the file either, so the next message must not follow it.
    goTo(manager, here);
  }
}

/** The first message of a person that came after an entry. */
function messageAfter(manager: SessionManager, before: string | null): string | undefined {
  const branch = manager.getBranch();
  const from = before === null ? 0 : branch.findIndex(({ id }) => id === before) + 1;
  if (before !== null && from === 0) return undefined;
  return branch
    .slice(from)
    .find((entry) => entry.type === "message" && entry.message.role === "user")?.id;
}

function isSaved(manager: SessionManager, id: string): boolean {
  const file = manager.getSessionFile();
  if (!file) return false;
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .some(
        (line) => line.includes(id) && (JSON.parse(line) as { readonly id?: unknown }).id === id,
      );
  } catch {
    // The file is not there yet, or the line is only half written.
    return false;
  }
}
