import type { WorkspaceRecord } from "../../../contracts/desktop-state";
import { useTranslation } from "../../i18n";

interface EmptyThreadCanvasProps {
  readonly selectedWorkspace: WorkspaceRecord | undefined;
  readonly onNewThread: (workspaceId: string) => void;
  readonly onOpenFolder: () => void;
}

export function EmptyThreadCanvas({
  selectedWorkspace,
  onNewThread,
  onOpenFolder,
}: EmptyThreadCanvasProps) {
  const { t } = useTranslation();

  if (selectedWorkspace) {
    return (
      <section className="canvas canvas--empty">
        <div className="empty-panel">
          <div className="session-header__eyebrow">{t("emptyCanvas.eyebrow")}</div>
          <h1>{selectedWorkspace.name}</h1>
          <p>{t("emptyCanvas.folderBody")}</p>
          <div className="empty-panel__actions">
            <button
              className="button button--primary"
              type="button"
              onClick={() => onNewThread(selectedWorkspace.rootWorkspaceId ?? selectedWorkspace.id)}
            >
              {t("emptyCanvas.newThread")}
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="canvas canvas--empty">
      <div className="empty-panel">
        <div className="session-header__eyebrow">{t("emptyCanvas.eyebrow")}</div>
        <h1>{t("emptyCanvas.noFolderTitle")}</h1>
        <p>{t("emptyCanvas.noFolderBody")}</p>
        <div className="empty-panel__actions">
          <button className="button button--primary" type="button" onClick={onOpenFolder}>
            {t("emptyCanvas.openFolder")}
          </button>
        </div>
      </div>
    </section>
  );
}
