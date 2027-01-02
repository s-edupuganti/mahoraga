import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { NewThreadEnvironment } from "../../../contracts/desktop-state";
import { useTranslation } from "../../i18n";
import { trapDialogFocus } from "../../ui/dialog-focus";
import { useWaits } from "../../ui/waiting-window";

interface ForkModalProps {
  readonly submitting: boolean;
  /** Whether somebody tried to close it when the fork could no longer be taken back. */
  readonly hasBegun: boolean;
  readonly error?: string;
  /** Preview of the assistant response the fork will branch after. */
  readonly messagePreview?: string;
  /** Whether forking into a new worktree is available for the source workspace. */
  readonly canUseWorktree: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (environment: NewThreadEnvironment) => void;
}

export function ForkModal({
  submitting,
  hasBegun,
  error,
  messagePreview,
  canUseWorktree,
  onClose,
  onSubmit,
}: ForkModalProps) {
  const { t } = useTranslation();
  const [environment, setEnvironment] = useState<NewThreadEnvironment>("local");
  const effectiveEnvironment: NewThreadEnvironment = canUseWorktree ? environment : "local";
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const waits = useWaits(submitting, dialogRef);

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLButtonElement>("[data-fork-confirm='true']")?.focus();
  }, []);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      trapDialogFocus(event, dialogRef.current);
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  return (
    <div
      className="tree-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        onClose();
      }}
    >
      <div
        aria-modal="true"
        className="tree-modal tree-modal--compact"
        data-waits={waits}
        data-testid="fork-modal"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="tree-modal__header">
          <div>
            <div className="tree-modal__eyebrow">{t("forkWindow.eyebrow")}</div>
            <h2 className="tree-modal__title">{t("forkWindow.title")}</h2>
          </div>
          <button
            aria-label={t("forkWindow.close")}
            className="tree-modal__close"
            type="button"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        {error ? (
          <div className="tree-modal__error error-banner" data-testid="fork-modal-error">
            {error}
          </div>
        ) : null}

        <div className="tree-modal__summary-step">
          <div className="tree-modal__summary-copy">{t("forkWindow.copy")}</div>

          {messagePreview ? (
            <div className="fork-modal__preview" data-testid="fork-modal-preview">
              {messagePreview}
            </div>
          ) : null}

          {canUseWorktree ? (
            <div
              className="new-thread__environment-group"
              role="radiogroup"
              aria-label={t("forkWindow.environmentLabel")}
            >
              <button
                aria-pressed={effectiveEnvironment === "local"}
                className={`new-thread__environment ${effectiveEnvironment === "local" ? "new-thread__environment--active" : ""}`}
                data-testid="fork-environment-local"
                type="button"
                onClick={() => setEnvironment("local")}
              >
                <span>{t("forkWindow.sameFolder")}</span>
              </button>
              <button
                aria-pressed={effectiveEnvironment === "worktree"}
                className={`new-thread__environment ${effectiveEnvironment === "worktree" ? "new-thread__environment--active" : ""}`}
                data-testid="fork-environment-worktree"
                type="button"
                onClick={() => setEnvironment("worktree")}
              >
                <span>{t("forkWindow.newWorktree")}</span>
              </button>
            </div>
          ) : null}

          <div className="tree-modal__footer">
            <div className="tree-modal__hint">
              <span role="status">{hasBegun ? t("forkWindow.begun") : null}</span>
              {hasBegun
                ? null
                : effectiveEnvironment === "worktree"
                  ? t("forkWindow.hintWorktree")
                  : t("forkWindow.hintLocal")}
            </div>
            <div className="tree-modal__actions">
              <button className="button button--secondary" type="button" onClick={onClose}>
                {t("settings.common.cancel")}
              </button>
              <button
                className="button button--primary"
                data-fork-confirm="true"
                data-testid="fork-modal-confirm"
                disabled={submitting}
                type="button"
                onClick={() => onSubmit(effectiveEnvironment)}
              >
                {submitting ? t("forkWindow.forking") : t("forkWindow.confirm")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
