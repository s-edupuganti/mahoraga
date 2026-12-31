import { readFileSync } from "node:fs";
import type {
  AgentSession,
  ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { MessageSentError } from "@pi-gui/session-driver";

/** The managers of sessions whose model was asked since their newest message was sent. */
const asked = new WeakSet<object>();

/** Pi fires `context` right before each request, once it has saved the message. */
export const sentMessageExtension: ExtensionFactory = (pi) => {
  pi.on("context", (_event, { sessionManager }) => {
    asked.add(sessionManager);
  });
};

/**
 * Runs `prompt`, which sends one message to an idle session. Pi can fail while it saves the message,
 * before it asks the model, or while it saves the answer, and says no more than the error. Here a
 * message that is in the thread fails with `MessageSentError`. With any other error it was not sent,
 * and Pi no longer has it either, so it can be sent again.
 */
export async function sendOnce(session: AgentSession, prompt: () => Promise<void>): Promise<void> {
  const { sessionManager } = session;
  const before = sessionManager.getBranch().at(-1)?.id;
  asked.delete(sessionManager);
  let failure: { readonly error: unknown } | undefined;
  try {
    await prompt();
  } catch (error) {
    failure = { error };
  }
  const message = messageAfter(sessionManager, before);
  if (asked.has(sessionManager) || (message && isSaved(sessionManager, message))) {
    if (failure) throw new MessageSentError(failure.error);
    return;
  }
  if (message) {
    const { errorMessage } = session.agent.state;
    // Pi keeps a message that it could not save, and would send it along with the next one.
    await session.navigateTree(message);
    endHere(sessionManager);
    // If it could still save its own note about the failure, Pi ends the run without an error.
    failure ??= {
      error: new Error(errorMessage ?? "The message could not be saved, so it was not sent."),
    };
  }
  if (failure) throw failure.error;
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
    if (here === null) manager.resetLeaf();
    else manager.branch(here);
  }
}

/** The first message of a person that came after an entry. */
function messageAfter(manager: SessionManager, before: string | undefined): string | undefined {
  const branch = manager.getBranch();
  const from = before === undefined ? 0 : branch.findIndex(({ id }) => id === before) + 1;
  if (before !== undefined && from === 0) return undefined;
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
