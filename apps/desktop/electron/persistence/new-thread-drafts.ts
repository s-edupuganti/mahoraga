/** First messages of threads that are not started yet, kept on this Mac until sent or cleared. */
import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { ComposerAttachment, StartThreadInput } from "../../contracts/desktop-state";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";
import { decodeAttachments } from "./attachment-store";

type Attachments = readonly ComposerAttachment[];

/** Written on every save, but for the attachments, which can be large. */
type Draft = Omit<StartThreadInput, "attachments"> & {
  readonly draftId: string;
  /** Every set of attachments has a file of its own, so words are never paired with another's. */
  readonly attachmentsIn?: string;
  readonly savedAt: number;
};
type Saved = Draft & { readonly unread?: readonly string[] };

/** A message as Pi gets it, with attached files in the words. */
interface ForPi {
  readonly text: string;
  readonly images: readonly { readonly data: string; readonly mimeType: string }[];
}
/** A first message on its way into its thread. */
interface Sending {
  readonly id: string;
  readonly message: ForPi;
  /** The entry it comes after, or null when it is the very first. Undefined until Pi has it. */
  after?: string | null;
  isBeingSaved: boolean;
  /** Resolves when it was looked for in its thread, or when nothing more comes of it. */
  readonly looked: Promise<void>;
  readonly end: () => void;
}
type SessionManager = ExtensionContext["sessionManager"];

const NOT_SAVED =
  "A first message you wrote could not be saved on this Mac, and would be lost if Mahoraga closed now. Check that the disk has room, and leave Mahoraga open: it keeps trying.";
const NOT_REMOVED =
  "A first message you cleared could not be removed from this Mac, and would come back if Mahoraga closed now. Leave Mahoraga open: it keeps trying.";
const NOT_READ =
  "A first message that was kept here cannot be read. Nothing of it was removed from this Mac.";
const TRY_AGAIN_MS = 5_000;

const UUID = "[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}";
const DRAFT = new RegExp(`^${UUID}$`);
const REMOVED = new RegExp(`^${UUID}\\.${UUID}\\.removed$`);
const ATTACHMENTS = new RegExp(`^attachments-${UUID}\\.json$`);

/**
 * One folder for each draft. A draft goes only when a person clears it, or right before the model is
 * asked, once its message is in its thread's file: in doubt it stays. What the disk does not take
 * stays here, and is tried again. Only the folder's name, which is random, is logged.
 */
export class NewThreadDrafts {
  private readonly root: string;
  private loading: Promise<void> | undefined;
  /** Whether one of them could not be read, until a page says so. */
  private hasUnreadable = false;
  /** As they should be on disk. */
  private readonly drafts = new Map<string, Draft>();
  /** As they are there. */
  private readonly onDisk = new Map<string, Draft>();
  /** Attachments that the draft on disk does not name yet. */
  private readonly waiting = new Map<string, { readonly in: string; readonly all: Attachments }>();
  /** The files with attachments that this app wrote for each draft, or found named there. */
  private readonly files = new Map<string, Set<string>>();
  /** Those that did not all come back. They stay whatever happens. */
  private readonly unread = new Map<string, Set<string>>();
  private readonly storing = new Map<string, Promise<boolean>>();
  /** What the disk did not take. */
  private readonly failed = new Set<string>();
  private tryAgain: NodeJS.Timeout | undefined;
  /** The window that shows each draft, so that no other gets it too. */
  private readonly shownIn = new Map<string, number>();
  private readonly starting = new Map<string, Promise<unknown>>();
  /** Cleared while being started. They can still be sent, so they go only if that fails. */
  private readonly cleared = new Set<string>();
  /** Sent in this run: a save that arrives late must not bring one back. */
  private readonly sent = new Set<string>();
  /** What each new thread is about to get, by session. */
  private readonly sending = new Map<string, Sending>();

  constructor(
    userDataDir: string,
    /** Those that are not too large, as for every other way into the app. */
    private readonly thatFit: (attachments: Attachments) => Attachments,
  ) {
    this.root = path.join(userDataDir, "new-thread-drafts");
  }

