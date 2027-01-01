import {
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type SetStateAction,
  useRef,
  useState,
} from "react";
import {
  type ComposerImageAttachment,
  type DesktopAppState,
  type SessionRecord,
  type WorkspaceRecord,
  type WorkspaceSessionTarget,
} from "../../../../contracts/desktop-state";
import type { ClipboardImageRead } from "../../../../contracts/composer-attachments";
import { updateSnapshot } from "../../../app/desktop-app-state";
import {
  ADDED_TOO_LATE,
  extractFilesFromDataTransfer,
  extractImageFilesFromClipboardData,
  handleClipboardImageShortcut,
  readComposerAttachmentsFromFiles,
} from "../composer-attachments";
import { parseTreeComposerCommand } from "../composer-commands";
import { formatAnnotatedPrompt } from "../annotations/annotation-prompt";
import type { TranscriptAnnotations } from "../annotations/use-transcript-annotations";
import type { PiDesktopApi, RunTarget } from "../../../../contracts/ipc";

interface UseSessionComposerParams {
  readonly api: PiDesktopApi | undefined;
  readonly snapshot: DesktopAppState | null;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly selectedWorkspace: WorkspaceRecord | undefined;
  readonly selectedSession: SessionRecord | undefined;
  readonly composerDraft: string;
  readonly setComposerDraft: Dispatch<SetStateAction<string>>;
  readonly composerDraftRef: MutableRefObject<string>;
  /** What to show in the box, by the text that was sent, if that comes back. */
  readonly sentAsRef: MutableRefObject<Map<string, () => string>>;
  /** Sends a debounced draft write now, so it cannot land after a host action that replaces the draft. */
  readonly flushComposerDraft: () => void;
  readonly composerRef: MutableRefObject<HTMLTextAreaElement | null>;
  readonly requiresModelSelection: boolean;
  readonly jumpToLatest: () => void;
  readonly openTreeModal: () => void;
  readonly handleMentionKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  readonly handleSlashKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  readonly newThreadComposerRef: MutableRefObject<HTMLTextAreaElement | null>;
  readonly appendNewThreadAttachment: (attachment: ComposerImageAttachment) => void;
  readonly onNewThreadComposerError: (message: string) => void;
  readonly annotations: TranscriptAnnotations;
}

const EMPTY_ID_SET: ReadonlySet<string> = new Set();

