import { effectivePermissionLevel, type DesktopAppState } from "../../../contracts/desktop-state";
import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";
import { levelChoices } from "./permission-levels";

export type PermissionLevelState = Pick<
  DesktopAppState,
  "permissionLevel" | "permissionLevelOverride"
>;

export function PermissionLevelPicker({
  state,
  onChange,
}: {
  readonly state: PermissionLevelState;
  readonly onChange: (level: PermissionLevel) => void;
}) {
  const { t } = useTranslation();
  const override = state.permissionLevelOverride;
  const current = effectivePermissionLevel(state);
  return (
    <div className="permission-levels">
      {override ? (
        <p className="permission-levels__locked" role="note">
          {t("permissionLevel.locked", { level: t(`permissionLevel.${override}`) })}
        </p>
      ) : null}
      <div aria-label={t("permissionLevel.title")} role="radiogroup">
        {levelChoices(current, "all").map(({ level, name, says }) => (
          <label className="permission-level" key={level}>
            <input
              aria-describedby={`permission-level-${level}`}
              aria-label={t(name)}
              checked={level === current}
              disabled={override !== undefined}
              name="permission-level"
              type="radio"
              onChange={() => onChange(level)}
            />
            <span>
              <span className="settings-row__title">{t(name)}</span>
              <span className="settings-row__description" id={`permission-level-${level}`}>
                {t(says)}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
