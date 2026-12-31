/** First messages of threads that are not started yet, kept on this Mac until sent or cleared. */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm, rmdir } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type {
  ComposerAttachment,
  KeptThreadInput,
  StartThreadInput,
} from "../../contracts/desktop-state";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";
import { decodeAttachments } from "./attachment-store";

type Attachments = readonly ComposerAttachment[];

/** Written on every save, but for the attachments, which can be large. */
type Saved = Omit<StartThreadInput, "attachments"> & {
  readonly draftId: string;
  /** Every set of attachments has a file of its own, so words are never paired with another's. */
  readonly attachmentsIn?: string;
  /** Files of attachments that did not all come back. They stay whatever happens. */
  readonly unread?: readonly string[];
  readonly savedAt: number;
  /** The thread it was sent to, until that thread is known to have it on disk. */
  readonly sentTo?: SessionRef;
  /** What Pi was about to save of it in that thread. */
  readonly sentAs?: string;
};

/** A message as Pi gets it, with attached files in the words. */
interface ForPi {
  readonly text: string;
  readonly images: readonly { readonly data: string; readonly mimeType: string }[];
}
interface Expected {
  readonly id: string;
  readonly message: ForPi;
  /** Pi has it, but has not saved it yet. */
  taken: boolean;
}

const UUID = "[\\da-f]{8}(?:-[\\da-f]{4}){3}-[\\da-f]{12}";
const DRAFT = new RegExp(`^${UUID}$`);
const REMOVED = new RegExp(`^${UUID}\\.${UUID}\\.removed$`);
const ATTACHMENTS = new RegExp(`^attachments-${UUID}\\.json$`);

/**
 * One folder for each draft. A draft goes only when a person clears it, or when its own message is
 * found in its thread's file: in doubt it stays. Only the folder's name, which is random, is logged.
 */
export class NewThreadDrafts {
  private readonly root: string;
  private loading: Promise<void> | undefined;
  private readonly drafts = new Map<string, Saved>();
  /** The window that shows each draft, so that no other gets it too. */
  private readonly shownIn = new Map<string, number>();
  private readonly starting = new Map<string, Promise<unknown>>();
  /** Sent in this run: a save that arrives late must not bring one back. */
  private readonly sent = new Set<string>();
  /** Being started, but changed on the page since. If the start fails, only the newer one stays. */
  private readonly replaced = new Set<string>();
  /** What each new thread is about to get, by session. */
  private readonly expected = new Map<string, Expected>();
  /** Attachments that are not on disk yet. When that fails, the next save has to bring them. */
  private readonly waiting = new Map<string, { readonly in: string; readonly all: Attachments }>();
  /** The attachments' file that the draft on disk names. */
  private readonly stored = new Map<string, string | undefined>();
  private readonly writing = new Map<string, Promise<void>>();
  private readonly checking = new Map<string, Promise<void>>();

  constructor(
    userDataDir: string,
    private readonly fileOf: (thread: SessionRef) => Promise<string | undefined>,
    /** Those that are not too large, as for every other way into the app. */
    private readonly thatFit: (attachments: Attachments) => Attachments,
  ) {
    this.root = path.join(userDataDir, "new-thread-drafts");
  }

