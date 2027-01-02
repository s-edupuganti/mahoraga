const MESSAGE_SENT = "MESSAGE_SENT";

/**
 * Why a send went wrong after its message was in the thread. The model has it, or may have it, so
 * nobody may send it again.
 */
export class MessageSentError extends Error {
  readonly code = MESSAGE_SENT;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** By its code: the app and the driver can each have a copy of this class. */
export function isMessageSent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === MESSAGE_SENT;
}
