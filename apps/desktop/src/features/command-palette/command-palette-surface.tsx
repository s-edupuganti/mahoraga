import { useDeferredValue, useEffect, useMemo, useState, type ReactNode } from "react";
import type { WorkspaceRecord, WorkspaceSessionTarget } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { sessionLastInteractedAt } from "../../../contracts/thread-recency";
import { useTranslation } from "../../i18n";
import { formatRelativeTime } from "../../lib/string-utils";
import { ChatIcon, FileIcon, FolderIcon, ModelIcon, SearchIcon } from "../../ui/icons";
import type { ComposerModelOption } from "../conversation/composer-commands";
import type { FoundMessage } from "../conversation/hooks/use-thread-search";
import type { ThreadListEntry } from "../threads/thread-groups";
import { CommandPalette, type PaletteSection } from "./command-palette";
import { rankPaths } from "./fuzzy-match";
import type { PaletteAction, PaletteMode } from "./palette-actions";
import {
  buildCommandSections,
  buildFileSections,
  buildListSection,
  COMMAND_FILTERS,
  FILE_RESULT_LIMIT,
  FIRST_MESSAGES,
  splitPath,
  type CommandFilter,
  type PaletteCandidate,
} from "./palette-sections";
import { useMessageSearch } from "./use-message-search";

export interface PaletteFileScope {
  readonly workspaceId: string;
  readonly label: string;
  readonly openTabs: readonly string[];
}

export interface PaletteModelScope {
  readonly options: readonly ComposerModelOption[];
  readonly currentProvider?: string;
  readonly currentModelId?: string;
}

/** Mount one per mode (key it by mode) so each list starts with an empty query. */
interface CommandPaletteSurfaceProps {
  readonly api: PiDesktopApi;
  readonly mode: PaletteMode;
  readonly onModeChange: (mode: PaletteMode) => void;
  readonly onClose: () => void;
  /** Unarchived threads across every workspace, most recently used first. */
  readonly threads: readonly ThreadListEntry[];
  /** Found too, and marked. */
  readonly archivedThreads: readonly ThreadListEntry[];
  readonly workspaces: readonly WorkspaceRecord[];
  readonly currentThread?: WorkspaceSessionTarget;
  readonly actions: readonly PaletteAction[];
  /** Present when a thread is open; Cmd-P searches its workspace. */
  readonly fileScope?: PaletteFileScope;
  readonly modelScope?: PaletteModelScope;
  /** With what was found, it opens there, with the words marked. */
  readonly onOpenThread: (target: WorkspaceSessionTarget, found?: FoundMessage) => void;
  readonly onOpenWorkspace: (workspaceId: string) => void;
  readonly onOpenFile: (path: string) => void;
  readonly onSelectModel: (provider: string, modelId: string) => void;
}

type FileListing =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly files: readonly string[] }
  | { readonly status: "error" };

