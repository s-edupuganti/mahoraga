import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import type { SessionRef } from "@pi-gui/session-driver/types";
import type { ComposerDraftSyncSource, DesktopAppState } from "../../../../contracts/desktop-state";
import type { DraftTarget, PiDesktopApi } from "../../../../contracts/ipc";
import { withBoxChange } from "../../../../contracts/composer-commands";

/**
 * Persist/state/command restore saved or submitted text, and so does a selection: here it is a click
 * on the thread that is open already. They must not overwrite a newer local edit.
 */
export function shouldAdoptComposerSnapshot(
  source: ComposerDraftSyncSource | undefined,
  localEditPending: boolean,
): boolean {
  if (!localEditPending) {
    return true;
  }
  return (
    source !== "persist" && source !== "state" && source !== "command" && source !== "selection"
  );
}

/** Saves 350 ms after the last key, but never later than a second after the first unsaved one. */
export function draftSaveDelay(unsavedSince: number): number {
  return Math.max(0, Math.min(350, unsavedSince + 1_000 - performance.now()));
}

interface UseComposerDraftSyncParams {
  readonly api: PiDesktopApi | undefined;
  readonly snapshot: DesktopAppState | null;
  /** The task whose draft the composer shows. */
  readonly selectedSession: SessionRef | null;
}

interface PendingComposerDraftWrite {
  readonly draft: string;
  readonly generation: number;
  readonly sessionKey: string;
  readonly target: DraftTarget;
}

/**
 * Owns the session composer draft: local state mirrored into a ref, hydration from the
 * persisted snapshot (respecting the sync nonce/source), a debounced write-back, and a
 * flush so a pending write lands before the active session changes.
 */
