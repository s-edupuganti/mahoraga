import type { DesktopAppState } from "../../../contracts/desktop-state";
import { useTranslation } from "../../i18n";

/** Pictures that found no room in the box when an unsent message came back beside newer ones. */
export function WaitingAttachments({
  attachments = [],
  onRemove,
}: {
  readonly attachments: DesktopAppState["waitingAttachments"];
  readonly onRemove: (attachmentId: string) => void;
}) {
  const { t } = useTranslation();
  if (attachments.length === 0) return null;
  return (
    <div className="waiting-attachments" data-testid="waiting-attachments" role="status">
      <p>{t("waitingAttachments.noRoom")}</p>
      {attachments.map(({ id, name }) => (
        <div className="waiting-attachments__item" key={id}>
          <span className="composer-attachment__name">{name}</span>
          <button
            aria-label={t("waitingAttachments.remove", { name })}
            className="composer-attachment__remove"
            type="button"
            onClick={() => onRemove(id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
