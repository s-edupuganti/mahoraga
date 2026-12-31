import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ComposerAttachment, StartThreadInput } from "../../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import { draftSaveDelay } from "../../conversation/hooks/use-composer-draft-sync";

/** What is on the New thread page. The model and what follows only if chosen there. */
export type NewThreadPage = Omit<StartThreadInput, "draftId"> & {
  readonly prompt: string;
  readonly attachments: readonly ComposerAttachment[];
};

const isBlank = (page: NewThreadPage) => !page.prompt.trim() && page.attachments.length === 0;

/**
 * Keeps what is on the New thread page until it is sent or cleared. `latest` is read when it is
 * saved, so an edit that React has not shown yet counts too.
 */
export function useNewThreadDraft(
  api: PiDesktopApi | undefined,
  page: NewThreadPage,
  latest: () => NewThreadPage,
) {
  const draftRef = useRef<{ id: string; kept: boolean; attachments?: unknown } | null>(null);
  draftRef.current ??= { id: crypto.randomUUID(), kept: false };
  const latestRef = useRef(latest);
  latestRef.current = latest;
  const unsavedSinceRef = useRef<number | undefined>(undefined);
  const timerRef = useRef<number | undefined>(undefined);
  const savingRef = useRef(new Set<Promise<void>>());

  const save = useCallback(() => {
    window.clearTimeout(timerRef.current);
    const draft = draftRef.current;
    if (!api || !draft || unsavedSinceRef.current === undefined) return;
    const { attachments, ...rest } = latestRef.current();
    if (!rest.rootWorkspaceId) return;
    unsavedSinceRef.current = undefined;
    const blank = isBlank({ ...rest, attachments });
    if (blank && !draft.kept) return;
    const same = draft.attachments === attachments;
    draft.kept = !blank;
    draft.attachments = attachments;
    const saving = api
      .saveNewThreadDraft({ ...rest, draftId: draft.id, ...(same ? {} : { attachments }) })
      .catch((error: unknown) => {
        // The next save has to bring everything, and to clear what may be there.
        draft.kept = true;
        draft.attachments = undefined;
        console.error("[renderer] keeping the first message of a new thread failed", error);
      })
      .finally(() => savingRef.current.delete(saving));
    savingRef.current.add(saving);
  }, [api]);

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
      /** Keeps what is on the page now, whether or not it changed since the last save. */
      saveAll: () => {
        unsavedSinceRef.current ??= performance.now();
        save();
      },
      id: () => draftRef.current!.id,
      isBlank: () => isBlank(latestRef.current()),
      /** What is on the page from now on is another message. */
      startAnother: () => {
        window.clearTimeout(timerRef.current);
        unsavedSinceRef.current = undefined;
        draftRef.current = { id: crypto.randomUUID(), kept: false };
      },
      /** A kept message that no window shows. `show` puts it on the page. */
      bringBack: async (
        from: Parameters<PiDesktopApi["takeNewThreadDraft"]>[0],
        show: (kept: NewThreadPage, attachmentsUnread: boolean) => void,
      ): Promise<void> => {
        const before = draftRef.current;
        const kept = await api?.takeNewThreadDraft(from);
        // Something was typed or opened meanwhile. The next save gives the other one back.
        if (!kept?.draftId || draftRef.current !== before || !isBlank(latestRef.current())) return;
        const { draftId: id, prompt = "", attachments = [], ...rest } = kept;
        // Also when none could be read: a save leaves out what is the same, so main keeps them.
        draftRef.current = { id, kept: true, attachments };
        show({ ...rest, prompt, attachments }, kept.attachments === undefined);
      },
    }),
    [api, save],
  );
}
