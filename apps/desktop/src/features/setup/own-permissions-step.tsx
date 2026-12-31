import { useEffect, useRef, useState } from "react";
import type { DesktopAppState } from "../../../contracts/desktop-state";
import {
  OWN_PERMISSIONS,
  type OwnPermission,
  type OwnPermissions,
  type PiDesktopApi,
} from "../../../contracts/ipc";
import { useTranslation } from "../../i18n";
import { pushedValue } from "../../lib/use-pushed";
import { Step, Tick } from "./setup-view";

/** Null until it is known whether Mahoraga needs permissions of its own, and `none` if it does not. */
export const ownPermissions = pushedValue<OwnPermissions | "none">(
  (api) =>
    api.getOwnPermissions().then(
      (own) => own ?? "none",
      (error: unknown) => {
        console.error("[setup] getOwnPermissions failed", error);
        return "none";
      },
    ),
  (api, listener) => api.onOwnPermissionsChanged(listener),
);

const RETURN_KEY = "mahoraga.setup.return";

/**
 * Whether setup was open when the person left for System Settings. Whoever closes Mahoraga then, it
 * or macOS itself, setup is there again at this step.
 */
export const setupReturn = {
  mark: () => window.localStorage.setItem(RETURN_KEY, "1"),
  waiting: () => window.localStorage.getItem(RETURN_KEY) !== null,
  clear: () => window.localStorage.removeItem(RETURN_KEY),
};

/** Mahoraga's own two macOS permissions, in place of Freefall's step. */
export function OwnPermissionsStep(props: {
  readonly api: PiDesktopApi;
  readonly state: DesktopAppState;
  readonly own: OwnPermissions;
}) {
  const { api, state, own } = props;
  const { t } = useTranslation();
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!setupReturn.waiting()) return;
    // After setup itself, which takes the focus when it opens.
    queueMicrotask(() => {
      list.current?.focus({ preventScroll: true });
      list.current?.closest("section")?.scrollIntoView({ block: "center" });
    });
  }, []);
  // The button of a permission that was just turned on is gone, and the focus went with it.
  useEffect(() => {
    if (document.activeElement === document.body) list.current?.focus({ preventScroll: true });
  }, [own]);

  const allow = (permission: OwnPermission) => {
    setupReturn.mark();
    api.allowOwnPermission(permission).catch((error: unknown) => {
      console.error("[setup] allowOwnPermission failed", error);
    });
  };
  const done = !own.reopen && OWN_PERMISSIONS.every((name) => own.status[name] === "on");
  return (
    <Step
      number={3}
      title={t("setup.screen.title")}
      body={done ? undefined : t("setup.own.body")}
      done={done}
    >
      <ul
        aria-label={t("setup.screen.title")}
        className="setup__permissions"
        data-compact={done}
        ref={list}
        tabIndex={-1}
      >
        {OWN_PERMISSIONS.map((permission) => {
          const name = t(`setup.own.${permission}`);
          const allowed = own.status[permission] === "on";
          return (
            <li key={permission} data-allowed={allowed} data-testid={`setup-own-${permission}`}>
              <span className="setup__mark">{allowed ? <Tick /> : null}</span>
              <span>
                {name}
                {done ? null : (
                  <span className="setup__muted">{t(`setup.own.${permission}.why`)}</span>
                )}
              </span>
              <span className="setup__own-state">
                <span className={done ? "sr-only" : "setup__muted"} role="status">
                  <span className="sr-only">{name} </span>
                  {t(`setup.own.${own.status[permission]}`)}
                </span>
                {allowed ? null : (
                  <button
                    className="button button--ghost"
                    type="button"
                    onClick={() => allow(permission)}
                  >
                    {t(own.asked.includes(permission) ? "setup.own.settings" : "setup.own.ask", {
                      name,
                    })}
                  </button>
                )}
              </span>
              {permission === "screen-recording" && own.reopen ? (
                <Reopen
                  api={api}
                  busy={state.workspaces.some(({ sessions }) =>
                    sessions.some(({ status }) => status === "running"),
                  )}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </Step>
  );
}

function Reopen({ api, busy }: { readonly api: PiDesktopApi; readonly busy: boolean }) {
  const { t } = useTranslation();
  const [asked, setAsked] = useState(false);
  const reopen = () => {
    setAsked(true);
    setupReturn.mark();
    api.relaunchApplication().catch((error: unknown) => {
      console.error("[setup] relaunchApplication failed", error);
      setAsked(false);
    });
  };
  return (
    <div className="setup__callout" data-testid="setup-own-reopen">
      <p>{t("setup.own.reopen.why")}</p>
      {busy ? <p>{t("setup.own.reopen.busy")}</p> : null}
      <button className="button button--ghost" disabled={asked} type="button" onClick={reopen}>
        {t("setup.own.reopen")}
      </button>
    </div>
  );
}
