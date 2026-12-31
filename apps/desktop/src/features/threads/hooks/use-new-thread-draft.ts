import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import type { ComposerAttachment, StartThreadInput } from "../../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import { draftSaveDelay } from "../../conversation/hooks/use-composer-draft-sync";

/** What is on the New thread page. The model and what follows only if chosen there. */
export type NewThreadPage = Omit<StartThreadInput, "draftId"> & {
  readonly prompt: string;
  readonly attachments: readonly ComposerAttachment[];
};

type Message = Pick<NewThreadPage, "prompt" | "attachments">;

export const isBlank = (page: Message) => !page.prompt.trim() && page.attachments.length === 0;
const isSame = (one: Message, other: Message) =>
  one.prompt === other.prompt && one.attachments === other.attachments;

interface Draft {
  readonly id: string;
  kept: boolean;
  /** Those that main has already. */
  attachments?: unknown;
  /** What a thread was being started with when this was written instead. */
  insteadOf?: string | undefined;
}
const newDraft = (insteadOf?: string): Draft => ({
  id: crypto.randomUUID(),
  kept: false,
  insteadOf,
});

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
  const messageRef = useRef({});
  const questionRef = useRef(0);
  /** What a thread is being started with. Only what is written on since then is still a draft. */
  const startedRef = useRef<Message | undefined>(undefined);
  const unsavedSinceRef = useRef<number | undefined>(undefined);
  const timerRef = useRef<number | undefined>(undefined);
  const savingRef = useRef(new Set<Promise<void>>());

  const save = useCallback(() => {
    window.clearTimeout(timerRef.current);
    if (!api || unsavedSinceRef.current === undefined) return;
    const { attachments, ...rest } = pageRef.current;
    if (!rest.rootWorkspaceId) return;
    unsavedSinceRef.current = undefined;
    if (startedRef.current) {
      if (isSame(startedRef.current, { ...rest, attachments })) return;
      // The first one goes once it is sent, and must not take this with it.
      startedRef.current = undefined;
      draftRef.current = newDraft(draftRef.current!.id);
    }
    const draft = draftRef.current!;
    const blank = isBlank({ ...rest, attachments });
    const { insteadOf } = draft;
    if (blank && !draft.kept && !insteadOf) return;
    const same = draft.attachments === attachments;
    draft.kept = !blank;
    draft.attachments = attachments;
    const saving = api
      .saveNewThreadDraft({
        ...rest,
        draftId: draft.id,
        ...(same ? {} : { attachments }),
        ...(insteadOf ? { insteadOf } : {}),
      })
      .then((problem) => {
        draft.insteadOf = undefined;
        if (problem && draftRef.current === draft) tell(problem);
      })
      .catch((error: unknown) => {
        // The next save has to bring everything, and to clear what may be there.
        draft.kept = true;
        draft.attachments = undefined;
        console.error("[renderer] keeping the first message of a new thread failed", error);
      })
      .finally(() => savingRef.current.delete(saving));
    savingRef.current.add(saving);
  }, [api, pageRef, tell]);

  useEffect(() => {
    if (isBlank(page) && !draftRef.current?.kept) return undefined;
    const since = (unsavedSinceRef.current ??= performance.now());
    if (isBlank(page)) {
      save();
      return undefined;
    }
    timerRef.current = window.setTimeout(save, draftSaveDelay(since));
    return () => window.clearTimeout(timerRef.current);
  }, [page, save]);

  // Main asks before the window closes or the app quits, and waits for the save.
  useEffect(
    () =>
      api?.onPendingComposerDraftFlush(async () => {
        unsavedSinceRef.current ??= performance.now();
        save();
        await Promise.allSettled(savingRef.current);
      }),
    [api, save],
  );

  return useMemo(
    () => ({
      save,
      /** Returns the id of what a thread is being started with. */
      start: (sent: Message): string => {
        if (isSame(sent, pageRef.current)) save();
        startedRef.current = sent;
        return draftRef.current!.id;
      },
      /** The page is a draft like any other again. Saved now, so that main drops older words. */
      notStarted: () => {
        if (startedRef.current && isSame(startedRef.current, pageRef.current))
          startedRef.current = undefined;
        unsavedSinceRef.current ??= performance.now();
        save();
        startedRef.current = undefined;
      },
      /** Whether the page has more than the thread was started with. If so, that is kept. */
      keepMore: (): boolean => {
        if (startedRef.current && isSame(startedRef.current, pageRef.current)) return false;
        unsavedSinceRef.current ??= performance.now();
        save();
        return true;
      },
      message: (): object => messageRef.current,
      /** What is on the page from now on is another message. */
      startAnother: () => {
        window.clearTimeout(timerRef.current);
        unsavedSinceRef.current = undefined;
        startedRef.current = undefined;
        draftRef.current = newDraft();
        messageRef.current = {};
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
        if (!kept?.draftId || questionRef.current !== question || !isBlank(pageRef.current)) return;
        const { draftId: id, prompt = "", attachments = [], problem, ...rest } = kept;
        // A save leaves out what is the same, so main keeps also those that did not come back.
        draftRef.current = { id, kept: true, attachments };
        messageRef.current = {};
        show({ ...rest, prompt, attachments });
        if (problem) tell(problem);
      },
    }),
    [api, pageRef, save, tell],
  );
}
