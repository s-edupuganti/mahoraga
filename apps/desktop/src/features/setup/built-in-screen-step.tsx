import { useCallback, useEffect, useRef, useState } from "react";
import {
  LISTED_AS,
  NOTHING_KNOWN,
  type BuiltInPermission,
  type BuiltInPermissions,
} from "../../../contracts/built-in-permissions";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { useTranslation } from "../../i18n";
import { ipcErrorText, Step, Tick } from "./setup-view";

const ROWS: readonly BuiltInPermission[] = ["screenRecording", "appControl"];
const READ_TIMEOUT_MS = 5_000;
const COMMANDS_ID = "setup-built-in-commands";

/** Read when setup opens, when the person comes back to the window, and when `read` is called. */
function useBuiltInPermissions(api: PiDesktopApi) {
  const [permissions, setPermissions] = useState<BuiltInPermissions>(NOTHING_KNOWN);
  const [readError, setReadError] = useState<string>();
  const latest = useRef(0);
  const read = useCallback(() => {
    const request = ++latest.current;
    const show = (next: BuiltInPermissions) => {
      if (request === latest.current) setPermissions(next);
    };
    // Without an answer, what is shown is from before and may not be true any more.
    const timer = window.setTimeout(() => show(NOTHING_KNOWN), READ_TIMEOUT_MS);
    const answered = (next: BuiltInPermissions, error?: string) => {
      window.clearTimeout(timer);
      show(next);
      if (request === latest.current) setReadError(error);
    };
    api.readBuiltInPermissions().then(
      (next) => answered(next),
      (error: unknown) => {
        console.error("[setup] readBuiltInPermissions failed", error);
        answered(NOTHING_KNOWN, ipcErrorText(error));
      },
    );
  }, [api]);
  useEffect(() => {
    const stop = api.onWindowFocused(read);
    read();
    return () => {
      latest.current += 1;
      stop();
    };
  }, [api, read]);
  return { permissions, readError, read };
}

/** The macOS permissions of the driver inside Mahoraga, in place of Freefall's step. */
export function BuiltInScreenStep({ api }: { readonly api: PiDesktopApi }) {
  const { t } = useTranslation();
  const { permissions, readError, read } = useBuiltInPermissions(api);
  const [asked, setAsked] = useState<readonly BuiltInPermission[]>([]);
  const [error, setError] = useState<string>();

  // Control of only some apps is not done: file windows stay out of reach.
  const isAllowed = (which: BuiltInPermission) =>
    permissions[which] === "on" || permissions[which] === "all_apps";
  const done = ROWS.every(isAllowed);
  // A press fails for the same reason, so it is said once.
  const problem = permissions.problem
    ? t(`setup.builtIn.problem.${permissions.problem}`, { needs: permissions.needs ?? "" })
    : (readError ?? error);
  return (
    <Step
      number={3}
      title={t("setup.screen.title")}
      body={done ? undefined : t("setup.builtIn.body")}
      done={done}
    >
      <ul className="setup__permissions" data-compact={done}>
        {ROWS.map((which) => {
          const name = t(`setup.builtIn.${which}`);
          const listedAs = LISTED_AS[which];
          const allowed = isAllowed(which);
          const perApp = permissions[which] === "per_app";
          // After the first press, and where a list is already there, System Settings is the way on.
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
                {allowed ? null : (
                  <span className="setup__muted">{t("setup.builtIn.listedAs", { listedAs })}</span>
                )}
              </span>
              <span className="setup__permission-state">
                <span className={done ? "sr-only" : "setup__muted"} role="status">
                  <span className="sr-only">{name} </span>
                  {t(`setup.builtIn.state.${permissions[which]}`)}
                </span>
                {allowed ? null : (
                  <button
                    aria-describedby={which === "screenRecording" ? COMMANDS_ID : undefined}
                    className="button button--ghost"
                    type="button"
                    onClick={press}
                  >
                    {/* For app control macOS shows no question, so its first press leads there too. */}
                    {t(
                      toSettings || which === "appControl"
                        ? "setup.builtIn.settings"
                        : "setup.builtIn.ask",
                      { name },
                    )}
                  </button>
                )}
              </span>
              {which === "screenRecording" ? (
                // Said before the person allows it, and as long as it is on. #520 takes it away.
                <p className={allowed ? "setup__how setup__muted" : "setup__how"} id={COMMANDS_ID}>
                  {t("setup.builtIn.commands")}
                </p>
              ) : null}
              {perApp ? (
                <p className="setup__callout">{t("setup.builtIn.perApp", { listedAs })}</p>
              ) : which === "appControl" && !allowed ? (
                <div className="setup__how">
                  <p>{t("setup.builtIn.how")}</p>
                  <ol>
                    <li>{t("setup.builtIn.how.find")}</li>
                    <li>{t("setup.builtIn.how.pick", { listedAs })}</li>
                    <li>{t("setup.builtIn.how.choose")}</li>
                  </ol>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {problem ? (
        <p className="setup__error" role="alert">
          {problem}
        </p>
      ) : null}
    </Step>
  );
}
