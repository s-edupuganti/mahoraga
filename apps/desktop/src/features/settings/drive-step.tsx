import { useCallback, useId, useRef, type KeyboardEvent, type MouseEvent } from "react";
import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";
import { useIsInFront, useOwnPresses } from "../extensions/extension-session-ui";
import { AboutScreen } from "./about-screen";

/** The part of the app that the step is in, and scrolls in: the menu, Setup or Settings. */
const SCROLLER = ".level-menu, .setup__scroll, .secondary-surface__content";

/** A key held down repeats its press. Only the first one is meant. */
export function isHeldPress(event: KeyboardEvent): boolean {
  return event.repeat && (event.key === "Enter" || event.key === " ");
}

/**
 * The step before Drive, the same wherever the level is changed: it says what Drive means, and takes
 * a second press. `data-start` is where the keyboard starts.
 */
export function DriveStep({
  level,
  onPick,
}: {
  /** The level now. */
  readonly level: PermissionLevel;
  readonly onPick: (level: PermissionLevel) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const scrollerRef = useRef<HTMLElement | null>(null);
  const stepRef = useCallback((step: HTMLElement | null) => {
    scrollerRef.current = step?.closest<HTMLElement>(SCROLLER) ?? step;
  }, []);
  const isInFront = useIsInFront(scrollerRef);
  const { ready, counts } = useOwnPresses(scrollerRef, id, true, isInFront);
  const answer = (next: PermissionLevel) => (event: MouseEvent<HTMLButtonElement>) => {
    if (counts(event.currentTarget, event, next === "drive")) onPick(next);
  };

  return (
    <div
      aria-describedby={`${id}-means ${id}-applies`}
      aria-labelledby={`${id}-title`}
      className="drive-step"
      ref={stepRef}
      role="dialog"
      onKeyDown={(event) => {
        if (isHeldPress(event)) event.preventDefault();
      }}
    >
      <p className="drive-step__title" id={`${id}-title`}>
        {t("permissionLevel.toDrive.title")}
      </p>
      <p id={`${id}-means`}>
        {t("setup.level.drive")} <AboutScreen level="drive" />
      </p>
      <p id={`${id}-applies`}>{t("permissionLevel.applies")}</p>
      <div className="drive-step__answers">
        <button
          className="button button--secondary"
          data-start
          type="button"
          onClick={answer(level)}
        >
          {t("permissionLevel.toDrive.keep", { level: t(`permissionLevel.${level}`) })}
        </button>
        <button
          aria-disabled={!ready}
          className="button button--primary"
          type="button"
          onClick={answer("drive")}
        >
          {t("permissionLevel.toDrive.confirm")}
        </button>
      </div>
    </div>
  );
}
