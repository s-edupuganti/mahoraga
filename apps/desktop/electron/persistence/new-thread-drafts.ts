/** First messages of threads that are not started yet, kept on this Mac until sent or cleared. */
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { ComposerAttachment, StartThreadInput } from "../../contracts/desktop-state";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";
import { decodeAttachments } from "./attachment-store";

/** Written on every save. Attachments can be large, so they have a file of their own. */
type Saved = Omit<StartThreadInput, "attachments"> & {
  readonly draftId: string;
  readonly attachmentCount: number;
  readonly savedAt: number;
  /** The thread it was sent to, until that thread is known to have it on disk. */
  readonly sentTo?: SessionRef;
};

/**
 * One folder for each draft, so removing it takes its backup and any half-written copy too. Only
 * the folder's name, which is random, is ever logged.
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
  private readonly writing = new Map<string, Promise<void>>();

  constructor(
    userDataDir: string,
    /** Whether the thread's first message is in its file, so it survives the app. */
    private readonly hasFirstMessage: (thread: SessionRef) => Promise<boolean>,
  ) {
    this.root = path.join(userDataDir, "new-thread-drafts");
  }

  /** Resolves once it is on disk. One without text or attachments is removed. */
  async save(
    draft: StartThreadInput & { readonly draftId: string },
    windowId: number,
  ): Promise<void> {
    await this.load();
    const { attachments, ...rest } = draft;
    const id = draft.draftId;
    if (this.sent.has(id)) return;
    this.show(id, windowId);
    const attachmentCount = attachments?.length ?? this.drafts.get(id)?.attachmentCount ?? 0;
    if (!rest.prompt?.trim() && attachmentCount === 0) return this.remove(id);
    const saved = { ...rest, attachmentCount, savedAt: Date.now() };
    this.drafts.set(id, saved);
    await this.write(id, async () => {
      if (attachments) await this.writeAttachments(id, attachments);
      await this.writeDraft(saved);
    });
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
  ): Promise<StartThreadInput | undefined> {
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
    const { attachmentCount, savedAt: _savedAt, sentTo: _sentTo, ...draft } = found;
    return {
      ...draft,
      attachments: attachmentCount > 0 ? await this.readAttachments(draft.draftId) : [],
    };
  }

  /** While its thread is being started, a draft is not offered to another page. */
  async whileStarting<T>(id: string | undefined, start: () => Promise<T>): Promise<T> {
    if (id === undefined) return start();
    const started = start();
    this.starting.set(id, started);
    try {
      return await started;
    } finally {
      this.starting.delete(id);
    }
  }

  /**
   * Before the message goes to its new thread. It is kept until the thread has it on disk, because
   * the app can end in between.
   */
  async markSent(id: string, sentTo: SessionRef): Promise<void> {
    this.sent.add(id);
    await this.load();
    const draft = this.drafts.get(id);
    if (!draft) return;
    const saved = { ...draft, sentTo };
    this.drafts.set(id, saved);
    await this.write(id, () => this.writeDraft(saved));
  }

  /** Removes what was sent to this thread, or to any, once it is on disk there. */
  async removeArrived(thread?: SessionRef): Promise<void> {
    for (const { draftId: id, sentTo } of [...this.drafts.values()])
      if (sentTo && (!thread || sentTo.sessionId === thread.sessionId))
        if (await this.hasFirstMessage(sentTo)) await this.remove(id);
  }

  /** Waits for threads that are being started, and until every change is on disk. */
  async settled(): Promise<void> {
    await Promise.allSettled(this.starting.values());
    await this.removeArrived();
    await Promise.allSettled(this.writing.values());
  }

  private show(id: string | undefined, windowId: number): void {
    for (const [shown, shownIn] of this.shownIn)
      if (shownIn === windowId) this.shownIn.delete(shown);
    if (id !== undefined) this.shownIn.set(id, windowId);
  }

  private async remove(id: string): Promise<void> {
    this.drafts.delete(id);
    await this.write(id, () => rm(path.join(this.root, id), { recursive: true, force: true }));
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

  private writeDraft(saved: Saved): Promise<void> {
    const file = this.file(saved.draftId, "draft");
    return writeFileAtomicQueued(file, JSON.stringify(saved), (value) => value);
  }

  private async writeAttachments(
    id: string,
    attachments: readonly ComposerAttachment[],
  ): Promise<void> {
    const file = this.file(id, "attachments");
    if (attachments.length === 0) await rm(file, { force: true });
    else await writeFileAtomicQueued(file, JSON.stringify(attachments), (value) => value);
    // The one before may hold a picture that was just taken off.
    await rm(`${file}.bak`, { force: true });
  }

  private async readAttachments(id: string): Promise<readonly ComposerAttachment[]> {
    await this.writing.get(id)?.catch(() => undefined);
    try {
      return decodeAttachments((await readJsonWithBackup(this.file(id, "attachments"))).value);
    } catch {
      console.error(`[new-thread-drafts] ${id} came back without its attachments`);
      return [];
    }
  }

  /** Also removes what arrived in its thread just before the app ended. */
  load(): Promise<void> {
    return (this.loading ??= this.readAll());
  }

  private async readAll(): Promise<void> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const { name: id } of entries.filter((entry) => entry.isDirectory())) {
      try {
        const { value, corrupted } = await readJsonWithBackup(this.file(id, "draft"));
        if (value !== undefined) this.drafts.set(id, decodeSaved(value, id));
        else if (corrupted) throw new Error("Unreadable");
        // The app ended before the first save was complete, or while it was being removed.
        else await rm(path.join(this.root, id), { recursive: true, force: true });
      } catch {
        console.error(`[new-thread-drafts] ${id} cannot be read, and was left as it is`);
      }
    }
    // What did not arrive before the app ended is a draft again.
    await this.removeArrived().catch(() => {
      console.error("[new-thread-drafts] a sent draft could not be removed");
    });
  }

  private file(id: string, name: "draft" | "attachments"): string {
    return path.join(this.root, id, `${name}.json`);
  }
}

function decodeSaved(value: unknown, id: string): Saved {
  const saved = value as Partial<Saved> | null;
  const optional = [saved?.provider, saved?.modelId, saved?.thinkingLevel];
  if (
    saved?.draftId !== id ||
    typeof saved.rootWorkspaceId !== "string" ||
    typeof saved.prompt !== "string" ||
    typeof saved.savedAt !== "number" ||
    typeof saved.attachmentCount !== "number" ||
    typeof (saved.sentTo?.sessionId ?? "") !== "string" ||
    (saved.environment !== "local" && saved.environment !== "worktree") ||
    !optional.every((each) => each === undefined || typeof each === "string") ||
    typeof (saved.extensionFlags ?? {}) !== "object"
  )
    throw new Error("Invalid draft");
  return saved as Saved;
}
