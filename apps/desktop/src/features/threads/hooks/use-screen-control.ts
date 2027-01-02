import { useEffect, useState } from "react";
import type { PiDesktopApi } from "../../../../contracts/ipc";
import { screenModeEffect } from "../../../../contracts/screen-tools";

const LONGEST_WAIT_MS = 8_000;

/** Undefined while that is still being found out. Reads only what setup reads, so macOS asks nothing. */
async function canWorkTheScreen(api: PiDesktopApi): Promise<boolean | undefined> {
  if (api.usesBuiltInScreen) {
    const { appControl, screenRecording } = await api.readBuiltInPermissions();
    return appControl === "all_apps" && screenRecording === "on";
  }
  const screen = await api.getScreenSetup();
  if (screen?.status === "starting") return undefined;
  if (screen?.status !== "ready") return false;
  // One that has just connected tells its mode a little later.
  return screen.mode === undefined ? undefined : screenModeEffect(screen.mode) === "acts";
}

/**
 * Whether the agent can work with the apps on the screen now. No while that is not certain.
 * Freefall takes a picture to tell its mode and the driver inside Mahoraga starts a helper, so this
 * looks when something may have changed, and not all the time.
 */
export function useScreenControl(wanted: boolean): boolean {
  const [works, setWorks] = useState(false);
  useEffect(() => {
    const api = window.piApp;
    if (!wanted || !api) return undefined;
    let live = true;
    let looking = false;
    let lookAgain = false;
    let timer: number | undefined;
    const look = (wait = 250) => {
      window.clearTimeout(timer);
      if (looking) {
        lookAgain = true;
        return;
      }
      looking = true;
      const finish = (answer: boolean | undefined) => {
        looking = false;
        if (!live) return;
        // A yes from before the last change is none. What is shown stays until the next answer.
        if (answer !== true || !lookAgain) setWorks(answer === true);
        if (lookAgain) {
          lookAgain = false;
          look();
        } else if (answer === undefined && wait <= LONGEST_WAIT_MS) {
          timer = window.setTimeout(() => look(wait * 2), wait);
        }
      };
      canWorkTheScreen(api).then(finish, (error: unknown) => {
        console.error("[renderer] reading the screen's state failed", error);
        finish(false);
      });
    };
    const stopListening = [
      api.onWindowFocused(() => look()),
      // Setup lies over this page, and tells of its end this way.
      api.usesBuiltInScreen ? undefined : api.onStateChanged(() => look()),
    ];
    look();
    return () => {
      live = false;
      // Nobody looks from here on, so it is not known any more.
      setWorks(false);
      window.clearTimeout(timer);
      for (const stop of stopListening) stop?.();
    };
  }, [wanted]);
  return wanted && works;
}
