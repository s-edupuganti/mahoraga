import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type KeyboardEvent,
  type SetStateAction,
} from "react";
import {
  type AppView,
  type ComposerAttachment,
  type DesktopAppState,
  type NewThreadEnvironment,
  type StartThreadInput,
  type WorkspaceRecord,
} from "../../../../contracts/desktop-state";
import { acceptComposerAttachments } from "../../../../contracts/composer-attachments";
import { updateSnapshot } from "../../../app/desktop-app-state";
import {
  ADDED_TOO_LATE,
  extractFilesFromDataTransfer,
  extractImageFilesFromClipboardData,
  handleClipboardImageShortcut,
  readComposerAttachmentsFromFiles,
} from "../../conversation/composer-attachments";
import { buildModelOptions, parseTreeComposerCommand } from "../../conversation/composer-commands";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import { deriveModelOnboardingState } from "../../settings/model-onboarding";
import { getEffectiveModelRuntime } from "../../settings/model-settings";
import type { SettingsSection } from "../../settings/settings-view";
import { useMentionMenu } from "../../conversation/hooks/use-mention-menu";
import { useSlashMenu } from "../../conversation/hooks/use-slash-menu";
import { resolveRepoWorkspaceId } from "../../../../contracts/workspace-roots";
import { isWithoutGit } from "../../../lib/without-git";
import type { OfferedEnvironment } from "../new-thread-view";
import {
  isBlank,
  useNewThreadDraft,
  type NewThreadPage,
  type PageMessage,
} from "./use-new-thread-draft";

/** All but the folder. Attachments of its own would make every blank page another one. */
const BLANK: Omit<NewThreadPage, "rootWorkspaceId"> = {
  environment: "local",
  worktreeIn: undefined,
  prompt: "",
  attachments: [],
  provider: undefined,
  modelId: undefined,
  thinkingLevel: undefined,
  // Flag edits on this surface, laid over the workspace's remembered defaults.
  extensionFlags: undefined,
};

const FIRST_IS_KEPT =
  "The message it was for is kept. It comes back when you open New thread while this page is empty.";

interface UseNewThreadControllerParams {
  readonly api: PiDesktopApi | undefined;
  readonly snapshot: DesktopAppState | null;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly rootWorkspace: WorkspaceRecord | undefined;
  readonly rootWorkspaceOptions: readonly WorkspaceRecord[];
  readonly visibleWorkspaces: readonly WorkspaceRecord[];
  readonly selectedWorkspace: WorkspaceRecord | undefined;
  readonly openSettings: (workspaceId?: string, section?: SettingsSection) => void;
  readonly flushComposerDraft: () => void;
}