export function CommandPaletteSurface({
  api,
  mode,
  onModeChange,
  onClose,
  threads,
  archivedThreads,
  workspaces,
  currentThread,
  actions,
  fileScope,
  modelScope,
  onOpenThread,
  onOpenWorkspace,
  onOpenFile,
  onSelectModel,
}: CommandPaletteSurfaceProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CommandFilter>("all");
  const [listing, setListing] = useState<FileListing>({ status: "loading" });
  const searchesMessages = mode === "commands" && (filter === "all" || filter === "messages");
  const messages = useMessageSearch(api, searchesMessages ? query : "");
  const fileWorkspaceId = fileScope?.workspaceId;
  const files = listing.status === "ready" ? listing.files : undefined;
  // Ranking a large tree can take tens of milliseconds; keep typing responsive.
  const fileQuery = useDeferredValue(query);
  const rankedFiles = useMemo(
    () => (mode === "files" && files ? rankPaths(files, fileQuery, FILE_RESULT_LIMIT) : []),
    [fileQuery, files, mode],
  );

  useEffect(() => {
    if (mode !== "files" || !fileWorkspaceId) {
      return undefined;
    }
    let current = true;
    setListing({ status: "loading" });
    void api
      .listWorkspaceFiles(fileWorkspaceId)
      .then((files) => {
        if (current) setListing({ status: "ready", files });
      })
      .catch((error: unknown) => {
        console.error("[renderer] listWorkspaceFiles failed", error);
        if (current) setListing({ status: "error" });
      });
    return () => {
      current = false;
    };
  }, [api, fileWorkspaceId, mode]);

  // Cheap for hundreds of threads; only the file ranking is memoized.
  const allThreads = query.trim() ? [...threads, ...archivedThreads] : threads;
  const chatCandidates: readonly PaletteCandidate[] = allThreads.map((thread) => {
    const target = { workspaceId: thread.workspaceId, sessionId: thread.session.id };
    const isCurrent =
      currentThread?.workspaceId === target.workspaceId &&
      currentThread.sessionId === target.sessionId;
    return {
      id: `chat:${target.workspaceId}:${target.sessionId}`,
      title: thread.session.title,
      detail: [thread.contextLabel, formatRelativeTime(sessionLastInteractedAt(thread.session))]
        .filter(Boolean)
        .join(" · "),
      icon: <ChatIcon />,
      hint: thread.session.archivedAt
        ? t("palette.archived")
        : isCurrent
          ? "Current"
          : thread.session.status === "running"
            ? "Running"
            : undefined,
      run: () => {
        onClose();
        onOpenThread(target);
      },
    };
  });

  const messageCandidates = messages.hits.flatMap((hit): PaletteCandidate[] => {
    const thread = allThreads.find(
      ({ workspaceId, session }) => workspaceId === hit.workspaceId && session.id === hit.sessionId,
    );
    if (!thread) return [];
    return [
      {
        id: `message:${hit.workspaceId}:${hit.sessionId}`,
        title: thread.session.title,
        detail: [thread.contextLabel, formatRelativeTime(hit.createdAt)]
          .filter(Boolean)
          .join(" · "),
        icon: <ChatIcon />,
        excerpt: hit.excerpt,
        hint: thread.session.archivedAt ? t("palette.archived") : undefined,
        run: () => {
          onClose();
          onOpenThread(
            { workspaceId: hit.workspaceId, sessionId: hit.sessionId },
            { messageId: hit.messageId, words: query.trim() },
          );
        },
      },
    ];
  });

  const workspaceCandidates: readonly PaletteCandidate[] = workspaces.map((workspace) => ({
    id: `workspace:${workspace.id}`,
    title: workspace.name,
    detail: workspace.path,
    icon: <FolderIcon />,
    run: () => {
      onClose();
      onOpenWorkspace(workspace.id);
    },
  }));

  const actionCandidates: readonly PaletteCandidate[] = actions.map((action) => ({
    id: `action:${action.id}`,
    title: action.title,
    icon: action.icon,
    hint: action.hint,
    run: () => {
      if (!action.keepsOpen) onClose();
      action.run();
    },
  }));

  let label: string;
  let placeholder: string;
  let sections: readonly PaletteSection[];
  let emptyText: string;
  let note: ReactNode;
  if (mode === "files") {
    label = "Go to file";
    placeholder = fileScope ? `Search files in ${fileScope.label}` : "Search files";
    sections =
      fileScope && files
        ? buildFileSections({
            query: fileQuery,
            ranked: rankedFiles,
            openTabs: fileScope.openTabs,
            toCandidate: (path) => {
              const { name, directory } = splitPath(path);
              return {
                id: `file:${path}`,
                title: name,
                detail: directory || undefined,
                icon: <FileIcon />,
                run: () => {
                  onClose();
                  onOpenFile(path);
                },
              };
            },
          })
        : [];
    emptyText = !fileScope
      ? "Open a thread to search its files."
      : listing.status === "loading"
        ? "Loading files…"
        : listing.status === "error"
          ? "Couldn't load files."
          : query !== fileQuery
            ? "Searching…"
            : query.trim()
              ? "No matching files."
              : `Type to search ${(files?.length ?? 0).toLocaleString()} files.`;
  } else if (mode === "models") {
    label = "Switch model";
    placeholder = "Switch model";
    sections = buildListSection({
      id: "models",
      label: "Models",
      query,
      candidates: (modelScope?.options ?? []).map((option) => ({
        id: `model:${option.providerId}/${option.modelId}`,
        title: option.label,
        icon: <ModelIcon />,
        hint:
          option.providerId === modelScope?.currentProvider &&
          option.modelId === modelScope.currentModelId
            ? "Current"
            : undefined,
        run: () => {
          onClose();
          onSelectModel(option.providerId, option.modelId);
        },
      })),
    });
    emptyText = modelScope?.options.length ? "No matching models." : "No models available.";
  } else {
    label = "Command palette";
    placeholder = t("palette.placeholder");
    sections = [
      ...buildCommandSections({
        query,
        filter,
        chats: chatCandidates,
        workspaces: workspaceCandidates,
        actions: actionCandidates,
      }),
      // Last, because they come last: what somebody is about to choose stays where it is.
      {
        id: "messages",
        label: t("palette.messages"),
        items:
          filter === "messages" || messageCandidates.length <= FIRST_MESSAGES
            ? messageCandidates
            : [
                ...messageCandidates.slice(0, FIRST_MESSAGES),
                {
                  id: "all-messages",
                  title: t("palette.allMessages"),
                  icon: <SearchIcon />,
                  run: () => setFilter("messages"),
                },
              ],
      },
    ];
    if (!messages.done) {
      emptyText = "";
      note = t("palette.searching");
    } else {
      emptyText = query.trim()
        ? "No matches."
        : filter === "messages"
          ? t("palette.messagesHint")
          : "Nothing here yet.";
      if (messages.failed) note = t("palette.failed");
      else if (messages.unreadable > 0)
        note = t("palette.unreadable", { count: messages.unreadable });
      else if (messageCandidates.length > 0)
        note = (
          <span className="sr-only">{t("palette.found", { count: messageCandidates.length })}</span>
        );
    }
  }

  return (
    <CommandPalette
      activeFilter={mode === "commands" ? filter : undefined}
      emptyText={emptyText}
      filters={
        mode === "commands"
          ? [...COMMAND_FILTERS, { id: "messages", label: t("palette.messages") }]
          : undefined
      }
      label={label}
      note={note}
      placeholder={placeholder}
      query={query}
      sections={sections}
      settling={
        mode === "files"
          ? query !== fileQuery
          : !messages.done && sections.every(({ items }) => items.length === 0)
      }
      onBack={mode === "models" ? () => onModeChange("commands") : undefined}
      onClose={onClose}
      onFilterChange={setFilter}
      onQueryChange={setQuery}
    />
  );
}
