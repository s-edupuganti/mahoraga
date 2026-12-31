/** First messages of threads that are not started yet, kept on this Mac until sent or cleared. */
import { createHash, randomUUID } from "node:crypto";
import { open, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { ComposerAttachment, StartThreadInput } from "../../contracts/desktop-state";
import { readJsonWithBackup, writeFileAtomicQueued } from "./atomic-file-write";
import { decodeAttachments } from "./attachment-store";

type Attachments = readonly ComposerAttachment[];

/** Written on every save, but for the attachments, which can be large. */
type Saved = Omit<StartThreadInput, "attachments"> & {
  readonly draftId: string;
  /** Every set of attachments has a file of its own, so words are never paired with another's. */
  readonly attachmentsIn?: string;
  readonly savedAt: number;
  /** The thread it was sent to, until that thread is known to have it on disk. */
  readonly sentTo?: SessionRef;
  /** What Pi was about to save of it in that thread. */
  readonly sentAs?: string;
};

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
  /** What each new thread is about to get, by session. */
  private readonly expected = new Map<
    string,
    { readonly id: string; readonly text: string; readonly attachments: Attachments }
  >();
  /** Drafts whose attachments could not be read. Those files stay whatever happens. */
  private readonly unread = new Set<string>();
  private readonly writing = new Map<string, Promise<void>>();
  private readonly checking = new Map<string, Promise<void>>();

  constructor(
    userDataDir: string,
    private readonly fileOf: (thread: SessionRef) => Promise<string | undefined>,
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
    const before = this.drafts.get(id)?.attachmentsIn;
    const attachmentsIn = !attachments
      ? before
      : attachments.length > 0
        ? `attachments-${randomUUID()}.json`
        : undefined;
    if (!rest.prompt?.trim() && !attachmentsIn) return this.remove(id);
    const saved: Saved = {
      ...rest,
      savedAt: Date.now(),
      ...(attachmentsIn ? { attachmentsIn } : {}),
    };
    this.drafts.set(id, saved);
    await this.write(id, async () => {
      if (attachments && attachmentsIn) {
        const file = this.file(id, attachmentsIn);
        await writeFileAtomicQueued(file, JSON.stringify(attachments), (value) => value);
      }
      await this.writeDraft(saved);
      // Only now does nothing on disk belong to the attachments before.
      if (before && before !== attachmentsIn && !this.unread.has(id))
        await rm(this.file(id, before), { force: true });
    });
  }

  /**
   * The newest one that no open window shows: of the given folder, or else of any. The window that
   * asks gives up the one it had. Without `attachments` it had some that cannot be read.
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
    const { attachmentsIn, savedAt: _at, sentTo: _to, sentAs: _as, ...draft } = found;
    const attachments = attachmentsIn
      ? await this.readAttachments(draft.draftId, attachmentsIn)
      : [];
    return { ...draft, ...(attachments ? { attachments } : {}) };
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

  /** Before exactly this goes to a new thread. The draft stays until it is on disk there. */
  async markSent(
    id: string,
    sentTo: SessionRef,
    text: string,
    attachments: Attachments,
  ): Promise<void> {
    this.sent.add(id);
    this.expected.set(sentTo.sessionId, { id, text, attachments });
    await this.load();
    const { sentAs: _before, ...draft } = this.drafts.get(id) ?? {};
    if ("draftId" in draft) await this.change({ ...draft, sentTo });
  }

  /**
   * Follows a first message until Pi saves it. Pi can change its words and pictures on the way, and
   * gives it no name of ours. But it waits for these handlers, so what it is about to save can be
   * noted before it does, and then looked for.
   */
  watch(pi: Pick<ExtensionAPI, "on">): void {
    let taken: string | undefined;
    pi.on("input", ({ text, images = [] }, ctx) => {
      const sent = this.expected.get(ctx.sessionManager.getSessionId());
      taken = sent && isSame(sent, text, images) ? sent.id : undefined;
    });
    pi.on("message_end", async ({ message }, ctx) => {
      if (message.role !== "user" || !taken) return;
      const draft = this.drafts.get(taken);
      taken = undefined;
      this.expected.delete(ctx.sessionManager.getSessionId());
      if (!draft) return;
      await this.change({ ...draft, sentAs: fingerprint(message) }).catch(() => {
        console.error(`[new-thread-drafts] ${draft.draftId} stays: its message was not noted`);
      });
    });
    // By now Pi has saved everything of the turn.
    pi.on("turn_end", (_event, ctx) => {
      this.removeArrived(ctx.sessionManager.getSessionId()).catch(() => {
        console.error("[new-thread-drafts] a sent draft could not be removed");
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
    for (const { draftId: id, sentTo, sentAs } of [...this.drafts.values()])
      if (sentTo && sentAs && (!sessionId || sentTo.sessionId === sessionId))
        if (await isInFile(await this.fileOf(sentTo), sentAs)) await this.remove(id);
  }

  private async remove(id: string): Promise<void> {
    this.drafts.delete(id);
    const folder = path.join(this.root, id);
    await this.write(id, async () => {
      if (this.unread.has(id)) {
        for (const name of ["draft.json", "draft.json.bak"])
          await rm(path.join(folder, name), { force: true });
        return;
      }
      // Renamed first: if the app ends in between, the next start knows that this one was to go.
      const removed = `${folder}.${randomUUID()}.removed`;
      const isThere = await rename(folder, removed).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      if (isThere) await rm(removed, { recursive: true, force: true });
    });
  }

  private change(saved: Saved): Promise<void> {
    this.drafts.set(saved.draftId, saved);
    return this.write(saved.draftId, () => this.writeDraft(saved));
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
    const file = this.file(saved.draftId, "draft.json");
    return writeFileAtomicQueued(file, JSON.stringify(saved), (value) => value);
  }

  private async readAttachments(id: string, name: string): Promise<Attachments | undefined> {
    await this.writing.get(id)?.catch(() => undefined);
    try {
      return decodeAttachments((await readJsonWithBackup(this.file(id, name))).value);
    } catch {
      this.unread.add(id);
      console.error(`[new-thread-drafts] the attachments of ${id} cannot be read, and stay`);
      return undefined;
    }
  }

  private async readAll(): Promise<void> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const { name } of entries.filter((entry) => entry.isDirectory())) {
      const folder = path.join(this.root, name);
      try {
        if (REMOVED.test(name)) await rm(folder, { recursive: true, force: true });
        if (!DRAFT.test(name)) continue;
        const { value } = await readJsonWithBackup(this.file(name, "draft.json"));
        this.drafts.set(name, decodeSaved(value, name));
      } catch {
        console.error(`[new-thread-drafts] ${name} is not a whole draft, and stays as it is`);
      }
    }
    // What is not found in its thread is a draft again.
    await this.removeArrived().catch(() => {
      console.error("[new-thread-drafts] a sent draft could not be removed");
    });
  }

  private file(id: string, name: string): string {
    return path.join(this.root, id, name);
  }
}

/** Whether Pi got exactly what was sent. The driver puts attached files into the words. */
function isSame(
  { text, attachments }: { readonly text: string; readonly attachments: Attachments },
  given: string,
  images: readonly { readonly data: string; readonly mimeType: string }[],
): boolean {
  const files = attachments.flatMap((each) => (each.kind === "file" ? [each.fsPath] : []));
  const pictures = attachments.flatMap((each) => (each.kind === "file" ? [] : [each]));
  return (
    (files.length > 0 ? given.endsWith(text) : given === text) &&
    files.every((file) => given.includes(JSON.stringify(file))) &&
    images.length === pictures.length &&
    pictures.every(
      ({ data, mimeType }, index) =>
        images[index]?.data === data && images[index].mimeType === mimeType,
    )
  );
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
    typeof (saved.sentTo?.sessionId ?? "") !== "string" ||
    (saved.environment !== "local" && saved.environment !== "worktree") ||
    !optional.every((each) => each === undefined || typeof each === "string") ||
    typeof (saved.extensionFlags ?? {}) !== "object"
  )
    throw new Error("Invalid draft");
  return saved as Saved;
}
