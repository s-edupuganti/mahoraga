import { effectivePermissionLevel, type DesktopAppState } from "../../../contracts/desktop-state";
import { PERMISSION_LEVELS, type PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";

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
        {PERMISSION_LEVELS.map((level) => (
          <label className="permission-level" key={level}>
            <input
              aria-describedby={`permission-level-${level}`}
              aria-label={t(`permissionLevel.${level}`)}
              checked={level === current}
              disabled={override !== undefined}
              name="permission-level"
              type="radio"
              onChange={() => onChange(level)}
            />
            <span>
              <span className="settings-row__title">{t(`permissionLevel.${level}`)}</span>
              <span className="settings-row__description" id={`permission-level-${level}`}>
                {t(`permissionLevel.${level}.description`)}
              </span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}
