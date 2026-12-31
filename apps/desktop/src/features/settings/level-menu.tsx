import { useId, useLayoutEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";
import { CheckIcon } from "../../ui/icons";
import { levelChoices } from "./permission-levels";

export type LevelMenuView = "everyday" | "all" | "to-drive";

interface LevelMenuProps {
  /** The level now. */
  readonly level: PermissionLevel;
  /** The level set from outside, which leaves nothing to choose. */
  readonly forced: PermissionLevel | undefined;
  readonly view: LevelMenuView;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly onPick: (level: PermissionLevel) => void;
  readonly onMore: () => void;
  readonly onClose: () => void;
}

/** A key held down repeats its press. Only the first one is meant. */
export function isHeldPress(event: KeyboardEvent): boolean {
  return event.repeat && (event.key === "Enter" || event.key === " ");
}

/** The levels to choose from, or the step before Drive. `data-start` is where the keyboard starts. */
export function LevelMenu({
  level,
  forced,
  view,
  menuRef,
  onPick,
  onMore,
  onClose,
}: LevelMenuProps) {
  const { t } = useTranslation();
  const id = useId();
  const toDrive = view === "to-drive";
  const shownAt = useRef(Infinity);

  useLayoutEffect(() => {
    shownAt.current = performance.now();
  }, [view]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (isHeldPress(event)) {
      event.preventDefault();
      return;
    }
    const buttons = [...event.currentTarget.querySelectorAll("button")];
    const at = buttons.findIndex((button) => button === document.activeElement);
    const moves: Partial<Record<string, number>> = toDrive
      ? // The arrows scroll the text, which a small window cannot show whole.
        { Tab: at + (event.shiftKey ? -1 : 1) }
      : { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 };
    const next = moves[event.key];
    if (next === undefined && event.key !== "Tab") return;
    event.preventDefault();
    if (next === undefined) onClose();
    else buttons.at(next % buttons.length)?.focus();
  };

  return (
    <div
      className="level-menu"
      data-testid="level-menu"
      ref={menuRef}
      onClickCapture={(event) => {
        // The second half of a double click is for what was here before it. So is a click made
        // before this was shown, which a busy window hands over late.
        if (event.detail > 1 || event.timeStamp < shownAt.current) event.stopPropagation();
      }}
      onKeyDown={handleKeyDown}
      // A click leaves the focus where the person writes.
      onMouseDown={(event) => event.preventDefault()}
    >
      {toDrive ? (
        <div
          aria-describedby={`${id}-means ${id}-applies`}
          aria-labelledby={`${id}-title`}
          className="level-menu__step"
          role="dialog"
        >
          <p className="level-menu__name" id={`${id}-title`}>
            {t("permissionLevel.toDrive.title")}
          </p>
          <p id={`${id}-means`}>{t("setup.level.drive")}</p>
          <p id={`${id}-applies`}>{t("permissionLevel.applies")}</p>
          <div className="level-menu__answers">
            <button
              className="button button--secondary"
              data-start
              type="button"
              onClick={() => onPick(level)}
            >
              {t("permissionLevel.toDrive.keep", { level: t(`permissionLevel.${level}`) })}
            </button>
            <button
              className="button button--primary"
              type="button"
              onClick={() => onPick("drive")}
            >
              {t("permissionLevel.toDrive.confirm")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <p className="level-menu__note" id={`${id}-note`}>
            {forced
              ? t("permissionLevel.locked", { level: t(`permissionLevel.${forced}`) })
              : t("permissionLevel.applies")}
          </p>
          <div aria-describedby={`${id}-note`} aria-label={t("permissionLevel.title")} role="menu">
            {levelChoices(level, view).map((choice) => (
              <button
                aria-checked={choice.level === level}
                aria-describedby={`${id}-${choice.level}`}
                aria-disabled={forced !== undefined}
                aria-labelledby={`${id}-${choice.level}-name`}
                className="level-menu__item"
                data-start={choice.level === level || undefined}
                key={choice.level}
                role="menuitemradio"
                tabIndex={-1}
                type="button"
                onClick={() => onPick(choice.level)}
              >
                <span>
                  <span className="level-menu__name" id={`${id}-${choice.level}-name`}>
                    {t(choice.name)}
                  </span>
                  <span className="level-menu__says" id={`${id}-${choice.level}`}>
                    {t(choice.says)}
                  </span>
                </span>
                {choice.level === level ? <CheckIcon /> : null}
              </button>
            ))}
            {levelChoices(level, view).length < levelChoices(level, "all").length ? (
              <button
                className="level-menu__item level-menu__more"
                role="menuitem"
                tabIndex={-1}
                type="button"
                onClick={onMore}
              >
                {t("permissionLevel.more")}
              </button>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}