  /** Resolves with what the person has to know. One without text or attachments is removed. */
  async save(
    { attachments: given, ...rest }: StartThreadInput & { readonly draftId: string },
    windowId: number,
  ): Promise<string | undefined> {
    await this.load();
    const id = rest.draftId;
    if (this.sent.has(id)) return this.problem();
    const attachments = given && this.thatFit(given);
    const tooLarge = namesOfOthers(given, attachments);
    const problem = tooLarge && `${tooLarge} too large to be kept here. The rest is saved.`;
    const attachmentsIn = !attachments
      ? this.drafts.get(id)?.attachmentsIn
      : attachments.length > 0
        ? `attachments-${randomUUID()}.json`
        : undefined;
    if (!rest.prompt?.trim() && !attachmentsIn) {
      // Nothing of it can be kept, but the person has not cleared it either.
      if (problem) return this.problem(problem);
      if (this.starting.has(id)) this.cleared.add(id);
      else if (!(await this.remove(id))) return this.problem(NOT_REMOVED);
      return this.problem();
    }
    this.cleared.delete(id);
    this.show(id, windowId);
    if (attachments && attachmentsIn) this.waiting.set(id, { in: attachmentsIn, all: attachments });
    else if (attachments) this.waiting.delete(id);
    this.drafts.set(id, {
      ...rest,
      savedAt: Date.now(),
      ...(attachmentsIn ? { attachmentsIn } : {}),
    });
    return this.problem((await this.store(id)) ? problem : undefined);
  }

  /**
   * The newest one that no open window shows: of the given folder, or else of any. The window that
   * asks gives up the one it had.
   */
  async take(
    {
      rootWorkspaceId,
      onlyThere,
    }: { readonly rootWorkspaceId?: string; readonly onlyThere: boolean },
    windowId: number,
    isOpen: (windowId: number) => boolean,
  ): Promise<(StartThreadInput & { readonly problem?: string }) | undefined> {
    await this.load();
    this.show(undefined, windowId);
    const free = [...this.drafts.values()]
      .filter(({ draftId: id }) => {
        const shownIn = this.shownIn.get(id);
        if (this.starting.has(id) || this.sent.has(id)) return false;
        return shownIn === undefined || !isOpen(shownIn);
      })
      .sort((one, other) => other.savedAt - one.savedAt);
    const found =
      free.find((draft) => draft.rootWorkspaceId === rootWorkspaceId) ??
      (onlyThere ? undefined : free[0]);
    if (!found) {
      const problem = this.problem(this.sayUnreadable());
      return problem
        ? { rootWorkspaceId: rootWorkspaceId ?? "", environment: "local", problem }
        : undefined;
    }
    this.show(found.draftId, windowId);
    const { attachmentsIn, savedAt: _at, ...draft } = found;
    const { attachments, problem } = attachmentsIn
      ? await this.readAttachments(draft.draftId, attachmentsIn)
      : { attachments: [] };
    // The window asked for another meanwhile, and shows that one.
    if (this.shownIn.get(found.draftId) !== windowId) return undefined;
    const warning = this.problem(problem, this.sayUnreadable());
    return {
      ...draft,
      attachments,
      ...(warning ? { problem: warning } : {}),
    };
  }

  /** A different folder can save normally while a first message is still only in memory. */
  private problem(...messages: (string | undefined)[]): string | undefined {
    // A failed removal is in the same retry list, but its message was cleared.
    if ([...this.failed].some((id) => this.drafts.has(id))) messages.push(NOT_SAVED);
    return messages.filter(Boolean).join(" ") || undefined;
  }

  /** Starts one thread for each draft. Meanwhile the draft is not offered to another page. */
  async whileStarting<T>(id: string | undefined, start: () => Promise<T>): Promise<T> {
    if (id === undefined) return start();
    if (this.starting.has(id) || this.sent.has(id))
      throw new Error("A thread was already started with this message.");
    const started = start();
    this.starting.set(id, started);
    try {
      return await started;
    } finally {
      this.starting.delete(id);
      // Nothing is awaited in between, so no page can bring it back.
      if (this.cleared.delete(id) && !this.sent.has(id)) await this.remove(id);
    }
  }

