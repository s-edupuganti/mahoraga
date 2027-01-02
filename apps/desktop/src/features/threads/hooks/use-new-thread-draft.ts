import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ComposerAttachment, StartThreadInput } from "../../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import { draftSaveDelay } from "../../conversation/hooks/use-composer-draft-sync";

/** What is on the New thread page. The model and what follows only if chosen there. */
export type NewThreadPage = Omit<StartThreadInput, "draftId"> & {
  readonly prompt: string;
  readonly attachments: readonly ComposerAttachment[];
  /** The folders this was taken from while Worktree was chosen there. Only the page knows them. */
  readonly worktreeIn?: readonly string[];
};

type Message = Pick<NewThreadPage, "prompt" | "attachments">;

export const isBlank = (page: Message) => !page.prompt.trim() && page.attachments.length === 0;
const isSame = (one: Message, other: Message) =>
  one.prompt === other.prompt && one.attachments === other.attachments;

interface Draft {
  readonly id: string;
  /** Whether main may have something of it. */
  kept: boolean;
  /** Those that main has already. */
  attachments?: unknown;
}
const newDraft = (): Draft => ({ id: crypto.randomUUID(), kept: false });

/** Which message is on the page, whatever is written in it. */
export interface PageMessage {
  /** How many times pictures or files for it are still being read. */
  reading: number;
}

/** What a thread is being started with. */
interface Started {
  readonly draft: Draft;
  readonly page: NewThreadPage;
  /** Whether anything else was written since. If not, an empty page means that this was cleared. */
  hasOther: boolean;
}

/** Whether the page has only what was there before, as when somebody deletes it bit by bit. */
function isRestOf(before: Message, page: Message): boolean {
  let at = 0;
  for (const letter of page.prompt) {
    at = before.prompt.indexOf(letter, at) + 1;
    if (at === 0) return false;
  }
  return page.attachments.every((each) => before.attachments.includes(each));
}

/**
 * Keeps what is on the New thread page until it is sent or cleared. Everything here reads
 * `pageRef`, which has an edit before React shows it. `page` only tells when to save.
 */