export function useSessionComposer(params: UseSessionComposerParams) {
  const {
    api,
    snapshot,
    setSnapshot,
    selectedWorkspace,
    selectedSession,
    composerDraft,
    setComposerDraft,
    composerDraftRef,
    sentAsRef,
    flushComposerDraft,
    composerRef,
    requiresModelSelection,
    jumpToLatest,
    openTreeModal,
    handleMentionKeyDown,
    handleSlashKeyDown,
    newThreadComposerRef,
    appendNewThreadAttachment,
    onNewThreadComposerError,
    annotations,
  } = params;

  // Attachments optimistically hidden while their submit is in flight. Scoped to the
  // submitted ids (not a blanket flag) because the submit IPC resolves only after the
  // whole agent turn finishes; a blanket flag hid every attachment added mid-run.
  const [submittedAttachmentIds, setSubmittedAttachmentIds] =
    useState<ReadonlySet<string>>(EMPTY_ID_SET);
  const shownSessionIdRef = useRef(selectedSession?.id);
  shownSessionIdRef.current = selectedSession?.id;
  const snapshotAttachments = snapshot?.composerAttachments ?? [];
  const composerAttachments =
    submittedAttachmentIds.size === 0
      ? snapshotAttachments
      : snapshotAttachments.filter((attachment) => !submittedAttachmentIds.has(attachment.id));

  const clearSubmittedAttachmentIds = (submittedIds: ReadonlySet<string>) => {
    // Only clear this submit's ids; a newer overlapping submit may own the state now.
    setSubmittedAttachmentIds((current) => (current === submittedIds ? EMPTY_ID_SET : current));
  };

  /** The thread that this page shows. Main may have moved the window to another one already. */
  const shown: WorkspaceSessionTarget | null =
    selectedWorkspace && selectedSession
      ? { workspaceId: selectedWorkspace.id, sessionId: selectedSession.id }
      : null;
  const stopTarget: RunTarget | null =
    shown && selectedSession?.status === "running"
      ? { ...shown, runId: selectedSession.runId }
      : null;
  const stopCurrentRun = () => {
    if (!api || !stopTarget) return;
    void updateSnapshot(setSnapshot, () => api.cancelCurrentRun(stopTarget)).catch(
      (error: unknown) => {
        console.error("[renderer] cancelCurrentRun failed", error);
      },
    );
  };

  // Counted, as a picture can be sent without a word: then the text in the box stays the same.
  const [sentCount, setSentCount] = useState(0);
  const boxMessage = `${snapshot?.editingQueuedMessageId ?? ""}:${sentCount}`;

  // The waiting message whose change was just sent. What is sent before the answer is a new one.
  const changedMessageIdRef = useRef<string | undefined>(undefined);

  const submitComposerDraft = (options: { readonly deliverAs?: "steer" | "followUp" } = {}) => {
    if (!api || !shown || !selectedSession) {
      return;
    }

    const hasComposerInput =
      composerDraft.trim().length > 0 ||
      composerAttachments.length > 0 ||
      annotations.list.length > 0;
    if (!hasComposerInput) {
      return;
    }
    if (requiresModelSelection) {
      return;
    }

    const treeCommand = parseTreeComposerCommand(composerDraft);
    if (treeCommand?.type === "error") {
      setSnapshot((current) =>
        current
          ? {
              ...current,
              lastError: treeCommand.message,
            }
          : current,
      );
      return;
    }
    if (treeCommand?.type === "tree") {
      openTreeModal();
      return;
    }

    const previousDraft = composerDraft;
    // A slash command keeps its annotations for the next message rather than breaking the command.
    const sentAnnotations = composerDraft.trimStart().startsWith("/") ? null : annotations.take();
    const text = sentAnnotations?.taken.length
      ? formatAnnotatedPrompt(sentAnnotations.taken, previousDraft)
      : previousDraft;
    setComposerDraft("");
    setSentCount((count) => count + 1);
    // Who sends wants to see it arrive, also when they have read further up.
    jumpToLatest();
    if (text !== previousDraft) {
      // If it comes back, its annotations do so as such, and not as a part of the text.
      sentAsRef.current.set(text, () => {
        sentAnnotations?.undo();
        return previousDraft;
      });
    }
    const submittedIds = new Set(composerAttachments.map((attachment) => attachment.id));
    if (submittedIds.size > 0) {
      setSubmittedAttachmentIds(submittedIds);
    }
    const shownEdit = snapshot?.editingQueuedMessageId;
    const editing = shownEdit === changedMessageIdRef.current ? undefined : shownEdit;
    if (editing) changedMessageIdRef.current = editing;
    const answered = () => {
      if (editing) changedMessageIdRef.current = undefined;
      clearSubmittedAttachmentIds(submittedIds);
    };
    void (async () => {
      const { notSent } = await updateSnapshot(setSnapshot, () =>
        api.submitComposer(shown, text, {
          editing,
          ...(selectedSession.status === "running"
            ? { deliverAs: options.deliverAs ?? "followUp" }
            : {}),
        }),
      );
      if (!notSent) sentAsRef.current.delete(text);
      answered();
    })().catch(() => {
      if (composerDraftRef.current === "") {
        setComposerDraft(previousDraft);
      }
      sentAnnotations?.undo();
      answered();
    });
  };

  const handlePickAttachments = () => {
    if (!api || !shown) {
      return;
    }
    void updateSnapshot(setSnapshot, () => api.pickComposerAttachments(shown)).catch(
      (error: unknown) => {
        console.error("[renderer] pickComposerAttachments failed", error);
      },
    );
  };

  const handleRemoveAttachment = (attachmentId: string) => {
    if (!api || !shown) {
      return;
    }
    void updateSnapshot(setSnapshot, () => api.removeComposerAttachment(shown, attachmentId)).catch(
      (error: unknown) => {
        console.error("[renderer] removeComposerAttachment failed", error);
      },
    );
  };

  const handleEditQueuedMessage = (messageId: string) => {
    if (!api || !shown) {
      return;
    }
    flushComposerDraft();
    void updateSnapshot(setSnapshot, () => api.editQueuedComposerMessage(shown, messageId))
      .then(() => {
        composerRef.current?.focus();
      })
      .catch((error: unknown) => {
        console.error("[renderer] editQueuedComposerMessage failed", error);
      });
  };

  const handleCancelQueuedEdit = () => {
    if (!api || !shown) {
      return;
    }
    flushComposerDraft();
    void updateSnapshot(setSnapshot, () => api.cancelQueuedComposerEdit(shown))
      .then(() => {
        composerRef.current?.focus();
      })
      .catch((error: unknown) => {
        console.error("[renderer] cancelQueuedComposerEdit failed", error);
      });
  };

  const handleRemoveQueuedMessage = (messageId: string) => {
    if (!api || !shown) {
      return;
    }
    flushComposerDraft();
    void updateSnapshot(setSnapshot, () => api.removeQueuedComposerMessage(shown, messageId)).catch(
      (error: unknown) => {
        console.error("[renderer] removeQueuedComposerMessage failed", error);
      },
    );
  };

  const handleSteerQueuedMessage = (messageId: string) => {
    if (!api || !shown) {
      return;
    }
    void updateSnapshot(setSnapshot, () => api.steerQueuedComposerMessage(shown, messageId)).catch(
      (error: unknown) => {
        console.error("[renderer] steerQueuedComposerMessage failed", error);
      },
    );
  };

  const handleImagePaste = (
    event: ClipboardEvent<HTMLDivElement>,
    onFiles: (files: File[]) => void,
  ) => {
    const files = extractImageFilesFromClipboardData(event.clipboardData);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    onFiles(files);
  };

  const handleAttachmentDrop = (
    event: DragEvent<HTMLDivElement>,
    onFiles: (files: File[]) => void,
  ) => {
    event.preventDefault();
    const files = extractFilesFromDataTransfer(event.dataTransfer);
    if (files.length === 0) {
      return;
    }
    onFiles(files);
  };

  async function addAttachmentsToSessionComposer(files: File[]) {
    if (!api || !shown) {
      return;
    }
    const valid = await readComposerAttachmentsFromFiles(
      files,
      snapshot?.composerAttachments ?? [],
    );
    if (valid.length === 0) {
      return;
    }
    // Nobody would see them land in a thread that is not shown any more.
    if (shownSessionIdRef.current !== shown.sessionId) throw new Error(ADDED_TOO_LATE);
    void updateSnapshot(setSnapshot, () => api.addComposerAttachments(shown, valid)).catch(
      (error: unknown) => {
        console.error("[renderer] addComposerAttachments failed", error);
      },
    );
  }

  const handleComposerPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    handleImagePaste(event, (files) => {
      void addAttachmentsToSessionComposer(files).catch((error: unknown) => {
        setComposerLimitError(error);
        console.error("[renderer] addAttachmentsToSessionComposer failed", error);
      });
    });
  };

  const handleComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    handleAttachmentDrop(event, (files) => {
      void addAttachmentsToSessionComposer(files).catch((error: unknown) => {
        setComposerLimitError(error);
        console.error("[renderer] addAttachmentsToSessionComposer failed", error);
      });
    });
  };

  function setComposerLimitError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    setSnapshot((current) => (current ? { ...current, lastError: message } : current));
  }

  function handlePastedClipboardImage(clipboardImage: ClipboardImageRead) {
    if (!clipboardImage.ok) {
      if (!clipboardImage.message) {
        return;
      }
      if (document.activeElement === newThreadComposerRef.current) {
        onNewThreadComposerError(clipboardImage.message);
        return;
      }
      setComposerLimitError(clipboardImage.message);
      return;
    }
    const activeElement = document.activeElement;
    if (activeElement === composerRef.current) {
      if (!api || !shown) {
        return;
      }
      void updateSnapshot(setSnapshot, () =>
        api.addComposerAttachments(shown, [clipboardImage.attachment]),
      ).catch((error: unknown) => {
        console.error("[renderer] addComposerAttachments failed", error);
      });
      return;
    }

    if (activeElement === newThreadComposerRef.current) {
      appendNewThreadAttachment(clipboardImage.attachment);
    }
  }

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      handleClipboardImageShortcut(
        event,
        api?.readClipboardImage,
        (clipboardImage) => {
          if (!api || !shown) {
            return;
          }
          void updateSnapshot(setSnapshot, () =>
            api.addComposerAttachments(shown, [clipboardImage]),
          ).catch((error: unknown) => {
            console.error("[renderer] addComposerAttachments failed", error);
          });
        },
        setComposerLimitError,
      )
    ) {
      return;
    }

    if (handleMentionKeyDown(event)) {
      return;
    }

    if (handleSlashKeyDown(event)) {
      return;
    }

    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      selectedSession?.status === "running"
    ) {
      event.preventDefault();
      submitComposerDraft({ deliverAs: event.metaKey || event.ctrlKey ? "steer" : "followUp" });
      return;
    }

    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }

    event.preventDefault();
    if (
      !composerDraft.trim() &&
      composerAttachments.length === 0 &&
      annotations.list.length === 0
    ) {
      return;
    }
    if (requiresModelSelection) {
      return;
    }

    submitComposerDraft();
  };

  return {
    boxMessage,
    composerAttachments,
    submitComposerDraft,
    stopTarget,
    stopCurrentRun,
    handlePickAttachments,
    handleRemoveAttachment,
    handleEditQueuedMessage,
    handleCancelQueuedEdit,
    handleRemoveQueuedMessage,
    handleSteerQueuedMessage,
    handleComposerPaste,
    handleComposerDrop,
    handlePastedClipboardImage,
    handleComposerKeyDown,
  };
}
