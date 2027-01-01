import {
  useEffect,
  useRef,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import type { ExtensionFlagValues } from "@pi-gui/session-driver";
import {
  effectivePermissionLevel,
  type ComposerAttachment,
  type DesktopAppState,
  type NewThreadEnvironment,
  type WorkspaceRecord,
} from "../../../contracts/desktop-state";
import type { MentionOption } from "../conversation/hooks/use-mention-menu";
import appIconUrl from "../../../resources/icon.svg";
import { useTranslation } from "../../i18n";
import { ArrowUpIcon, PlusIcon } from "../../ui/icons";
import {
  MODEL_OPTIONS_EMPTY_TITLE,
  type ComposerSlashCommand,
  type ComposerSlashCommandSection,
  type ComposerSlashOption,
  type ComposerSlashOptionEmptyState,
} from "../conversation/composer-commands";
import { ComposerSurface } from "../conversation/composer-surface";
import { LevelButton } from "../settings/level-button";
import type { PermissionLevelState } from "../settings/permission-level-picker";
import { levelNotSaved } from "../settings/permission-levels";
import { ModelOnboardingNoticeBanner } from "../settings/model-onboarding-notice";
import type {
  ModelOnboardingState,
  ModelOnboardingSettingsSection,
} from "../settings/model-onboarding";
import { ModelSelector } from "../conversation/model-selector";
import { ExtensionFlagsSelector } from "./extension-flags-selector";
import { NewThreadExamples } from "./new-thread-examples";

/**
 * What is chosen. Undefined in a folder without Git, where there is nothing to choose, unless
 * Worktree was chosen for it: then the person has to choose again.
 */
export type OfferedEnvironment = NewThreadEnvironment | "worktree-without-git" | undefined;

interface NewThreadViewProps {
  readonly workspaces: readonly WorkspaceRecord[];
  readonly selectedWorkspaceId: string;
  /** The folder this was written for is not open any more, and no other was picked yet. */
  readonly folderGone: boolean;
  readonly runtime?: RuntimeSnapshot;
  readonly environment: OfferedEnvironment;
  readonly prompt: string;
  readonly boxMessage: unknown;
  readonly attachments: readonly ComposerAttachment[];
  readonly lastError?: string;
  readonly provider: string | undefined;
  readonly modelId: string | undefined;
  readonly thinkingLevel: string | undefined;
  readonly modelOnboarding: ModelOnboardingState;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly activeSlashCommand?: ComposerSlashCommand;
  readonly activeSlashCommandMeta?: string;
  readonly slashSections: readonly ComposerSlashCommandSection[];
  readonly slashOptions: readonly ComposerSlashOption[];
  readonly selectedSlashCommand?: ComposerSlashCommand;
  readonly selectedSlashOption?: ComposerSlashOption;
  readonly showSlashMenu: boolean;
  readonly showSlashOptionMenu: boolean;
  readonly slashOptionEmptyState?: ComposerSlashOptionEmptyState;
  readonly showMentionMenu: boolean;
  readonly mentionOptions: readonly MentionOption[];
  readonly selectedMentionIndex: number;
  readonly onChangePrompt: (prompt: string) => void;
  readonly onSelectEnvironment: (environment: NewThreadEnvironment) => void;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onSetModel: (provider: string, modelId: string) => void;
  readonly onSetThinking: (level: string) => void;
  readonly extensionFlags: ExtensionFlagValues;
  readonly onSetExtensionFlag: (name: string, value: boolean | string) => void;
  /** All open folders with their threads, and the level. */
  readonly state: PermissionLevelState & Pick<DesktopAppState, "workspaces">;
  readonly onOpenSettings: (section: ModelOnboardingSettingsSection) => void;
  readonly onComposerKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onComposerPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  readonly onComposerDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onClearSlashCommand: () => void;
  readonly onSelectSlashCommand: (command: ComposerSlashCommand) => void;
  readonly onSelectSlashOption: (option: ComposerSlashOption) => void;
  readonly onSelectMention: (option: MentionOption) => void;
  readonly onEnableMentionExtension: (
    option: Extract<MentionOption, { kind: "extension" }>,
  ) => void;
  /** Called when files are asked for. What it returns takes them once they are picked. */
  readonly onPickAttachments: () => (files: File[]) => void;
  readonly onRemoveAttachment: (attachmentId: string) => void;
  readonly onSubmit: () => void;
}

export function NewThreadView({
  workspaces,
  selectedWorkspaceId,
  folderGone,
  runtime,
  environment,
  prompt,
  boxMessage,
  attachments,
  lastError,
  provider,
  modelId,
  thinkingLevel,
  modelOnboarding,
  composerRef,
  activeSlashCommand,
  activeSlashCommandMeta,
  slashSections,
  slashOptions,
  selectedSlashCommand,
  selectedSlashOption,
  showSlashMenu,
  showSlashOptionMenu,
  slashOptionEmptyState,
  showMentionMenu,
  mentionOptions,
  selectedMentionIndex,
  onChangePrompt,
  onSelectEnvironment,
  onSelectWorkspace,
  onSetModel,
  onSetThinking,
  extensionFlags,
  onSetExtensionFlag,
  state,
  onOpenSettings,
  onComposerKeyDown,
  onComposerPaste,
  onComposerDrop,
  onClearSlashCommand,
  onSelectSlashCommand,
  onSelectSlashOption,
  onSelectMention,
  onEnableMentionExtension,
  onPickAttachments,
  onRemoveAttachment,
  onSubmit,
}: NewThreadViewProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Archived threads and those in worktrees are among them too.
  const hasNoThread = state.workspaces.every(({ sessions }) => sessions.length === 0);
  const workspace = workspaces.find((entry) => entry.id === selectedWorkspaceId);

  useEffect(() => {
    composerRef.current?.focus();
  }, [composerRef]);

  useEffect(() => {
    const composer = composerRef.current;
    if (!composer) {
      return;
    }

    composer.style.height = "0px";
    composer.style.height = `${Math.min(composer.scrollHeight, 260)}px`;
  }, [composerRef, prompt]);

  if (!workspace && !folderGone) {
    return (
      <section className="canvas canvas--empty">
        <div className="empty-panel">
          <div className="session-header__eyebrow">New thread</div>
          <h1>Open a folder to begin</h1>
          <p>Choose a folder in the sidebar, then start a thread in it.</p>
        </div>
      </section>
    );
  }

  return (
    <section className="canvas canvas--new-thread">
      <div className="new-thread">
        <div className="new-thread__hero">
          <div className="new-thread__logo" data-testid="new-thread-logo">
            <img src={appIconUrl} alt="" />
          </div>
          <div className="new-thread__eyebrow">{t("newThread.label")}</div>
          <h1 className="new-thread__title">{t("newThread.title")}</h1>
          <label className="new-thread__workspace-picker">
            <span className="sr-only">Workspace</span>
            <select
              className="new-thread__workspace"
              value={workspace?.id ?? ""}
              onChange={(event) => onSelectWorkspace(event.target.value)}
            >
              {folderGone ? (
                <option value="" disabled>
                  Choose a folder
                </option>
              ) : null}
              {workspaces.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="new-thread__composer composer">
          <div className="conversation conversation--composer">
            <ComposerSurface
              lastError={[
                folderGone &&
                  "The folder this was written for is no longer open here. Choose a folder to start the thread in.",
                environment === "worktree-without-git" &&
                  "No worktree can be made in this folder now, because it has no Git. Choose Local to work in the folder itself, or open New thread again once its Git is back.",
                lastError,
                levelNotSaved(state),
              ]
                .filter(Boolean)
                .join(" ")}
              activeSlashCommand={activeSlashCommand}
              activeSlashCommandMeta={activeSlashCommandMeta}
              topNotice={
                <ModelOnboardingNoticeBanner
                  notice={modelOnboarding.notice}
                  onOpenSettings={onOpenSettings}
                />
              }
              queuedMessages={[]}
              composerDraft={prompt}
              boxMessage={boxMessage}
              setComposerDraft={onChangePrompt}
              composerRef={composerRef}
              attachments={attachments}
              slashSections={slashSections}
              slashOptions={slashOptions}
              selectedSlashCommand={selectedSlashCommand}
              selectedSlashOption={selectedSlashOption}
              showSlashMenu={showSlashMenu}
              showSlashOptionMenu={showSlashOptionMenu}
              slashOptionEmptyState={slashOptionEmptyState}
              onClearSlashCommand={onClearSlashCommand}
              onComposerKeyDown={onComposerKeyDown}
              onComposerPaste={onComposerPaste}
              onComposerDrop={onComposerDrop}
              onEditQueuedMessage={() => undefined}
              onCancelQueuedEdit={() => undefined}
              onRemoveQueuedMessage={() => undefined}
              onSteerQueuedMessage={() => undefined}
              onRemoveAttachment={onRemoveAttachment}
              onSelectSlashCommand={onSelectSlashCommand}
              onSelectSlashOption={onSelectSlashOption}
              showMentionMenu={showMentionMenu}
              mentionOptions={mentionOptions}
              selectedMentionIndex={selectedMentionIndex}
              onSelectMention={onSelectMention}
              onEnableMentionExtension={onEnableMentionExtension}
              textareaLabel="New thread prompt"
              textareaTestId="new-thread-composer"
              textareaClassName="new-thread__textarea"
              textareaPlaceholder={t("newThread.placeholder")}
              footer={
                <NewThreadComposerFooter
                  runtime={runtime}
                  environment={environment}
                  provider={provider}
                  modelId={modelId}
                  thinkingLevel={thinkingLevel}
                  modelOnboarding={modelOnboarding}
                  levelState={state}
                  hasContent={
                    !folderGone &&
                    environment !== "worktree-without-git" &&
                    Boolean(prompt.trim() || attachments.length > 0)
                  }
                  fileInputRef={fileInputRef}
                  onSelectEnvironment={onSelectEnvironment}
                  onSetModel={onSetModel}
                  onSetThinking={onSetThinking}
                  extensionFlags={extensionFlags}
                  onSetExtensionFlag={onSetExtensionFlag}
                  onPickAttachments={onPickAttachments}
                  onSubmit={onSubmit}
                />
              }
            />
          </div>
        </div>

        {hasNoThread ? (
          <NewThreadExamples
            level={effectivePermissionLevel(state)}
            away={prompt !== "" || attachments.length > 0}
            onPick={(text) => {
              onChangePrompt(text);
              composerRef.current?.focus();
            }}
          />
        ) : null}
      </div>
    </section>
  );
}

interface NewThreadComposerFooterProps {
  readonly runtime?: RuntimeSnapshot;
  readonly environment: OfferedEnvironment;
  readonly provider: string | undefined;
  readonly modelId: string | undefined;
  readonly thinkingLevel: string | undefined;
  readonly modelOnboarding: ModelOnboardingState;
  readonly levelState: PermissionLevelState;
  readonly hasContent: boolean;
  readonly fileInputRef: RefObject<HTMLInputElement | null>;
  readonly onSelectEnvironment: (environment: NewThreadEnvironment) => void;
  readonly onSetModel: (provider: string, modelId: string) => void;
  readonly onSetThinking: (level: string) => void;
  readonly extensionFlags: ExtensionFlagValues;
  readonly onSetExtensionFlag: (name: string, value: boolean | string) => void;
  readonly onPickAttachments: () => (files: File[]) => void;
  readonly onSubmit: () => void;
}

function NewThreadComposerFooter({
  runtime,
  environment,
  provider,
  modelId,
  thinkingLevel,
  modelOnboarding,
  levelState,
  hasContent,
  fileInputRef,
  onSelectEnvironment,
  onSetModel,
  onSetThinking,
  extensionFlags,
  onSetExtensionFlag,
  onPickAttachments,
  onSubmit,
}: NewThreadComposerFooterProps) {
  const addPickedRef = useRef<((files: File[]) => void) | undefined>(undefined);
  return (
    <>
      <div className="composer__footer">
        <div className="composer__footer-row">
          <div className="composer__hint new-thread__hint">
            {environment ? (
              <>
                <div className="new-thread__environment-group">
                  <button
                    className={`new-thread__environment ${environment === "local" ? "new-thread__environment--active" : ""}`}
                    type="button"
                    onClick={() => onSelectEnvironment("local")}
                  >
                    <span>Local</span>
                  </button>
                  <button
                    className={`new-thread__environment ${environment !== "local" ? "new-thread__environment--active" : ""}`}
                    type="button"
                    onClick={() => onSelectEnvironment("worktree")}
                  >
                    <span>Worktree</span>
                  </button>
                </div>
                <span className="new-thread__hint-separator">·</span>
              </>
            ) : null}
            <ModelSelector
              runtime={runtime}
              provider={provider}
              modelId={modelId}
              thinkingLevel={thinkingLevel}
              dropdownPlacement="below"
              showEmptyModelControl
              unselectedModelLabel={modelOnboarding.unselectedModelLabel}
              emptyModelLabel={MODEL_OPTIONS_EMPTY_TITLE}
              emptyModelTitle={modelOnboarding.emptyModelTitle}
              onSetModel={onSetModel}
              onSetThinking={onSetThinking}
            />
            <LevelButton state={levelState} />
            <ExtensionFlagsSelector
              runtime={runtime}
              values={extensionFlags}
              onSetFlag={onSetExtensionFlag}
            />
          </div>

          <div className="composer__actions">
            <input
              ref={fileInputRef}
              hidden
              type="file"
              multiple
              onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                if (files.length > 0) {
                  (addPickedRef.current ?? onPickAttachments())(files);
                }
                event.currentTarget.value = "";
              }}
            />
            <button
              aria-label="Attach files"
              className="icon-button composer__attach"
              type="button"
              onClick={() => {
                addPickedRef.current = onPickAttachments();
                fileInputRef.current?.click();
              }}
            >
              <PlusIcon />
            </button>
            <button
              aria-label="Start thread"
              className="button button--primary button--cta-icon"
              type="button"
              disabled={!hasContent || modelOnboarding.requiresModelSelection}
              onClick={onSubmit}
            >
              <ArrowUpIcon />
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