export function useNewThreadDraft(
  api: PiDesktopApi | undefined,
  page: NewThreadPage,
  pageRef: RefObject<NewThreadPage>,
  tell: (problem: string) => void,
) {
  const draftRef = useRef<Draft | null>(null);
  draftRef.current ??= newDraft();
  /** Another object for each message on the page, for whatever takes a while to know its own. */
  const messageRef = useRef<PageMessage>({ reading: 0 });
  // Two blank pages look the same, so React has to be told that this is another one.
  const [, showMessage] = useState(messageRef.current);
  const startMessage = useCallback(() => {
    messageRef.current = { reading: 0 };
    showMessage(messageRef.current);
  }, []);
  const questionRef = useRef(0);
  const startedRef = useRef<Started | undefined>(undefined);
  /** The page as main has it. */
  const savedRef = useRef<NewThreadPage | undefined>(undefined);
  const unsavedSinceRef = useRef<number | undefined>(undefined);
  const timerRef = useRef<number | undefined>(undefined);
  /** With whether main has it now. */
  const savingRef = useRef(new Set<Promise<boolean>>());

  /** From here on main has it, also when the disk does not take it. */
  const give = useCallback(
    (draft: Draft, { attachments, worktreeIn: _, ...rest }: NewThreadPage) => {
      const blank = isBlank({ ...rest, attachments });
      if (!api || (blank && !draft.kept)) return;
      // A cleared one names even no attachments, for main can have some that did not come back.
      const same = !blank && draft.attachments === attachments;
      draft.kept = !blank;
      draft.attachments = attachments;
      let hasArrived = true;
      const saving = api
        .saveNewThreadDraft({ ...rest, draftId: draft.id, ...(same ? {} : { attachments }) })
        .catch((error: unknown) => {
          // The next save has to bring everything, and to clear what may be there.
          hasArrived = false;
          draft.kept = true;
          draft.attachments = undefined;
          if (draftRef.current === draft) savedRef.current = undefined;
          console.error("[renderer] keeping the first message of a new thread failed", error);
          return "A first message could not be kept. Copy it before you close Mahoraga.";
        })
        .then((problem) => {
          // Also when the page has another message by now, for this is about losing one.
          if (problem) tell(problem);
          return hasArrived;
        })
        .finally(() => savingRef.current.delete(saving));
      savingRef.current.add(saving);
    },
    [api, tell],
  );

  const save = useCallback(() => {
    window.clearTimeout(timerRef.current);
    const page = pageRef.current;
    const saved = savedRef.current;
    if (page === saved || !page.rootWorkspaceId) return;
    // One of which nothing but a problem came back is not cleared by a choice on the blank page.
    if (saved && isBlank(page) && isSame(saved, page)) return;
    savedRef.current = page;
    unsavedSinceRef.current = undefined;
    const started = startedRef.current;
    if (started && isBlank(page)) {
      if (!started.hasOther) give(started.draft, page);
    } else if (started && isSame(started.page, page)) {
      // The same again, as after undoing what was written since. That needs no draft of its own.
      if (draftRef.current !== started.draft)
        give(draftRef.current!, { ...page, prompt: "", attachments: [] });
      draftRef.current = started.draft;
    } else if (started) {
      if (draftRef.current === started.draft) draftRef.current = newDraft();
      started.hasOther ||= !isRestOf(started.page, page);
      // The first one was only cleared to write this.
      if (!started.draft.kept) give(started.draft, started.page);
    }
    give(draftRef.current!, page);
  }, [give, pageRef]);

  useEffect(() => {
    if (page === savedRef.current) return undefined;
    // What is cleared goes at once, and what was only cleared to write this comes back at once.
    if (isBlank(page) || startedRef.current?.draft.kept === false) {
      save();
      return undefined;
    }
    const since = (unsavedSinceRef.current ??= performance.now());
    timerRef.current = window.setTimeout(save, draftSaveDelay(since));
    return () => window.clearTimeout(timerRef.current);
  }, [page, save]);

  // Main asks before the window closes or the app quits, and waits for the save.
  useEffect(
    () =>
      api?.onPendingComposerDraftFlush(async () => {
        save();
        const saves = await Promise.all(savingRef.current);
        if (saves.includes(false)) throw new Error("The first message could not be saved.");
      }),
    [api, save],
  );

  return useMemo(
    () => ({
      save,
      /** What is on the page is what a thread is being started with. */
      start: () => {
        save();
        const draft = draftRef.current!;
        startedRef.current = { draft, page: pageRef.current, hasOther: false };
        return { draftId: draft.id, isKept: () => draft.kept };
      },
      /** Returns whether the page has another message by now, which is a draft of its own. */
      startIsOver: (): boolean => {
        save();
        const started = startedRef.current;
        startedRef.current = undefined;
        const page = pageRef.current;
        return !isBlank(page) && !(started && isSame(started.page, page));
      },
      message: (): PageMessage => messageRef.current,
      /** What is on the page from now on is another message. */
      startAnother: () => {
        window.clearTimeout(timerRef.current);
        unsavedSinceRef.current = undefined;
        startedRef.current = undefined;
        draftRef.current = newDraft();
        startMessage();
        questionRef.current += 1;
      },
      /** The person chose something on the blank page, so no kept message comes on top of it. */
      keepPage: () => {
        questionRef.current += 1;
      },
      /** A kept message that no window shows. `show` puts it on the page. */
      bringBack: async (
        from: Parameters<PiDesktopApi["takeNewThreadDraft"]>[0],
        show: (kept: NewThreadPage) => void,
      ): Promise<void> => {
        const question = (questionRef.current += 1);
        const kept = await api?.takeNewThreadDraft(from);
        // Something was typed, chosen or asked since. The next save gives this one back.
        if (!kept || questionRef.current !== question || !isBlank(pageRef.current)) return;
        if (!kept.draftId) {
          if (kept.problem) tell(kept.problem);
          return;
        }
        const { draftId: id, prompt = "", attachments = [], problem, ...rest } = kept;
        // A save leaves out what is the same, so main keeps also those that did not come back.
        draftRef.current = { id, kept: true, attachments };
        startMessage();
        show({ ...rest, prompt, attachments });
        savedRef.current = pageRef.current;
        if (problem) tell(problem);
      },
    }),
    [api, pageRef, save, startMessage, tell],
  );
}
