import { useRef, useState } from "react";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { useTranslation } from "../../i18n";
import { usePushed } from "../../lib/use-pushed";
import { openSetup } from "../setup/open-setup";

// The call id of the step that last found Freefall stopped, while it still is.
const readStoppedAt = (api: PiDesktopApi) => api.getStoppedScreenStep();
const onStoppedAt = (api: PiDesktopApi, listener: (callId: string | null) => void) =>
  api.onStoppedScreenStepChanged(listener);

/** Under the newest step a stopped Freefall refused: why, and the person's way to let it go on. */
export function StoppedScreenNotice({ callId }: { readonly callId: string }) {
  const { t } = useTranslation();
  const stoppedAt = usePushed(readStoppedAt, onStoppedAt);
  const [phase, setPhase] = useState<"stopped" | "reopening" | "open" | "failed">("stopped");
  const words = useRef<HTMLParagraphElement>(null);

  if (stoppedAt !== callId && (phase === "stopped" || stoppedAt !== null)) return null;

  const reopen = () => {
    if (phase === "reopening") return;
    // The button goes away, so the words take its place for the keyboard and a screen reader.
    words.current?.focus();
    setPhase("reopening");
    window.piApp?.reopenStoppedScreen().then(
      (open) => setPhase(open ? "open" : "failed"),
      (error: unknown) => {
        console.error("[renderer] reopenStoppedScreen failed", error);
        setPhase("failed");
      },
    );
  };

  return (
    <div className="stopped-screen" data-phase={phase} data-testid="stopped-screen">
      <p ref={words} role="status" tabIndex={-1}>
        {t(phase === "stopped" ? "stoppedScreen.why" : `stoppedScreen.${phase}`)}
      </p>
      {phase === "stopped" ? (
        <button className="button button--secondary" type="button" onClick={reopen}>
          {t("stoppedScreen.reopen")}
        </button>
      ) : null}
      {phase === "failed" ? (
        <button
          className="button button--secondary"
          type="button"
          onClick={() => {
            setPhase("stopped");
            openSetup();
          }}
        >
          {t("stoppedScreen.setup")}
        </button>
      ) : null}
    </div>
  );
}
