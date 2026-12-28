import { useEffect, useRef, useState } from "react";
import { useTranslation } from "../../i18n";
import { openSetup } from "../setup/open-setup";

/** The call id of the step that last found Freefall stopped, while it still is. */
function useStoppedScreenStep(): string | null {
  const [callId, setCallId] = useState<string | null>(null);
  useEffect(() => {
    const api = window.piApp;
    if (!api) return;
    let pushed = false;
    const unsubscribe = api.onStoppedScreenStepChanged((next) => {
      pushed = true;
      setCallId(next);
    });
    api.getStoppedScreenStep().then(
      (current) => {
        if (!pushed) setCallId(current);
      },
      (error: unknown) => console.error("[renderer] getStoppedScreenStep failed", error),
    );
    return unsubscribe;
  }, []);
  return callId;
}

/** Under the newest step a stopped Freefall refused: why, and the person's way to let it go on. */
export function StoppedScreenNotice({ callId }: { readonly callId: string }) {
  const { t } = useTranslation();
  const stoppedAt = useStoppedScreenStep();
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
    <div className="stopped-screen" data-testid="stopped-screen">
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