  /**
   * Before exactly this goes to a new thread. The draft stays until it is on disk there. Whoever
   * sends it calls what this returns when that is over, for what comes later is another message.
   */
  markSent(id: string, sentTo: SessionRef, message: ForPi): () => void {
    this.sent.add(id);
    let end = () => {};
    const looked = new Promise<void>((resolve) => (end = resolve));
    const sending: Sending = { id, message, isBeingSaved: false, looked, end };
    this.sending.set(sentTo.sessionId, sending);
    return () => {
      if (this.sending.get(sentTo.sessionId) === sending) this.sending.delete(sentTo.sessionId);
      end();
    };
  }

  /** For one that was not sent, once it is saved in the box of its thread. */
  isInBox(id: string): Promise<boolean> {
    return this.remove(id);
  }

  /**
   * Follows a first message until Pi has saved it and is about to ask the model. Pi can change its
   * words and pictures on the way, and gives it no name of ours. But it waits for these handlers. It
   * ends the run instead of asking when it could not save, and what is saved after that is no proof.
   */
  watch(pi: Pick<ExtensionAPI, "on">): void {
    pi.on("input", ({ text, images = [], source }, { sessionManager }) => {
      const sessionId = sessionManager.getSessionId();
      const sending = this.sending.get(sessionId);
      if (!sending) return;
      if (sending.after === undefined && isSame(sending.message, { text, images }))
        sending.after = sessionManager.getLeafId();
      else if (sending.after !== undefined || source !== "extension") {
        // With a second one under way, nobody can tell which of them Pi saves next.
        this.sending.delete(sessionId);
        sending.end();
      }
    });
    pi.on("message_end", ({ message }, { sessionManager }) => {
      const sending = this.sending.get(sessionManager.getSessionId());
      if (message.role === "user" && sending?.after !== undefined) sending.isBeingSaved = true;
    });
    pi.on("context", async (_event, { sessionManager }) => {
      const sessionId = sessionManager.getSessionId();
      const sending = this.sending.get(sessionId);
      if (sending?.after === undefined) return;
      try {
        await this.load();
        if (!(await isSaved(sessionManager, sending.after))) return;
        // If a second one came meanwhile, this one was in the file before it.
        if (this.sending.get(sessionId) === sending) this.sending.delete(sessionId);
        await this.remove(sending.id);
      } catch {
        console.error(`[new-thread-drafts] ${sending.id} stays: it could not be looked for`);
      } finally {
        sending.end();
      }
    });
  }

  /**
   * Writes what is not on disk yet, and then waits for threads that are being started. Answers
   * whether the disk has everything.
   */
  async settled(): Promise<boolean> {
    // What is given before that waits for it.
    await this.load();
    await this.storeFailed();
    await Promise.allSettled(this.starting.values());
    // One that Pi is saving right now would else be in its thread and here.
    const saving = [...this.sending.values()].filter(({ isBeingSaved }) => isBeingSaved);
    await Promise.all(saving.map(({ looked }) => looked));
    await this.storeFailed();
    return this.failed.size === 0;
  }

  load(): Promise<void> {
    return (this.loading ??= this.readAll());
  }

  private show(id: string | undefined, windowId: number): void {
    for (const [shown, shownIn] of this.shownIn)
      if (shownIn === windowId) this.shownIn.delete(shown);
    if (id !== undefined) this.shownIn.set(id, windowId);
  }

  private sayUnreadable(): string | undefined {
    if (!this.hasUnreadable) return undefined;
    this.hasUnreadable = false;
    return NOT_READ;
  }

  private remove(id: string): Promise<boolean> {
    this.drafts.delete(id);
    this.waiting.delete(id);
    return this.store(id);
  }

