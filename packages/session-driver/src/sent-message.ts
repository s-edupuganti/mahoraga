/**
 * Why a send went wrong after its message was in the thread. The model has it, or may have it, so
 * nobody may send it again.
 */
export class MessageSentError extends Error {
  override readonly name = "MessageSentError";

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** By its name: the app and the driver can each have a copy of this class. */
export function isMessageSent(error: unknown): boolean {
  return error instanceof Error && error.name === "MessageSentError";
}
