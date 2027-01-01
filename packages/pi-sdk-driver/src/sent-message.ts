import { readFileSync } from "node:fs";
import type {
  AgentSession,
  ExtensionFactory,
  PromptOptions,
  SessionManager,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { MessageSentError } from "@pi-gui/session-driver";
import { takeNameBack } from "./session-queue-file.js";
import { failureId, plainSendError } from "./model-failure.js";
import { newestReplyEntryId } from "./session-supervisor-utils.js";

/** Where a thread ended when its model was asked last, if that was since a message was started. */
const asked = new WeakMap<object, string | null>();

/** Pi fires `context` right before each request, once it has saved the message. */
export const sentMessageExtension: ExtensionFactory = (pi) => {
  pi.on("context", (_event, { sessionManager }) => {
    asked.set(sessionManager, sessionManager.getLeafId());
  });
};

/**
 * Prompts an idle session with one message. Pi can fail while it saves the message, before it asks
 * the model, or while it saves the answer, and says no more than the error. Here a message that is in
 * the thread fails with `MessageSentError`. With any other error it was not sent, and Pi no longer
 * has it either, so it can be sent again. The caller lets no other message start before this ends.
 * A message that waited can join this turn and fail in the same way: `onTakenBack` gets that one.
 */
export async function sendOnce(
  session: AgentSession,
  text: string,
  { again, ...options }: PromptOptions & { readonly again?: string | undefined },
  onStarted: () => void,
  onTakenBack: (message: object) => void = () => undefined,
): Promise<void> {
  const { sessionManager } = session;
  let started: { readonly after: string | null } | undefined;
  let failure: { readonly error: unknown } | undefined;
  const before = again === undefined ? undefined : await leaveUnanswered(session, again);
  try {
    await session.prompt(text, {
      ...options,
      preflightResult: (disposition) => {
        if (disposition !== "started") return;
        onStarted();
        // Pi has the turn for this message alone from here on. What was seen before is not about it.
        asked.delete(sessionManager);
        started = { after: sessionManager.getLeafId() };
      },
    });
  } catch (error) {
    failure = { error };
  }
  const own = started && messagesAfter(sessionManager, started.after)[0];
  // The model has what was there when it was asked last. After that only what is in the file counts.
  const unsent = () =>
    started &&
    messagesAfter(sessionManager, asked.get(sessionManager) ?? started.after).find(
      ({ id }) => !isSaved(sessionManager, id),
    );
  // Something else, such as a compaction, can be using the thread, and give the message to the model.
  if (unsent()) await session.waitForIdle();
  const lost = unsent();
  const isSent = own ? own.id !== lost?.id : started !== undefined && asked.has(sessionManager);
  if (lost) {
    const { errorMessage } = session.agent.state;
    takeNameBack(lost.message);
    await takeBack(session, lost.id);
    if (isSent) onTakenBack(lost.message);
    // If it could still save its own note about the failure, Pi ends the run without an error.
    else
      failure ??= {
        error: new Error(errorMessage ?? "The message could not be saved, so it was not sent."),
      };
  }
  if (before !== undefined && !isSent) {
    goTo(sessionManager, before);
    session.agent.state.messages = sessionManager.buildSessionProjection().messages;
    endHere(sessionManager);
  }
  if (failure) {
    throw isSent
      ? new MessageSentError(failure.error)
      : plainSendError(failure.error, session.modelRuntime);
  }
}

/**
 * The message that got this failure, if the thread as Pi has it still ends with that. It does not
 * with a newer message, on another branch, or once more than failed replies came after the message.
 */
export function unansweredMessage(manager: SessionManager, failure: string): string | undefined {
  const branch = manager.getBranch();
  const at = branch
    .map((entry) => entry.type === "message" && entry.message.role === "user")
    .lastIndexOf(true);
  const since = branch.slice(at + 1);
  const reply = newestReplyEntryId(since);
  const isUnanswered =
    reply !== undefined &&
    failureId(reply) === failure &&
    since.every(
      (entry) =>
        entry.type !== "compaction" &&
        (entry.type !== "message" ||
          (entry.message.role === "assistant" && entry.message.stopReason === "error") ||
          entry.message.role === "system"),
    );
  return isUnanswered ? branch[at]?.id : undefined;
}

/**
 * Goes back to right before the message that got this failure, so that the same one can take its
 * place, and answers where the thread ended. Throws if the thread ends in any other way: no answer
 * and no step is left behind, and the model never gets the message twice. What is left stays in the
 * file, as with any other branch.
 */
async function leaveUnanswered(session: AgentSession, failure: string): Promise<string> {
  const end = session.sessionManager.getLeafId();
  const message = unansweredMessage(session.sessionManager, failure);
  if (!end || !message || (await session.navigateTree(message)).cancelled) {
    throw new Error("This message cannot be sent again in its place. Write it once more.");
  }
  return end;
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

/** The messages of a person that came after an entry. */
function messagesAfter(manager: SessionManager, before: string | null): SessionMessageEntry[] {
  const branch = manager.getBranch();
  const from = before === null ? 0 : branch.findIndex(({ id }) => id === before) + 1;
  if (before !== null && from === 0) return [];
  return branch
    .slice(from)
    .filter(
      (entry): entry is SessionMessageEntry =>
        entry.type === "message" && entry.message.role === "user",
    );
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