  /**
   * Makes the disk have this draft as it is here, or not at all, after what is still being done to
   * it. Resolves with whether it does, and never with an older state. If not, it is tried again.
   */
  private store(id: string): Promise<boolean> {
    const done = (this.storing.get(id) ?? Promise.resolve()).then(async () => {
      try {
        const draft = this.drafts.get(id);
        if (!draft) await this.removeFolder(id);
        else if (this.onDisk.get(id) !== draft) await this.writeFolder(draft);
        this.failed.delete(id);
        return true;
      } catch (error) {
        const { code = "unknown" } = error as NodeJS.ErrnoException;
        if (!this.failed.has(id))
          console.error(`[new-thread-drafts] ${id} is not on disk as it should be: ${code}`);
        this.failed.add(id);
        this.tryAgain ??= setTimeout(() => {
          this.tryAgain = undefined;
          this.storeFailed().catch(() => undefined);
        }, TRY_AGAIN_MS);
        this.tryAgain.unref();
        return false;
      }
    });
    this.storing.set(id, done);
    const forget = () => {
      if (this.storing.get(id) === done) this.storing.delete(id);
    };
    done.then(forget, forget);
    return done;
  }

  /** Also waits for everything that is being written. */
  private async storeFailed(): Promise<void> {
    await Promise.all([...this.failed].map((id) => this.store(id)));
    await Promise.all(this.storing.values());
  }

  private async writeFolder(draft: Draft): Promise<void> {
    const { draftId: id, attachmentsIn } = draft;
    const write = (name: string, value: unknown) =>
      writeFileAtomicQueued(this.file(id, name), JSON.stringify(value), (existing) => existing);
    const files = this.files.get(id) ?? new Set();
    this.files.set(id, files);
    const waiting = this.waiting.get(id);
    if (waiting && !files.has(waiting.in)) {
      await write(waiting.in, waiting.all);
      files.add(waiting.in);
    }
    const unread = [...(this.unread.get(id) ?? [])];
    await write("draft.json", { ...draft, ...(unread.length > 0 ? { unread } : {}) });
    this.onDisk.set(id, draft);
    if (this.waiting.get(id) === waiting) this.waiting.delete(id);
    // Only now does nothing on disk name the attachments before.
    for (const name of files) {
      if (name === attachmentsIn || this.unread.get(id)?.has(name)) continue;
      try {
        await rm(this.file(id, name), { force: true });
        files.delete(name);
      } catch {
        console.error(`[new-thread-drafts] older attachments of ${id} stay until its next change`);
      }
    }
  }

  private async removeFolder(id: string): Promise<void> {
    const folder = path.join(this.root, id);
    const unread = this.unread.get(id);
    if (unread) {
      // They get a folder of their own, where nothing that happens to this id can reach them.
      const apart = path.join(this.root, randomUUID());
      await mkdir(apart);
      try {
        for (const name of unread)
          await renameIfThere(path.join(folder, name), path.join(apart, name));
      } finally {
        // Only if nothing is in it.
        await rmdir(apart).catch(() => undefined);
      }
      this.unread.delete(id);
    }
    // Renamed first: whatever happens to it after that, the next start knows that it was to go.
    const removed = `${folder}.${randomUUID()}.removed`;
    const isThere = await renameIfThere(folder, removed);
    this.onDisk.delete(id);
    this.files.delete(id);
    if (isThere)
      await rm(removed, { recursive: true, force: true }).catch(() => {
        console.error(`[new-thread-drafts] the rest of ${id} is removed at the next start`);
      });
  }

  /** Those that can be on a page. If that is not all of them, the file stays whatever happens. */
  private async readAttachments(
    id: string,
    name: string,
  ): Promise<{ readonly attachments: Attachments; readonly problem?: string }> {
    const waiting = this.waiting.get(id);
    if (waiting) return { attachments: waiting.all };
    let attachments: Attachments = [];
    let problem = "The pictures and files that were here could not be read.";
    try {
      const saved = decodeAttachments((await readJsonWithBackup(this.file(id, name))).value);
      attachments = this.thatFit(saved);
      const tooLarge = namesOfOthers(saved, attachments);
      if (!tooLarge) return { attachments };
      problem = `${tooLarge} too large and did not come back.`;
    } catch {
      console.error(`[new-thread-drafts] the attachments of ${id} cannot be read, and stay`);
    }
    const draft = this.drafts.get(id);
    const unread = this.unread.get(id) ?? new Set();
    if (draft?.attachmentsIn === name && !unread.has(name)) {
      this.unread.set(id, unread.add(name));
      this.drafts.set(id, { ...draft });
      await this.store(id);
    }
    return { attachments, problem };
  }

