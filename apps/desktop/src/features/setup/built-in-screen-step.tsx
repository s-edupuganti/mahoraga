import { useCallback, useEffect, useRef, useState } from "react";
import {
  NOTHING_KNOWN,
  SCREEN_HELPER_NAME,
  type BuiltInPermission,
  type BuiltInPermissions,
} from "../../../contracts/built-in-permissions";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { useTranslation } from "../../i18n";
import { ipcErrorText, Step, Tick } from "./setup-view";

const ROWS: readonly BuiltInPermission[] = ["screenRecording", "appControl"];
const READ_TIMEOUT_MS = 5_000;

/** Read when setup opens, when the person comes back to the window, and when `read` is called. */
function useBuiltInPermissions(api: PiDesktopApi) {
  const [permissions, setPermissions] = useState<BuiltInPermissions>(NOTHING_KNOWN);
  const latest = useRef(0);
  const read = useCallback(() => {
    const request = ++latest.current;
    const show = (next: BuiltInPermissions) => {
      if (request === latest.current) setPermissions(next);
    };
    // Without an answer, what is shown is from before and may not be true any more.
    const timer = window.setTimeout(() => show(NOTHING_KNOWN), READ_TIMEOUT_MS);
    const answered = (next: BuiltInPermissions) => {
      window.clearTimeout(timer);
      show(next);
    };
    api.readBuiltInPermissions().then(answered, (error: unknown) => {
      console.error("[setup] readBuiltInPermissions failed", error);
      answered(NOTHING_KNOWN);
    });
  }, [api]);
  useEffect(() => {
    const stop = api.onWindowFocused(read);
    read();
    return () => {
      latest.current += 1;
      stop();
    };
  }, [api, read]);
  return { permissions, read };
}

/** The macOS permissions of the driver inside Mahoraga, in place of Freefall's step. */
export function BuiltInScreenStep({ api }: { readonly api: PiDesktopApi }) {
  const { t } = useTranslation();
  const { permissions, read } = useBuiltInPermissions(api);
  const [asked, setAsked] = useState<readonly BuiltInPermission[]>([]);
  const [error, setError] = useState<string>();
  const list = useRef<HTMLUListElement>(null);

  // The button of a permission that was just turned on is gone, and the focus went with it.
  useEffect(() => {
    if (document.activeElement === document.body) list.current?.focus({ preventScroll: true });
  }, [permissions]);

  // Control of only some apps is not done: file windows stay out of reach.
  const isAllowed = (which: BuiltInPermission) =>
    permissions[which] === "on" || permissions[which] === "all_apps";
  const done = ROWS.every(isAllowed);
  return (
    <Step
      number={3}
      title={t("setup.screen.title")}
      body={done ? undefined : t("setup.builtIn.body", { helper: SCREEN_HELPER_NAME })}
      done={done}
    >
      <ul
        aria-label={t("setup.screen.title")}
        className="setup__permissions"
        data-compact={done}
        ref={list}
        tabIndex={-1}
      >
        {ROWS.map((which) => {
          const name = t(`setup.builtIn.${which}`);
          const allowed = isAllowed(which);
          const perApp = permissions[which] === "per_app";
          // macOS asks once, and never about a list that is there.
          const toSettings = perApp || asked.includes(which);
          const press = () => {
            setAsked((before) => [...before, which]);
            setError(undefined);
            (toSettings
              ? api.openBuiltInPermissionSettings(which)
              : api.askForBuiltInPermission(which)
            )
              .catch((cause: unknown) => setError(ipcErrorText(cause)))
              .finally(read);
          };
          return (
            <li key={which} data-allowed={allowed} data-testid={`setup-built-in-${which}`}>
              <span className="setup__mark">{allowed ? <Tick /> : null}</span>
              <span>
                {name}
                {done ? null : (
                  <span className="setup__muted">{t(`setup.builtIn.${which}.why`)}</span>
                )}
              </span>
              <span className="setup__permission-state">
                <span className={done ? "sr-only" : "setup__muted"} role="status">
                  <span className="sr-only">{name} </span>
                  {t(`setup.builtIn.state.${permissions[which]}`)}
                </span>
                {allowed ? null : (
                  <button className="button button--ghost" type="button" onClick={press}>
                    {t(toSettings ? "setup.builtIn.settings" : "setup.builtIn.ask", { name })}
                  </button>
                )}
              </span>
              {perApp ? <p className="setup__callout">{t("setup.builtIn.perApp")}</p> : null}
            </li>
          );
        })}
      </ul>
      {error ? (
        <p className="setup__error" role="alert">
          {error}
        </p>
      ) : null}
    </Step>
  );
}
