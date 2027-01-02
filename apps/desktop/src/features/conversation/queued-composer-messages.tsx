import type { ComposerAttachment, QueuedComposerMessage } from "../../../contracts/desktop-state";
import { FileIcon } from "../../ui/icons";
import { ImageAttachmentThumb } from "./image-attachment-thumb";
import { parseAnnotatedPrompt } from "./annotations/annotation-prompt";
import { parseCrossProjectMessage } from "../../../contracts/thread-message";
import { isHeldPress } from "../settings/drive-step";
import { useTranslation } from "../../i18n";

function queuedPreview(text: string): string {
  const crossProject = parseCrossProjectMessage(text);
  if (crossProject) return `From project ${crossProject.project} · ${crossProject.body.trim()}`;
  const annotated = parseAnnotatedPrompt(text);
  if (!annotated) return text;
  const count = annotated.annotations.length;
  const label = `${count} annotation${count === 1 ? "" : "s"}`;
  return annotated.body.trim() ? `${annotated.body.trim()} · ${label}` : label;
}

interface QueuedComposerMessagesProps {
  readonly messages: readonly QueuedComposerMessage[];
  readonly editingQueuedMessageId?: string;
  readonly onEditMessage: (messageId: string) => void;
  readonly onRemoveMessage: (messageId: string) => void;
  readonly onSteerMessage: (messageId: string) => void;
  readonly onCancelEdit: () => void;
}

export function QueuedComposerMessages({
  messages,
  editingQueuedMessageId,
  onEditMessage,
  onRemoveMessage,
  onSteerMessage,
  onCancelEdit,
}: QueuedComposerMessagesProps) {
  const { t } = useTranslation();
  if (messages.length === 0 && !editingQueuedMessageId) {
    return null;
  }

  return (
    <div
      className="queued-composer-messages"
      data-testid="queued-composer-messages"
      // One press does one thing. What it did can put another button in the same place: "Steer" for
      // "Send", or those of the next message.
      onClickCapture={(event) => {
        if (event.detail > 1) event.stopPropagation();
      }}
      onKeyDownCapture={(event) => {
        if (isHeldPress(event)) event.preventDefault();
      }}
    >
      {editingQueuedMessageId ? (
        <div className="queued-composer-messages__editing" data-testid="queued-composer-editing">
          <span>Editing queued message</span>
          <button type="button" onClick={onCancelEdit}>
            Cancel
          </button>
        </div>
      ) : null}
      {messages.map((message) => (
        <div
          className={`queued-composer-message ${message.id === editingQueuedMessageId ? "queued-composer-message--editing" : ""}`}
          data-testid="queued-composer-message"
          key={message.id}
        >
          <div className="queued-composer-message__header">
            {message.text ? (
              <div className="queued-composer-message__text">{queuedPreview(message.text)}</div>
            ) : null}
            <div className="queued-composer-message__actions">
              {/* The one that is being changed is in the box, which can send it as a steer too. */}
              {message.mode !== "steer" && message.id !== editingQueuedMessageId ? (
                <button
                  title={message.leftOver ? undefined : t("queued.sendNowHint")}
                  type="button"
                  onClick={() => onSteerMessage(message.id)}
                >
                  {message.leftOver ? t("queued.send") : t("queued.sendNow")}
                </button>
              ) : null}
              {/* Annotations cannot be reattached, and an origin header must stay intact. */}
              {editingQueuedMessageId ||
              parseAnnotatedPrompt(message.text) ||
              parseCrossProjectMessage(message.text) ? null : (
                <button type="button" onClick={() => onEditMessage(message.id)}>
                  Edit
                </button>
              )}
              <button
                aria-label={`Delete queued message ${message.text || message.id}`}
                type="button"
                onClick={() => onRemoveMessage(message.id)}
              >
                Delete
              </button>
            </div>
          </div>
          {message.leftOver ? (
            <p className="queued-composer-message__left-over">
              {t(message.leftOver === "unsure" ? "queued.unsure" : "queued.notSent")}
            </p>
          ) : null}
          {message.attachments.length > 0 ? (
            <div className="queued-composer-message__attachments">
              {message.attachments.map((attachment, index) => (
                <QueuedAttachmentPreview
                  attachment={attachment}
                  key={`${message.id}:${attachment.name}:${index}`}
                />
              ))}
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function QueuedAttachmentPreview({ attachment }: { readonly attachment: ComposerAttachment }) {
  return (
    <div className={`queued-composer-attachment queued-composer-attachment--${attachment.kind}`}>
      {attachment.kind === "image" ? (
        <ImageAttachmentThumb
          className="queued-composer-attachment__preview"
          name={attachment.name}
          src={`data:${attachment.mimeType};base64,${attachment.data}`}
        />
      ) : (
        <>
          <span className="queued-composer-attachment__icon" aria-hidden="true">
            <FileIcon />
          </span>
          <span className="queued-composer-attachment__name">{attachment.name}</span>
        </>
      )}
    </div>
  );
}
