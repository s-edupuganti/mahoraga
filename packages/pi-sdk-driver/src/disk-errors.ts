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