  /**
   * Resolves once it is on disk, with what the person has to know. One without text or attachments
   * is removed.
   */
  async save(
    {
      attachments: given,
      insteadOf,
      ...rest
    }: StartThreadInput & { readonly draftId: string; readonly insteadOf?: string },
    windowId: number,
  ): Promise<string | undefined> {
    await this.load();
    const id = rest.draftId;
    if (this.sent.has(id)) return undefined;
    const attachments = given && this.thatFit(given);
    const tooLarge = namesOfOthers(given, attachments);
    const problem = tooLarge && `${tooLarge} too large to be kept here. The rest is saved.`;
    const { attachmentsIn: before, unread } = this.drafts.get(id) ?? {};
    const attachmentsIn = !attachments
      ? before
      : attachments.length > 0
        ? `attachments-${randomUUID()}.json`
        : undefined;
    if (!rest.prompt?.trim() && !attachmentsIn) {
      // Nothing of it can be kept, but the person has not cleared it either.
      if (problem) return problem;
      await this.remove(id);
      if (insteadOf) await this.replace(insteadOf, windowId);
      return undefined;
    }
    this.show(id, windowId);
    const saved: Saved = {
      ...rest,
      savedAt: Date.now(),
      ...(attachmentsIn ? { attachmentsIn } : {}),
      ...(unread ? { unread } : {}),
    };
    if (attachments && attachmentsIn) this.waiting.set(id, { in: attachmentsIn, all: attachments });
    else if (attachments) this.waiting.delete(id);
    await this.change(saved);
    // Not before the newer words are on disk.
    if (insteadOf) await this.replace(insteadOf, windowId);
    return problem;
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
  ): Promise<KeptThreadInput | undefined> {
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
    if (!found) return undefined;
    this.show(found.draftId, windowId);
    const { attachmentsIn, unread: _un, savedAt: _at, sentTo: _to, sentAs: _as, ...draft } = found;
    const back = attachmentsIn
      ? await this.readAttachments(draft.draftId, attachmentsIn)
      : { attachments: [] };
    // The window asked for another meanwhile, and shows that one.
    if (this.shownIn.get(found.draftId) !== windowId) return undefined;
    return { ...draft, ...back };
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
      // Nothing is awaited in between, so no page can bring the older words back.
      if (this.replaced.delete(id) && !this.sent.has(id))
        await this.remove(id).catch(() => {
          console.error(`[new-thread-drafts] ${id} stays: its older words could not be removed`);
        });
    }
  }

  /**
   * Before exactly this goes to a new thread. The draft stays until it is on disk there. Whoever
   * sends it calls what this returns when that is over, for what comes later is another message.
   */
  async markSent(id: string, sentTo: SessionRef, message: ForPi): Promise<() => void> {
    this.sent.add(id);
    const expected = { id, message, taken: false };
    this.expected.set(sentTo.sessionId, expected);
    await this.load();
    const { sentAs: _before, ...draft } = this.drafts.get(id) ?? {};
    if ("draftId" in draft)
      await this.change({ ...draft, sentTo }).catch(() => {
        console.error(`[new-thread-drafts] ${id} could not be marked as sent`);
      });
    return () => {
      if (this.expected.get(sentTo.sessionId) === expected) this.expected.delete(sentTo.sessionId);
    };
  }

  /**
   * Follows a first message until Pi saves it. Pi can change its words and pictures on the way, and
   * gives it no name of ours. But it waits for these handlers, so what it is about to save can be
   * noted before it does, and then looked for.
   */
  watch(pi: Pick<ExtensionAPI, "on">): void {
    pi.on("input", ({ text, images = [], source }, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      const sent = this.expected.get(sessionId);
      if (!sent) return;
      if (!sent.taken && isSame(sent.message, { text, images })) sent.taken = true;
      // With a second one under way, nobody can tell which of them Pi saves next.
      else if (sent.taken || source !== "extension") this.expected.delete(sessionId);
    });
    pi.on("message_end", async ({ message }, ctx) => {
      const sessionId = ctx.sessionManager.getSessionId();
      const sent = this.expected.get(sessionId);
      if (message.role !== "user" || !sent?.taken) return;
      this.expected.delete(sessionId);
      const draft = this.drafts.get(sent.id);
      if (!draft) return;
      await this.change({ ...draft, sentAs: fingerprint(message) }).catch(() => {
        console.error(`[new-thread-drafts] ${draft.draftId} stays: its message was not noted`);
      });
    });
    // By now Pi has saved everything of the turn.
    pi.on("turn_end", (_event, ctx) => {
      this.removeArrived(ctx.sessionManager.getSessionId()).catch(() => {
        console.error("[new-thread-drafts] sent drafts could not be looked for");
      });
    });
  }

  /** Removes what was sent to this thread, or to any, and is on disk there. */
  removeArrived(sessionId = ""): Promise<void> {
    const running = this.checking.get(sessionId);
    if (running) return running;
    const check = this.checkArrived(sessionId).finally(() => this.checking.delete(sessionId));
    this.checking.set(sessionId, check);
    return check;
  }

  /** Waits for threads that are being started, and until every change is on disk. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.starting.values());
    await this.removeArrived();
    await Promise.allSettled(this.writing.values());
  }

  /** Also removes what arrived in its thread just before the app ended. */
  load(): Promise<void> {
    return (this.loading ??= this.readAll());
  }

  private show(id: string | undefined, windowId: number): void {
    for (const [shown, shownIn] of this.shownIn)
      if (shownIn === windowId) this.shownIn.delete(shown);
    if (id !== undefined) this.shownIn.set(id, windowId);
  }

  private async checkArrived(sessionId: string): Promise<void> {
    for (const draft of [...this.drafts.values()]) {
      const { draftId: id, sentTo, sentAs } = draft;
      if (!sentTo || !sentAs || (sessionId && sentTo.sessionId !== sessionId)) continue;
      try {
        if (!(await isInFile(await this.fileOf(sentTo), sentAs))) continue;
        // It may have been changed since, or be on a page again. Then it is the person's.
        const isOnPage = this.shownIn.has(id) && !this.sent.has(id);
        if (this.drafts.get(id) === draft && !isOnPage) await this.remove(id);
      } catch {
        console.error(`[new-thread-drafts] ${id} stays: it could not be looked for or removed`);
      }
    }
  }

  /** What was started with other words. It stays if it was sent, or if another window shows it. */
  private async replace(id: string, windowId: number): Promise<void> {
    if (this.sent.has(id)) return;
    if (this.starting.has(id)) this.replaced.add(id);
    else if (this.drafts.has(id) && (this.shownIn.get(id) ?? windowId) === windowId)
      await this.remove(id);
  }

  private async remove(id: string): Promise<void> {
    const unread = this.drafts.get(id)?.unread ?? [];
    this.drafts.delete(id);
    this.waiting.delete(id);
    const folder = path.join(this.root, id);
    await this.write(id, async () => {
      if (unread.length > 0) {
        // They get a folder of their own, where nothing that happens to this id can reach them.
        const apart = path.join(this.root, randomUUID());
        await mkdir(apart);
        for (const name of unread)
          await renameIfThere(path.join(folder, name), path.join(apart, name));
        // Only if nothing was there any more.
        await rmdir(apart).catch(() => undefined);
      }
      // Renamed first: if the app ends in between, the next start knows that this one was to go.
      const removed = `${folder}.${randomUUID()}.removed`;
      const isThere = await renameIfThere(folder, removed);
      this.stored.delete(id);
      if (isThere) await rm(removed, { recursive: true, force: true });
    });
  }

  private change(saved: Saved): Promise<void> {
    const id = saved.draftId;
    this.drafts.set(id, saved);
    return this.write(id, async () => {
      // One that was changed again meanwhile is written with that change.
      if (this.drafts.get(id) === saved) await this.writeDraft(saved);
    });
  }

  /** The changes to one draft, in the order they were asked for. */
  private write(id: string, change: () => Promise<void>): Promise<void> {
    const done = (this.writing.get(id) ?? Promise.resolve()).catch(() => undefined).then(change);
    this.writing.set(id, done);
    const forget = () => {
      if (this.writing.get(id) === done) this.writing.delete(id);
    };
    done.then(forget, forget);
    return done;
  }

  private async writeDraft(saved: Saved): Promise<void> {
    const { draftId: id, attachmentsIn, unread } = saved;
    const write = (name: string, value: unknown) =>
      writeFileAtomicQueued(this.file(id, name), JSON.stringify(value), (existing) => existing);
    const waiting = this.waiting.get(id);
    if (waiting) {
      await write(waiting.in, waiting.all);
      if (this.waiting.get(id) === waiting) this.waiting.delete(id);
    }
    await write("draft.json", saved);
    // Only now does nothing on disk belong to the attachments before.
    const before = this.stored.get(id);
    this.stored.set(id, attachmentsIn);
    if (before && before !== attachmentsIn && !unread?.includes(before))
      await rm(this.file(id, before), { force: true });
  }

  /** Those that can be on a page. If that is not all of them, the file stays whatever happens. */
  private async readAttachments(
    id: string,
    name: string,
  ): Promise<{ readonly attachments: Attachments; readonly problem?: string }> {
    await this.writing.get(id)?.catch(() => undefined);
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
    if (draft?.attachmentsIn === name && !draft.unread?.includes(name))
      await this.change({ ...draft, unread: [...(draft.unread ?? []), name] }).catch(() => {
        console.error(`[new-thread-drafts] ${id} could not be noted as such`);
      });
    return { attachments, problem };
  }

  private async readAll(): Promise<void> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const { name } of entries.filter((entry) => entry.isDirectory())) {
      const folder = path.join(this.root, name);
      try {
        if (REMOVED.test(name)) await rm(folder, { recursive: true, force: true });
        if (!DRAFT.test(name)) continue;
        const { value } = await readJsonWithBackup(this.file(name, "draft.json"));
        const saved = decodeSaved(value, name);
        this.drafts.set(name, saved);
        this.stored.set(name, saved.attachmentsIn);
      } catch {
        console.error(`[new-thread-drafts] ${name} is not a whole draft, and stays as it is`);
      }
    }
    // What is not found in its thread is a draft again.
    await this.removeArrived();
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

