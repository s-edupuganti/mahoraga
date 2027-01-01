import { useState } from "react";
import type { DesktopAppState } from "../../contracts/desktop-state";
import type { PiDesktopApi } from "../../contracts/ipc";
import { NewDriverNotice } from "../features/setup/new-driver-notice";
import { CrashNotice } from "./desktop-recovery";

/** Kept here, because Settings takes the rest of the window away for a while. */
let crashNoticeDismissed = false;

/** What this window has to say above whatever it shows. */
export function WindowNotices({
  api,
  isBackFromCrash,
  state,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly isBackFromCrash: boolean;
  readonly state: DesktopAppState;
}) {
  const [dismissed, setDismissed] = useState(crashNoticeDismissed);
  const dismiss = () => {
    crashNoticeDismissed = true;
    setDismissed(true);
  };
  return (
    <div className="main__notices">
      {isBackFromCrash && !dismissed ? <CrashNotice onDismiss={dismiss} /> : null}
      <NewDriverNotice api={api} state={state} />
    </div>
  );
}