  private async readAll(): Promise<void> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch((error: unknown) => {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT") return [];
      console.error(`[new-thread-drafts] none could be read: ${code}`);
      this.hasUnreadable = true;
      return [];
    });
    for (const { name } of entries.filter((entry) => entry.isDirectory())) {
      const folder = path.join(this.root, name);
      let hasWords = false;
      try {
        if (REMOVED.test(name)) await rm(folder, { recursive: true, force: true });
        if (!DRAFT.test(name)) continue;
        hasWords = true;
        const { value, corrupted } = await readJsonWithBackup(this.file(name, "draft.json"));
        // Without any it was never saved, or only its pictures were left here.
        hasWords = corrupted || value !== undefined;
        const { unread, ...draft } = decodeSaved(value, name);
        this.drafts.set(name, draft);
        this.onDisk.set(name, draft);
        if (draft.attachmentsIn) this.files.set(name, new Set([draft.attachmentsIn]));
        if (unread) this.unread.set(name, new Set(unread));
      } catch {
        console.error(`[new-thread-drafts] ${name} is not a whole draft, and stays as it is`);
        this.hasUnreadable ||= hasWords;
      }
    }
  }

  private file(id: string, name: string): string {
    return path.join(this.root, id, name);
  }
}

function isSame(sent: ForPi, { text, images }: ForPi): boolean {
  return (
    text === sent.text &&
    images.length === sent.images.length &&
    sent.images.every(
      ({ data, mimeType }, index) =>
        images[index]?.data === data && images[index].mimeType === mimeType,
    )
  );
}

/** As in “a.png” is, or “a.png” and “b.png” are. */
function namesOfOthers(all: Attachments = [], some: Attachments = []): string | undefined {
  const names = all.filter((each) => !some.includes(each)).map(({ name }) => `“${name}”`);
  if (names.length === 0) return undefined;
  return `${new Intl.ListFormat("en").format(names)} ${names.length === 1 ? "is" : "are"}`;
}

async function renameIfThere(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Whether the first message of a person after this entry is whole in the thread's file, on disk. */
async function isSaved(thread: SessionManager, after: string | null): Promise<boolean> {
  const branch = thread.getBranch();
  const from = after === null ? 0 : branch.findIndex(({ id }) => id === after) + 1;
  if (after !== null && from === 0) return false;
  const message = branch
    .slice(from)
    .find((entry) => entry.type === "message" && entry.message.role === "user");
  const file = thread.getSessionFile();
  if (!message || !file) return false;
  // Windows lets only a writer sync.
  const session = await open(file, "r+");
  try {
    // Pi leaves it to the system when its lines reach the disk. If they do not, that is no proof.
    await session.sync();
    return (await session.readFile("utf8")).split("\n").some((line) => {
      if (!line.includes(message.id)) return false;
      try {
        return (JSON.parse(line) as { readonly id?: unknown }).id === message.id;
      } catch {
        // Only half of it is there.
        return false;
      }
    });
  } finally {
    await session.close();
  }
}

function decodeSaved(value: unknown, id: string): Saved {
  const saved = value as Partial<Saved> | null | undefined;
  const optional = [saved?.provider, saved?.modelId, saved?.thinkingLevel];
  if (
    saved?.draftId !== id ||
    typeof saved.rootWorkspaceId !== "string" ||
    typeof saved.prompt !== "string" ||
    typeof saved.savedAt !== "number" ||
    (saved.attachmentsIn !== undefined && !ATTACHMENTS.test(saved.attachmentsIn)) ||
    (saved.unread !== undefined && !saved.unread.every?.((name) => ATTACHMENTS.test(name))) ||
    (saved.environment !== "local" && saved.environment !== "worktree") ||
    !optional.every((each) => each === undefined || typeof each === "string") ||
    typeof (saved.extensionFlags ?? {}) !== "object"
  )
    throw new Error("Invalid draft");
  return saved as Saved;
}
