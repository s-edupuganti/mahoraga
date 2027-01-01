import { useEffect, useState } from "react";
import { effectivePermissionLevel, type DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { useTranslation } from "../../i18n";
import { openSetup, SETUP_DONE_KEY } from "./open-setup";

/** Set once this was decided, whether there was something to say or not. */
const TOLD_KEY = "mahoraga.screen-driver.told";

/** In this page, until the person is done with it. Settings takes the notice away for a while. */
let saying = false;

/**
 * Said once to somebody whose agent used the screen through Freefall until now: Mahoraga does it by
 * itself, and needs two permissions for that. Someone new never reads of Freefall.
 */
export function NewDriverNotice({
  api,
  state,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly state: DesktopAppState;
}) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(saying);
  // As it was when the window opened. Setup and the first chat come later for someone new.
  const [usedBefore] = useState(
    () =>
      window.localStorage.getItem(SETUP_DONE_KEY) !== null ||
      state.workspaces.some((workspace) => workspace.sessions.length > 0),
  );

  const done = () => {
    saying = false;
    setShown(false);
  };

  useEffect(() => {
    const told = () => window.localStorage.getItem(TOLD_KEY) !== null;
    if (!api?.usesBuiltInScreen || told()) return;
    if (!usedBefore) {
      window.localStorage.setItem(TOLD_KEY, "1");
      return;
    }
    let live = true;
    api.getScreenSetup().then(
      (freefall) => {
        // Null: this launch is not about setup. Another window may have said it meanwhile.
        if (!live || !freefall || told()) return;
        window.localStorage.setItem(TOLD_KEY, "1");
        saying = freefall.status !== "not-installed" && !freefall.needsChoice;
        setShown(saying);
      },
      (error: unknown) => {
        console.error("[setup] getScreenSetup failed", error);
      },
    );
    return () => {
      live = false;
    };
  }, [api, usedBefore]);

  if (!shown) return null;
  return (
    <div className="new-driver-notice" data-testid="new-driver-notice" role="status">
      <div className="new-driver-notice__words">
        <p>{t("newDriver.what")}</p>
        {effectivePermissionLevel(state) === "drive" ? <p>{t("newDriver.atDrive")}</p> : null}
      </div>
      <div className="new-driver-notice__answers">
        <button
          className="button button--primary"
          type="button"
          onClick={() => {
            done();
            openSetup();
          }}
        >
          {t("stoppedScreen.setup")}
        </button>
        <button className="button button--ghost" type="button" onClick={done}>
          {t("lostScreen.dismiss")}
        </button>
      </div>
    </div>
  );
}