export function useNewThreadController(params: UseNewThreadControllerParams) {
  const {
    api,
    snapshot,
    setSnapshot,
    rootWorkspace,
    rootWorkspaceOptions,
    visibleWorkspaces,
    selectedWorkspace,
    openSettings,
    flushComposerDraft,
  } = params;

  /** A picked folder that the app does not have yet, and the message that it was picked for. */
  const [pendingFolder, setPendingFolder] = useState<
    { id: string; message: PageMessage } | undefined
  >();
  const [page, setPageState] = useState<NewThreadPage>({ rootWorkspaceId: "", ...BLANK });
  /** What is on the page, also before React shows it. */
  const pageRef = useRef(page);
  const setPage = useCallback((change: Partial<NewThreadPage>) => {
    const next = { ...pageRef.current, ...change };
    const keys = Object.keys(change) as (keyof NewThreadPage)[];
    if (keys.every((key) => next[key] === pageRef.current[key])) return;
    pageRef.current = next;
    setPageState(next);
  }, []);
  const [pageError, setComposerError] = useState<string | undefined>();
  // A successful draft reply must not dismiss a validation error on this page.
  const [draftProblem, setDraftProblem] = useState<string | undefined>();
  const draft = useNewThreadDraft(api, page, pageRef, setDraftProblem);
  const composerError = [pageError, draftProblem].filter(Boolean).join(" ") || undefined;
  const {
    rootWorkspaceId,
    environment,
    prompt,
    attachments,
    provider,
    modelId,
    thinkingLevel,
    extensionFlags: extensionFlagEdits,
  } = page;
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const previousActiveViewRef = useRef<AppView | null>(null);
  // Set while an in-app open is switching to New thread, so its chosen folder
  // is not replaced by the selected one when the view change arrives.
  const openedInAppRef = useRef(false);

  const workspace =
    rootWorkspaceOptions.find((entry) => entry.id === rootWorkspaceId) ?? rootWorkspaceOptions[0];
  // Only a person may give what was written for it to another folder.
  const folderGone =
    rootWorkspaceId !== "" &&
    rootWorkspaceOptions.length > 0 &&
    !rootWorkspaceOptions.some((entry) => entry.id === rootWorkspaceId);
  const runtime = snapshot ? getEffectiveModelRuntime(snapshot, workspace) : undefined;
  const defaultEnabled = buildModelOptions(runtime).some(
    (m) =>
      m.providerId === runtime?.settings.defaultProvider &&
      m.modelId === runtime?.settings.defaultModelId,
  );
  const resolvedProvider =
    provider ?? (defaultEnabled ? runtime?.settings.defaultProvider : undefined);
  const resolvedModelId =
    modelId ?? (defaultEnabled ? runtime?.settings.defaultModelId : undefined);
  const resolvedThinkingLevel = thinkingLevel ?? runtime?.settings.defaultThinkingLevel;
  const workspaceFlagDefaults = workspace
    ? snapshot?.extensionFlagsByWorkspace[workspace.id]
    : undefined;
  const extensionFlags = useMemo(
    () => ({ ...workspaceFlagDefaults, ...extensionFlagEdits }),
    [workspaceFlagDefaults, extensionFlagEdits],
  );
  /** What the person changes. The others only follow something else. */
  const choose = useCallback(
    (change: Partial<NewThreadPage>) => {
      draft.keepPage();
      setPage(change);
    },
    [draft, setPage],
  );
  const setPrompt = useCallback(
    (value: SetStateAction<string>) =>
      choose({ prompt: typeof value === "function" ? value(pageRef.current.prompt) : value }),
    [choose],
  );
  const setEnvironment = useCallback(
    (environment: NewThreadEnvironment) => choose({ environment, worktreeIn: undefined }),
    [choose],
  );
  const setProvider = useCallback((provider: string) => choose({ provider }), [choose]);
  const setModelId = useCallback((modelId: string) => choose({ modelId }), [choose]);
  const setThinkingLevel = useCallback(
    (thinkingLevel: string) => choose({ thinkingLevel }),
    [choose],
  );
  const setExtensionFlag = useCallback(
    (name: string, value: boolean | string) =>
      choose({ extensionFlags: { ...pageRef.current.extensionFlags, [name]: value } }),
    [choose],
  );
  const modelOnboarding = deriveModelOnboardingState(runtime, {
    provider: resolvedProvider,
    modelId: resolvedModelId,
  });

  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  }, []);

  const updatePrompt = useCallback(
    (value: SetStateAction<string>) => {
      setComposerError(undefined);
      setPrompt(value);
    },
    [setPrompt],
  );

  const appendAttachments = useCallback(
    (added: readonly ComposerAttachment[]) => {
      const current = pageRef.current.attachments;
      const accepted = acceptComposerAttachments(current, added);
      if (!accepted.ok) {
        setComposerError(accepted.error.message);
        return;
      }
      setComposerError(undefined);
      choose({ attachments: [...current, ...accepted.attachments] });
    },
    [choose],
  );
  const appendAttachment = useCallback(
    (attachment: ComposerAttachment) => appendAttachments([attachment]),
    [appendAttachments],
  );

  const addAttachments = useCallback(
    (files: File[], message = draft.message()) => {
      const isStillHere = () => {
        if (draft.message() === message) return true;
        setComposerError(ADDED_TOO_LATE);
        return false;
      };
      message.reading += 1;
      void readComposerAttachmentsFromFiles(files, pageRef.current.attachments)
        .then((added) => {
          if (!isStillHere()) return;
          if (added.length > 0) appendAttachments(added);
          else setComposerError("What you added could not be read.");
        })
        .catch((error: unknown) => {
          if (isStillHere())
            setComposerError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          message.reading -= 1;
        });
    },
    [appendAttachments, draft],
  );
  /** What is picked later is for the message that is on the page now. */
  const pickAttachments = useCallback(() => {
    const message = draft.message();
    return (files: File[]) => addAttachments(files, message);
  }, [addAttachments, draft]);

  const removeAttachment = useCallback(
    (attachmentId: string) =>
      choose({ attachments: pageRef.current.attachments.filter(({ id }) => id !== attachmentId) }),
    [choose],
  );

  // Each fresh New thread surface gets a generation, so a start still in flight from an
  // earlier surface neither blocks nor clears what the user types into this one.
  const surfaceGenerationRef = useRef(0);
  const startingGenerationRef = useRef<number | undefined>(undefined);
  const resetSurface = useCallback(
    (workspaceId?: string) => {
      draft.save();
      draft.startAnother();
      surfaceGenerationRef.current += 1;
      const nextWorkspaceId =
        (workspaceId &&
          (rootWorkspaceOptions.find((w) => w.id === workspaceId)?.id ||
            (snapshot ? resolveRepoWorkspaceId(snapshot.workspaces, workspaceId) : undefined))) ||
        rootWorkspace?.id ||
        visibleWorkspaces[0]?.id;
      setPage({ ...BLANK, ...(nextWorkspaceId ? { rootWorkspaceId: nextWorkspaceId } : {}) });
      setComposerError(undefined);
    },
    [draft, rootWorkspace?.id, rootWorkspaceOptions, setPage, snapshot, visibleWorkspaces],
  );

  /** Puts a kept first message on the page, which is blank until then. */
  const bringBackDraft = useCallback(
    (folder: string | undefined, onlyThere: boolean) => {
      draft
        .bringBack({ rootWorkspaceId: folder, onlyThere }, (kept) => setPage({ ...BLANK, ...kept }))
        .catch((error: unknown) => {
          console.error("[renderer] bringing back a first message failed", error);
        });
    },
    [draft, setPage],
  );

  /** `onlyThere` is for a click on one folder: a message kept for another one stays away. */
  const openSurface = useCallback(
    (workspaceId?: string, { onlyThere = false } = {}) => {
      // Save the outgoing conversation before the new-thread flow can change its selection.
      flushComposerDraft();
      setPendingFolder(undefined);
      const folder = snapshot
        ? resolveRepoWorkspaceId(snapshot.workspaces, workspaceId)
        : workspaceId;
      const starting = startingGenerationRef.current === surfaceGenerationRef.current;
      if (
        starting ||
        isBlank(pageRef.current) ||
        (onlyThere && folder !== pageRef.current.rootWorkspaceId)
      ) {
        resetSurface(workspaceId);
        bringBackDraft(folder, onlyThere);
      }
      openedInAppRef.current = true;
      if (api) {
        void updateSnapshot(setSnapshot, () => api.setActiveView("new-thread")).catch(
          (error: unknown) => {
            console.error("[renderer] setActiveView failed", error);
          },
        );
      }
    },
    [api, bringBackDraft, draft, flushComposerDraft, resetSurface, setSnapshot, snapshot],
  );

  const openPickedFolder = useCallback(
    (workspaceId: string) => {
      resetSurface();
      setPendingFolder({ id: workspaceId, message: draft.message() });
      openedInAppRef.current = true;
    },
    [draft, resetSurface],
  );

  const selectWorkspace = useCallback(
    (workspaceId: string) => {
      setPendingFolder(undefined);
      setComposerError(undefined);
      const { provider, modelId, thinkingLevel, extensionFlags } = BLANK;
      const { environment, rootWorkspaceId: from, worktreeIn: earlier = [] } = pageRef.current;
      const worktreeIn = environment === "worktree" ? [...earlier, from] : earlier;
      // In another folder without Git there is only the folder itself. One where Worktree was chosen
      // keeps that, whatever became of its Git.
      const isWorktree =
        worktreeIn.length > 0 &&
        (worktreeIn.includes(workspaceId) || !isWithoutGit(snapshot, workspaceId));
      choose({
        rootWorkspaceId: workspaceId,
        environment: isWorktree ? "worktree" : "local",
        worktreeIn,
        // From a folder that is gone the person moves all of it.
        ...(folderGone ? {} : { provider, modelId, thinkingLevel, extensionFlags }),
      });
    },
    [choose, folderGone, snapshot],
  );

  const slashMenu = useSlashMenu({
    composerDraft: prompt,
    setComposerDraft: updatePrompt,
    selectedRuntime: runtime,
    selectedModelRuntime: runtime,
    sessionCommands: [],
    commandCompatibility: [],
    selectedSessionKey: `new-thread:${workspace?.id ?? ""}`,
    selectedSession: undefined,
    selectedWorkspace: workspace,
    isRunning: false,
    api,
    setSnapshot,
    focusComposer,
    openSettings,
    updateSnapshot,
    allowTreeCommand: false,
    immediateCommandMode: "prefill",
    onSelectModelOption: (nextProvider, nextModelId) => {
      setProvider(nextProvider);
      setModelId(nextModelId);
    },
    onSelectThinkingOption: setThinkingLevel,
    onSelectLoginProvider: (providerId) => {
      if (!api || !workspace) {
        return;
      }
      void updateSnapshot(setSnapshot, () => api.loginProvider(workspace.id, providerId)).catch(
        (error: unknown) => {
          console.error("[renderer] loginProvider failed", error);
        },
      );
    },
    onSelectLogoutProvider: (providerId) => {
      if (!api || !workspace) {
        return;
      }
      void updateSnapshot(setSnapshot, () => api.logoutProvider(workspace.id, providerId)).catch(
        (error: unknown) => {
          console.error("[renderer] logoutProvider failed", error);
        },
      );
    },
  });

  const enableMentionExtension = useCallback(
    (filePath: string) => {
      if (!api || !workspace) {
        return Promise.resolve();
      }
      return updateSnapshot(setSnapshot, () =>
        api.setExtensionEnabled(workspace.id, filePath, true),
      ).then(() => undefined);
    },
    [api, setSnapshot, workspace],
  );

  const mentionMenu = useMentionMenu({
    composerDraft: prompt,
    setComposerDraft: setPrompt,
    composerRef,
    workspaceId: workspace?.id,
    runtime,
    api,
    onEnableExtension: enableMentionExtension,
  });

  const startThread = useCallback(() => {
    // The prompt clears only once the thread exists, so a second Enter or click before
    // then would otherwise start the same thread again (a worktree start takes seconds).
    const generation = surfaceGenerationRef.current;
    if (!api || startingGenerationRef.current === generation) {
      return;
    }
    const { rootWorkspaceId, environment, prompt, attachments } = pageRef.current;
    if (!rootWorkspaceId || folderGone || (!prompt.trim() && attachments.length === 0)) {
      return;
    }
    // Only the person may let it work in the folder itself. The page asks.
    if (environment === "worktree" && isWithoutGit(snapshot, rootWorkspaceId)) return;
    if (modelOnboarding.requiresModelSelection) {
      return;
    }
    if (draft.message().reading > 0) {
      setComposerError("A picture or file is still being read. Start again once it is here.");
      return;
    }
    const treeCommand = parseTreeComposerCommand(prompt);
    if (treeCommand?.type === "error") {
      setComposerError(treeCommand.message);
      return;
    }
    if (treeCommand?.type === "tree") {
      setComposerError("/tree is only available inside an existing session.");
      return;
    }
    const { draftId, isKept } = draft.start();
    const input: StartThreadInput = {
      rootWorkspaceId,
      environment,
      prompt,
      attachments,
      provider: resolvedProvider,
      modelId: resolvedModelId,
      thinkingLevel: resolvedThinkingLevel,
      ...(Object.keys(extensionFlags).length > 0 ? { extensionFlags } : {}),
      draftId,
    };
    const isHere = () => surfaceGenerationRef.current === generation;
    const notStarted = (why = "The thread could not be started.") => {
      const isOther = isHere() ? draft.startIsOver() : isKept();
      if (isHere() || isOther) setComposerError(isOther ? `${why} ${FIRST_IS_KEPT}` : why);
    };
    startingGenerationRef.current = generation;
    void updateSnapshot(setSnapshot, () => api.startThread(input))
      .then((state) => {
        // Main reports a thread it could not start in the state, and stays on this page.
        if (state.activeView === "new-thread") {
          notStarted(state.lastError);
          return;
        }
        if (!isHere() || draft.startIsOver()) return;
        draft.startAnother();
        setPage(BLANK);
      })
      .catch((error: unknown) => {
        notStarted(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (startingGenerationRef.current === generation) {
          startingGenerationRef.current = undefined;
        }
      });
  }, [
    api,
    draft,
    extensionFlags,
    folderGone,
    modelOnboarding.requiresModelSelection,
    resolvedModelId,
    resolvedProvider,
    resolvedThinkingLevel,
    setPage,
    setSnapshot,
    snapshot,
  ]);

  const handleComposerPaste = useCallback(
    (event: ClipboardEvent<HTMLDivElement>) => {
      const files = extractImageFilesFromClipboardData(event.clipboardData);
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      addAttachments(files);
    },
    [addAttachments],
  );

  const handleComposerDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const files = extractFilesFromDataTransfer(event.dataTransfer);
      if (files.length === 0) {
        return;
      }
      addAttachments(files);
    },
    [addAttachments],
  );

  const handleComposerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        handleClipboardImageShortcut(
          event,
          api?.readClipboardImage,
          appendAttachment,
          setComposerError,
        )
      ) {
        return;
      }

      if (mentionMenu.handleMentionKeyDown(event)) {
        return;
      }

      if (slashMenu.handleSlashKeyDown(event)) {
        return;
      }

      if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
        return;
      }

      event.preventDefault();
      if (!prompt.trim() && attachments.length === 0) {
        return;
      }
      if (modelOnboarding.requiresModelSelection) {
        return;
      }

      startThread();
    },
    [
      api,
      appendAttachment,
      attachments.length,
      mentionMenu,
      modelOnboarding.requiresModelSelection,
      prompt,
      slashMenu,
      startThread,
    ],
  );

  const message = draft.message();
  const blank = isBlank(page);
  useEffect(() => {
    // What is written stays with its folder, also when that one is gone. A kept message may have
    // come since this page was drawn.
    if (!isBlank(pageRef.current)) return;
    if (rootWorkspaceOptions.length === 0) {
      setPendingFolder(undefined);
      setPage({ rootWorkspaceId: "", environment: "local" });
    } else if (!rootWorkspaceOptions.some((w) => w.id === pageRef.current.rootWorkspaceId)) {
      setPage({ rootWorkspaceId: rootWorkspaceOptions[0]?.id ?? "" });
    }
  }, [blank, rootWorkspaceOptions, setPage]);

  useEffect(() => {
    if (!snapshot || !pendingFolder) {
      return;
    }
    const nextRootWorkspaceId = resolveRepoWorkspaceId(snapshot.workspaces, pendingFolder.id);
    if (!nextRootWorkspaceId || !rootWorkspaceOptions.some((w) => w.id === nextRootWorkspaceId)) {
      return;
    }
    if (draft.message() === pendingFolder.message)
      setPage({ rootWorkspaceId: nextRootWorkspaceId });
    setPendingFolder(undefined);
  }, [draft, pendingFolder, rootWorkspaceOptions, setPage, snapshot]);

  useEffect(() => {
    if (!snapshot) {
      return;
    }
    if (
      snapshot.activeView === "new-thread" &&
      previousActiveViewRef.current !== "new-thread" &&
      !openedInAppRef.current &&
      isBlank(pageRef.current)
    ) {
      const nextRootWorkspaceId = resolveRepoWorkspaceId(
        snapshot.workspaces,
        selectedWorkspace?.id,
      );
      if (nextRootWorkspaceId) {
        setPage({ rootWorkspaceId: nextRootWorkspaceId });
      }
      bringBackDraft(nextRootWorkspaceId, false);
    }
    if (snapshot.activeView === "new-thread") openedInAppRef.current = false;
    previousActiveViewRef.current = snapshot.activeView;
  }, [bringBackDraft, selectedWorkspace?.id, setPage, snapshot]);

  const offeredEnvironment: OfferedEnvironment = !isWithoutGit(
    snapshot,
    rootWorkspaceId || (workspace?.id ?? ""),
  )
    ? environment
    : environment === "worktree"
      ? "worktree-without-git"
      : undefined;

  return useMemo(
    () => ({
      composerRef,
      workspace,
      runtime,
      rootWorkspaceId,
      folderGone,
      environment: offeredEnvironment,
      prompt,
      message,
      attachments,
      composerError,
      resolvedProvider,
      resolvedModelId,
      resolvedThinkingLevel,
      extensionFlags,
      setExtensionFlag,
      modelOnboarding,
      slashMenu,
      mentionMenu,
      setPrompt,
      setEnvironment,
      setProvider,
      setModelId,
      setThinkingLevel,
      selectWorkspace,
      pickAttachments,
      removeAttachment,
      appendAttachment,
      handleComposerPaste,
      handleComposerDrop,
      handleComposerKeyDown,
      startThread,
      openSurface,
      openPickedFolder,
      setComposerError,
    }),
    [
      workspace,
      runtime,
      rootWorkspaceId,
      folderGone,
      offeredEnvironment,
      prompt,
      message,
      attachments,
      composerError,
      resolvedProvider,
      resolvedModelId,
      resolvedThinkingLevel,
      extensionFlags,
      setExtensionFlag,
      modelOnboarding,
      slashMenu,
      mentionMenu,
      selectWorkspace,
      pickAttachments,
      removeAttachment,
      appendAttachment,
      handleComposerPaste,
      handleComposerDrop,
      handleComposerKeyDown,
      setPrompt,
      startThread,
      openSurface,
      openPickedFolder,
    ],
  );
}