export function useComposerDraftSync(params: UseComposerDraftSyncParams) {
  const { api, snapshot, selectedSession } = params;
  const selectedSessionKey = selectedSession
    ? `${selectedSession.workspaceId}:${selectedSession.sessionId}`
    : "";
  const [composerDraft, setComposerDraftState] = useState("");
  const composerDraftRef = useRef("");
  const hydratedComposerSessionKeyRef = useRef("");
  const hydratedSessionRef = useRef(selectedSession);
  const handledComposerSyncNonceRef = useRef(0);
  /** The newest change of the box by main that is done here too. */
  const seenBoxChangeRef = useRef(0);
  /** What the page would rather show than the text that it sent, by that text. */
  const sentAsRef = useRef(new Map<string, () => string>());
  const localEditGenerationRef = useRef(0);
  const acknowledgedLocalEditGenerationRef = useRef(0);
  const inFlightComposerDraftWritesRef = useRef(
    /** With whether main has it now. */
    new Map<PendingComposerDraftWrite, Promise<boolean>>(),
  );
  const pendingComposerDraftRef = useRef<PendingComposerDraftWrite | null>(null);
  const composerDraftWriteTimerRef = useRef<number | null>(null);
  const flushComposerDraftRef = useRef<() => void>(() => {});
  const currentSessionKeyRef = useRef(selectedSessionKey);
  currentSessionKeyRef.current = selectedSessionKey;
  const unsavedSinceRef = useRef(0);
  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;
  const flushComposerDraftAsyncRef = useRef<(target: SessionRef) => Promise<void>>(async () => {});

  composerDraftRef.current = composerDraft;
  const persistedComposerDraft = snapshot?.composerDraft ?? "";
  const setComposerDraft = useCallback((nextDraft: SetStateAction<string>) => {
    const currentDraft = composerDraftRef.current;
    const resolvedDraft = typeof nextDraft === "function" ? nextDraft(currentDraft) : nextDraft;
    if (resolvedDraft === currentDraft) {
      return;
    }
    composerDraftRef.current = resolvedDraft;
    localEditGenerationRef.current += 1;
    setComposerDraftState(resolvedDraft);
  }, []);

  useEffect(() => {
    if (!snapshot) {
      return;
    }

    if (hydratedComposerSessionKeyRef.current !== selectedSessionKey) {
      // Main can change the task too, for a notification or the small Stop bar. Then nothing has
      // saved the last edit of the one before.
      const left = {
        draft: composerDraftRef.current,
        generation: localEditGenerationRef.current,
        sessionKey: hydratedComposerSessionKeyRef.current,
        target: hydratedSessionRef.current,
      };
      const isOnItsWay = [...inFlightComposerDraftWritesRef.current.keys()].some(
        ({ generation }) => generation === left.generation,
      );
      if (
        left.target &&
        left.generation > acknowledgedLocalEditGenerationRef.current &&
        !isOnItsWay
      ) {
        persistComposerDraft({ ...left, target: left.target });
      }
      hydratedSessionRef.current = selectedSessionRef.current;
      hydratedComposerSessionKeyRef.current = selectedSessionKey;
      sentAsRef.current.clear();
      seenBoxChangeRef.current = snapshot.boxChanges?.at(-1)?.nonce ?? 0;
      handledComposerSyncNonceRef.current = snapshot.composerDraftSyncNonce;
      acknowledgedLocalEditGenerationRef.current = localEditGenerationRef.current;
      pendingComposerDraftRef.current = null;
      composerDraftRef.current = snapshot.composerDraft;
      setComposerDraftState(snapshot.composerDraft);
      return;
    }

    // To what the box shows by now, which main may not know yet.
    const applyBoxChanges = () => {
      for (const change of snapshot.boxChanges ?? []) {
        if (change.nonce <= seenBoxChangeRef.current) continue;
        seenBoxChangeRef.current = change.nonce;
        const sentAs = change.taken ? undefined : sentAsRef.current.get(change.text);
        const text = sentAs?.() ?? change.text;
        if (sentAs) sentAsRef.current.delete(change.text);
        setComposerDraft((box) => withBoxChange(box, { ...change, text }));
      }
    };
    if (snapshot.composerDraftSyncNonce === handledComposerSyncNonceRef.current) {
      applyBoxChanges();
      return;
    }

    handledComposerSyncNonceRef.current = snapshot.composerDraftSyncNonce;
    const localEditPending =
      localEditGenerationRef.current > acknowledgedLocalEditGenerationRef.current;
    if (!shouldAdoptComposerSnapshot(snapshot.composerDraftSyncSource, localEditPending)) {
      applyBoxChanges();
      return;
    }

    seenBoxChangeRef.current = snapshot.boxChanges?.at(-1)?.nonce ?? 0;
    acknowledgedLocalEditGenerationRef.current = localEditGenerationRef.current;
    pendingComposerDraftRef.current = null;
    composerDraftRef.current = snapshot.composerDraft;
    setComposerDraftState(snapshot.composerDraft);
  }, [
    selectedSessionKey,
    snapshot?.composerDraft,
    snapshot?.composerDraftSyncNonce,
    snapshot?.composerDraftSyncSource,
    snapshot?.boxChanges,
  ]);

  const persistComposerDraft = (write: PendingComposerDraftWrite) => {
    if (!api) {
      return;
    }
    const completion = api.updateComposerDraft(write.draft, write.target).then(
      (state) => {
        inFlightComposerDraftWritesRef.current.delete(write);
        const hasOtherWriteForSession = [...inFlightComposerDraftWritesRef.current.keys()].some(
          (candidate) => candidate.sessionKey === write.sessionKey,
        );
        if (
          write.sessionKey === currentSessionKeyRef.current &&
          write.generation === localEditGenerationRef.current &&
          state.composerDraft === write.draft &&
          !hasOtherWriteForSession
        ) {
          acknowledgedLocalEditGenerationRef.current = write.generation;
        }
        return true;
      },
      () => {
        inFlightComposerDraftWritesRef.current.delete(write);
        return false;
      },
    );
    inFlightComposerDraftWritesRef.current.set(write, completion);
  };

  useEffect(() => {
    const generation = localEditGenerationRef.current;
    if (generation <= acknowledgedLocalEditGenerationRef.current) {
      pendingComposerDraftRef.current = null;
      return undefined;
    }
    if (!api || !selectedSession) {
      return undefined;
    }

    const inFlightWritesForSession = [...inFlightComposerDraftWritesRef.current.keys()].filter(
      (write) => write.sessionKey === selectedSessionKey,
    );
    if (composerDraft === persistedComposerDraft && inFlightWritesForSession.length === 0) {
      acknowledgedLocalEditGenerationRef.current = generation;
      pendingComposerDraftRef.current = null;
      return undefined;
    }
    if (
      inFlightWritesForSession.some(
        (write) => write.generation === generation && write.draft === composerDraft,
      )
    ) {
      pendingComposerDraftRef.current = null;
      return undefined;
    }

    const pendingWrite = {
      draft: composerDraft,
      generation,
      sessionKey: selectedSessionKey,
      target: { ...selectedSession, seen: seenBoxChangeRef.current },
    } satisfies PendingComposerDraftWrite;
    // Another task's edit, or one that a flush took, starts its own wait.
    const unsaved = pendingComposerDraftRef.current;
    if (unsaved?.sessionKey !== selectedSessionKey) unsavedSinceRef.current = performance.now();
    pendingComposerDraftRef.current = pendingWrite;
    const timeout = window.setTimeout(() => {
      composerDraftWriteTimerRef.current = null;
      if (pendingComposerDraftRef.current === pendingWrite) {
        pendingComposerDraftRef.current = null;
      }
      persistComposerDraft(pendingWrite);
    }, draftSaveDelay(unsavedSinceRef.current));
    composerDraftWriteTimerRef.current = timeout;

    // Only the timer is cancelled here (each keystroke reschedules it); the pending value stays in
    // pendingComposerDraftRef so a session switch can flush it before the active session changes.
    return () => {
      window.clearTimeout(timeout);
      composerDraftWriteTimerRef.current = null;
    };
  }, [api, composerDraft, persistedComposerDraft, selectedSession, selectedSessionKey]);

  useEffect(() => () => flushComposerDraftRef.current(), []);

  const flushComposerDraft = () => {
    if (composerDraftWriteTimerRef.current !== null) {
      window.clearTimeout(composerDraftWriteTimerRef.current);
      composerDraftWriteTimerRef.current = null;
    }
    const pending = pendingComposerDraftRef.current;
    pendingComposerDraftRef.current = null;
    if (pending !== null) {
      persistComposerDraft(pending);
    }
  };
  flushComposerDraftRef.current = flushComposerDraft;

  // Main asks before the window closes or the app quits, then waits (bounded) for the
  // returned promise, so the debounced draft lands before the store's final flush.
  useEffect(
    () =>
      api?.onPendingComposerDraftFlush(async () => {
        let isSaved = true;
        flushComposerDraftRef.current();
        // An edit React has not committed yet has no pending write, so also save the latest
        // text for the open task, after that task's earlier writes.
        const target = selectedSessionRef.current;
        if (target && localEditGenerationRef.current > acknowledgedLocalEditGenerationRef.current) {
          // At once too: the earlier writes can be waiting for a command that takes longer than this.
          void api
            .persistComposerDraft({ target, draft: composerDraftRef.current })
            .catch(() => undefined);
          await flushComposerDraftAsyncRef.current(target).catch((error: unknown) => {
            console.error("[renderer] saving the draft before shutdown failed", error);
            isSaved = false;
          });
        }
        const others = await Promise.allSettled(inFlightComposerDraftWritesRef.current.values());
        if (!isSaved || others.some((write) => write.status === "rejected" || !write.value))
          throw new Error("The draft could not be saved.");
      }),
    [api],
  );

  const flushComposerDraftAsync = useCallback(
    async (target: SessionRef): Promise<void> => {
      if (!api) throw new Error("The desktop connection is unavailable.");
      const sessionKey = `${target.workspaceId}:${target.sessionId}`;
      const requireCurrentSession = () => {
        if (
          currentSessionKeyRef.current !== sessionKey ||
          hydratedComposerSessionKeyRef.current !== sessionKey
        )
          throw new Error("The task changed before its draft could be saved.");
      };
      const cancelPendingWrite = () => {
        if (composerDraftWriteTimerRef.current !== null) {
          window.clearTimeout(composerDraftWriteTimerRef.current);
          composerDraftWriteTimerRef.current = null;
        }
        pendingComposerDraftRef.current = null;
      };
      // A task-creating host action must not overtake an older debounced write or lose an
      // edit made while saving. Every explicit write stays bound to the original task.
      for (;;) {
        requireCurrentSession();
        cancelPendingWrite();
        // Keep the latest edit flushable if ordinary task navigation happens while an
        // older write is still completing. Its existing pre-navigation flush owns that case.
        pendingComposerDraftRef.current = {
          draft: composerDraftRef.current,
          generation: localEditGenerationRef.current,
          sessionKey,
          target: { ...target, seen: seenBoxChangeRef.current },
        };
        const earlierWrites = [...inFlightComposerDraftWritesRef.current.entries()]
          .filter(([write]) => write.sessionKey === sessionKey)
          .map(([, completion]) => completion);
        await Promise.allSettled(earlierWrites);
        requireCurrentSession();
        cancelPendingWrite();
        const generation = localEditGenerationRef.current;
        const draft = composerDraftRef.current;
        const pendingWrite = {
          draft,
          generation,
          sessionKey,
          target: { ...target, seen: seenBoxChangeRef.current },
        };
        pendingComposerDraftRef.current = pendingWrite;
        const completion = api
          .persistComposerDraft({ target: pendingWrite.target, draft })
          .then(() => true);
        inFlightComposerDraftWritesRef.current.set(pendingWrite, completion);
        try {
          await completion;
        } finally {
          inFlightComposerDraftWritesRef.current.delete(pendingWrite);
        }
        requireCurrentSession();
        if (
          generation === localEditGenerationRef.current &&
          draft === composerDraftRef.current &&
          ![...inFlightComposerDraftWritesRef.current.keys()].some(
            (write) => write.sessionKey === sessionKey,
          )
        ) {
          cancelPendingWrite();
          acknowledgedLocalEditGenerationRef.current = generation;
          return;
        }
      }
    },
    [api],
  );

  flushComposerDraftAsyncRef.current = flushComposerDraftAsync;

  return {
    composerDraft,
    setComposerDraft,
    composerDraftRef,
    sentAsRef,
    flushComposerDraft,
    flushComposerDraftAsync,
  };
}