/** Of one message: its words and pictures as Pi saves them, and the moment Pi gave it. */
function fingerprint({ timestamp, content }: { timestamp?: unknown; content?: unknown }): string {
  return createHash("sha256")
    .update(JSON.stringify([timestamp, content]))
    .digest("hex");
}

async function isInFile(file: string | undefined, sentAs: string): Promise<boolean> {
  const session = file && (await open(file, "r").catch(() => undefined));
  if (!session) return false;
  try {
    // Pi leaves it to the system when its lines reach the disk.
    await session.sync().catch(() => undefined);
    return (await session.readFile("utf8")).split("\n").some((line) => {
      if (!line.includes('"role":"user"')) return false;
      try {
        const { message } = JSON.parse(line) as { message?: Record<string, unknown> };
        return message?.role === "user" && fingerprint(message) === sentAs;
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
  const optional = [saved?.provider, saved?.modelId, saved?.thinkingLevel, saved?.sentAs];
  if (
    saved?.draftId !== id ||
    typeof saved.rootWorkspaceId !== "string" ||
    typeof saved.prompt !== "string" ||
    typeof saved.savedAt !== "number" ||
    (saved.attachmentsIn !== undefined && !ATTACHMENTS.test(saved.attachmentsIn)) ||
    (saved.unread !== undefined && !saved.unread.every?.((name) => ATTACHMENTS.test(name))) ||
    typeof (saved.sentTo?.sessionId ?? "") !== "string" ||
    (saved.environment !== "local" && saved.environment !== "worktree") ||
    !optional.every((each) => each === undefined || typeof each === "string") ||
    typeof (saved.extensionFlags ?? {}) !== "object"
  )
    throw new Error("Invalid draft");
  return saved as Saved;
}
