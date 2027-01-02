const NO_ROOM: ReadonlySet<unknown> = new Set(["ENOSPC", "EDQUOT"]);
const NOT_ALLOWED: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS"]);

function plainError(error: unknown, noRoom: string, notAllowed: string, gone?: string): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const words = NO_ROOM.has(code)
    ? noRoom
    : NOT_ALLOWED.has(code)
      ? notAllowed
      : code === "ENOENT"
        ? gone
        : undefined;
  return words === undefined ? error : new Error(words, { cause: error });
}

/** For what waits to be saved, once its file is not as it was left. */
export const CHANGED_MEANWHILE =
  "The end of this chat is not saved, because another program changed its file or has it open now. Nothing was written to it. Restart Mahoraga to go on with what is in the file.";

/** Says in plain words why a thread cannot be opened. */
export function cannotGoOn(error: unknown): unknown {
  return plainError(
    error,
    "There is no room left on the disk, so this chat cannot go on. Make some room and try again. Nothing in it was lost.",
    "This chat cannot go on, because its file may not be changed. Nothing in it was lost.",
    "This chat cannot be opened, because its file is gone.",
  );
}

/** Says in plain words that what waits in a thread is only in this app. */
export function cannotKeep(error: unknown): string {
  const lost = "They are saved once that works. If Mahoraga closes before, they are lost.";
  const words = plainError(
    error,
    `There is no room left on the disk, so the messages that wait in this chat are not saved. ${lost}`,
    `The messages that wait in this chat are not saved, because its folder may not be changed. ${lost}`,
  );
  return words === error
    ? `The messages that wait in this chat could not be saved. ${lost}`
    : (words as Error).message;
}

/** Says in plain words why a thread was closed that somebody else has now, and what is lost with that. */
export function takenOver(lost: {
  readonly answer: boolean;
  readonly end: boolean;
  readonly messages: readonly string[];
}): string {
  const messages = lost.messages.map((text) => `“${text || "(only attachments)"}”`).join(" ");
  return [
    "This chat was closed here, because another program opened it or removed its lock. That can happen while the computer sleeps. Open the chat again to see how it goes on.",
    lost.answer && "The answer that was on its way was stopped, and its end is not in the chat.",
    lost.end && "What came last here could not be saved, and is not in the chat.",
    messages && `These messages were not sent, and are kept nowhere else: ${messages}`,
  ]
    .filter(Boolean)
    .join(" ");
}

/** Says in plain words why the end of a thread is not in its file. */
export function cannotSave(error: unknown): unknown {
  return plainError(
    error,
    "There is no room left on the disk, so the end of this chat is not saved yet. Make some room: it is saved with your next message.",
    "The end of this chat is not saved yet, because its file may not be changed.",
  );
}

/** Says in plain words why a thread whose file was deleted has no new one yet. */
export function cannotSaveAnew(error: unknown): unknown {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === undefined) return error;
  return new Error(
    NO_ROOM.has(code)
      ? "The file of this chat was deleted, and there is no room left on the disk for a new one. Make some room: all of the chat is saved with your next message."
      : "The file of this chat was deleted, and no new one can be made in its place. So nothing of this chat is saved now.",
    { cause: error },
  );
}
