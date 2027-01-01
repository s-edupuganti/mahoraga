import { useId, useLayoutEffect, useRef, useState } from "react";
import { effectivePermissionLevel, type DesktopAppState } from "../../../contracts/desktop-state";
import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";
import { DriveStep } from "./drive-step";
import { AboutScreen } from "./about-screen";
import { levelChoices, levelNotSaved, takesSecondStep } from "./permission-levels";

export type PermissionLevelState = Pick<
  DesktopAppState,
  "permissionLevel" | "permissionLevelOverride" | "lastError"
>;

/** All levels, in Settings and in Setup. */
export function PermissionLevelPicker({
  state,
  onChange,
}: {
  readonly state: PermissionLevelState;
  readonly onChange: (level: PermissionLevel) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const pickerRef = useRef<HTMLDivElement>(null);
  const override = state.permissionLevelOverride;
  const current = effectivePermissionLevel(state);
  /** Set while the step before Drive is open: the level that it was asked for at. */
  const [toDrive, setToDrive] = useState<{ readonly from: PermissionLevel }>();
  // Drive is on now, or the level was changed elsewhere.
  if (toDrive && toDrive.from !== current) setToDrive(undefined);

  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const part = (selector: string) => pickerRef.current?.querySelector<HTMLElement>(selector);
    if (toDrive) {
      // The keyboard goes along, so that a screen reader says what is asked. It is read from its
      // beginning, also where not all of it fits.
      part("[data-start]")?.focus({ preventScroll: true });
      part(".drive-step")?.scrollIntoView({ block: "nearest" });
    } else if (wasOpen.current && document.activeElement === document.body) {
      // The step took the keyboard with it. It returns to the level now.
      part("input:checked")?.focus();
    }
    wasOpen.current = toDrive !== undefined;
  }, [toDrive]);

  const pick = (next: PermissionLevel) => {
    if (takesSecondStep(current, next)) setToDrive({ from: current });
    else {
      setToDrive(undefined);
      onChange(next);
    }
  };
  const notSaved = levelNotSaved(state);

  return (
    <div
      className="permission-levels"
      ref={pickerRef}
      onKeyDown={(event) => {
        if (!toDrive || event.key !== "Escape" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        setToDrive(undefined);
      }}
    >
      {override ? (
        <p className="permission-levels__locked" role="note">
          {t("permissionLevel.locked", { level: t(`permissionLevel.${override}`) })}
        </p>
      ) : null}
      <div aria-label={t("permissionLevel.title")} role="radiogroup">
        {levelChoices(current, "all").map(({ level, name, says }) => (
          <label className="permission-level" key={level}>
            <input
              aria-describedby={`${id}-${level}`}
              aria-label={t(name)}
              checked={level === current}
              disabled={override !== undefined}
              // Setup can lie over Settings, and the arrow keys stay within one name.
              name={id}
              type="radio"
              onChange={() => pick(level)}
            />
            <span>
              <span className="settings-row__title">{t(name)}</span>
              <span className="settings-row__description" id={`${id}-${level}`}>
                {t(says)} <AboutScreen level={level} />
              </span>
            </span>
          </label>
        ))}
      </div>
      {toDrive ? (
        <DriveStep
          level={current}
          onPick={(next) => (next === "drive" ? onChange(next) : setToDrive(undefined))}
        />
      ) : null}
      {notSaved ? (
        <p className="settings-warning" role="alert">
          {notSaved}
        </p>
      ) : null}
    </div>
  );
}
