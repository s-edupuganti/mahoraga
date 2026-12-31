import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { effectivePermissionLevel } from "../../../contracts/desktop-state";
import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";
import { isHeldPress } from "./drive-step";
import { LevelMenu, type LevelMenuView } from "./level-menu";
import type { PermissionLevelState } from "./permission-level-picker";
import { takesSecondStep } from "./permission-levels";

interface OpenMenu {
  /** The level its choices were made for. */
  readonly at: PermissionLevel;
  readonly view: LevelMenuView;
  /** Opened with the keyboard it takes the focus; opened with the mouse the message box keeps it. */
  readonly takesFocus: boolean;
}

const MODIFIERS = new Set(["Alt", "CapsLock", "Control", "Fn", "Meta", "Shift"]);

/** Says beside the message box how much the agent may do, and changes it there. */
export function LevelButton({ state }: { readonly state: PermissionLevelState }) {
  const { t } = useTranslation();
  const level = effectivePermissionLevel(state);
  const [menu, setMenu] = useState<OpenMenu>();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const open = menu !== undefined;
  const asksAboutDrive = menu?.view === "to-drive";

  const close = () => {
    if (menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus();
    setMenu(undefined);
  };

  useLayoutEffect(() => {
    const start = menuRef.current?.querySelector<HTMLElement>("[data-start]");
    if (menu?.takesFocus) start?.focus();
    else if (menu?.view !== "to-drive") start?.scrollIntoView({ block: "nearest" });
  }, [menu?.takesFocus, menu?.view]);

  // After every render, before it is seen.
  useLayoutEffect(() => {
    if (!menu) return;
    // Changed elsewhere, the choices would move under the pointer.
    if (menu.at !== level) close();
    // A question is answered first.
    else if (document.querySelector("[aria-modal='true'], .extension-dialog-backdrop"))
      setMenu(undefined);
  });

  useEffect(() => {
    if (!open) return undefined;
    const outside = (event: Event) => !menuRef.current?.contains(event.target as Node);
    const onPointerDown = (event: PointerEvent) => {
      if (outside(event) && !buttonRef.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (outside(event)) setMenu(undefined);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (outside(event) && asksAboutDrive && event.key === "Enter" && !event.isComposing) {
        // Meant as an answer here, it would send what is half written in the message box.
        event.preventDefault();
        event.stopPropagation();
      } else if (outside(event) && !MODIFIERS.has(event.key)) {
        // Meant for the message box or the app, which get it.
        setMenu(undefined);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, asksAboutDrive]);

  const pick = (next: PermissionLevel) => {
    if (!menu || state.permissionLevelOverride) return;
    if (menu.view !== "to-drive" && takesSecondStep(level, next)) {
      setMenu({ ...menu, view: "to-drive" });
      return;
    }
    close();
    if (next === level) return;
    window.piApp?.setPermissionLevel(next).catch((error: unknown) => {
      console.error("[renderer] setPermissionLevel failed", error);
    });
  };

  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("permissionLevel.now", { level: t(`permissionLevel.${level}.short`) })}
        className="level-button"
        data-testid="level-button"
        ref={buttonRef}
        title={t(`permissionLevel.${level}.description`)}
        type="button"
        onClick={(event) => {
          if (event.detail > 1) return;
          if (open) close();
          // A press of a key, or VoiceOver's, comes as a click that counts none.
          else setMenu({ at: level, view: "everyday", takesFocus: event.detail === 0 });
        }}
        onKeyDown={(event) => {
          if (isHeldPress(event)) event.preventDefault();
        }}
        onMouseDown={(event) => event.preventDefault()}
      >
        {t(`permissionLevel.${level}.short`)}
      </button>
      {menu
        ? createPortal(
            <LevelMenu
              forced={state.permissionLevelOverride}
              level={menu.at}
              menuRef={menuRef}
              view={menu.view}
              onClose={close}
              onMore={() => setMenu({ ...menu, view: "all" })}
              onPick={pick}
            />,
            document.body,
          )
        : null}
    </>
  );
}
