import { effectivePermissionLevel } from "../../../contracts/desktop-state";
import { useTranslation } from "../../i18n";
import type { PermissionLevelState } from "./permission-level-picker";

/** Says beside the message box how much the agent may do, and opens the place to change it. */
export function LevelButton(props: {
  readonly state: PermissionLevelState;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation();
  const level = effectivePermissionLevel(props.state);
  return (
    <button
      className="level-button"
      data-testid="level-button"
      title={t(`permissionLevel.${level}.description`)}
      type="button"
      onClick={props.onOpen}
    >
      {t("permissionLevel.current", { level: t(`permissionLevel.${level}`) })}
    </button>
  );
}
