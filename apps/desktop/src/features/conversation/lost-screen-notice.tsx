import { useState } from "react";
import { effectivePermissionLevel, type SessionRecord } from "../../../contracts/desktop-state";
import type { LostScreen, PiDesktopApi } from "../../../contracts/ipc";
import { useTranslation } from "../../i18n";
import { usePushed } from "../../lib/use-pushed";
import { CloseIcon } from "../../ui/icons";
import { focusComposerAfter } from "../extensions/focus-composer";
import type { PermissionLevelState } from "../settings/permission-level-picker";
import { openSetup } from "../setup/open-setup";

const readLostScreen = (api: PiDesktopApi) => api.getLostScreen();
const onLostScreen = (api: PiDesktopApi, listener: (lost: LostScreen | null) => void) =>
  api.onLostScreenChanged(listener);

/** By chat, the loss whose notice was dismissed there. The next loss is said again. */
const dismissedIn = new Map<string, string>();

/** The person's click on the button, and how far it got. */
interface Attempt {
  readonly since: string;
  readonly step: "asked" | "launched" | "failed";
}

const WORDS = {
  failed: "lostScreen.failed",
  stopped: "lostScreen.stopped",
  "needs-permission": "lostScreen.needs-permission",
  opening: "setup.screen.status.starting",
  "gave-up": "stoppedScreen.failed",
} as const;

function whatToShow(
  lost: LostScreen,
  attempt: Attempt | undefined,
  lastMessageAt: string | undefined,
): keyof typeof WORDS | undefined {
  const step = attempt?.since === lost.since ? attempt.step : undefined;
  if (step === "failed" || (step === "launched" && lost.status === "failed")) return "gave-up";
  if (step === "asked" || (step === "launched" && lost.status === "starting")) return "opening";
  if (lost.status === "starting") return undefined;
  // These two may be on purpose, so they wait until a message went without the screen.
  const waits = lost.status === "stopped" || lost.status === "needs-permission";
  return waits && (lastMessageAt ?? "") <= lost.since ? undefined : lost.status;
}

/** Above the message box: the agent cannot use the screen, and the person's way to get it back. */
export function LostScreenNotice({
  session,
  levelState,
}: {
  readonly session: SessionRecord;
  readonly levelState: PermissionLevelState;
}) {
  const { t } = useTranslation();
  const lost = usePushed(readLostScreen, onLostScreen);
  const [attempt, setAttempt] = useState<Attempt>();
  const [dismissed, setDismissed] = useState(() => dismissedIn.get(session.id));

  // At Talk the agent is not offered the screen, so there is nothing to lose.
  const shown =
    lost && lost.since !== dismissed && effectivePermissionLevel(levelState) !== "talk"
      ? whatToShow(lost, attempt, session.lastInteractedAt)
      : undefined;

  const openScreenApp = (since: string) => {
    setAttempt({ since, step: "asked" });
    window.piApp?.openScreenApp().then(
      () => setAttempt({ since, step: "launched" }),
      (error: unknown) => {
        console.error("[renderer] openScreenApp failed", error);
        setAttempt({ since, step: "failed" });
      },
    );
  };

  // The words' element stays, so a screen reader hears them when they come.
  return (
    <div className="lost-screen" data-testid="lost-screen">
      <p role="status">{shown ? t(WORDS[shown]) : null}</p>
      {lost && (shown === "failed" || shown === "stopped") ? (
        <button
          className="button button--ghost"
          type="button"
          onClick={(event) =>
            focusComposerAfter(event.currentTarget, () => openScreenApp(lost.since))
          }
        >
          {t(shown === "failed" ? "setup.screen.restart" : "setup.screen.open")}
        </button>
      ) : null}
      {shown === "gave-up" || shown === "needs-permission" ? (
        <button
          className="button button--ghost"
          type="button"
          onClick={() => {
            setAttempt(undefined);
            openSetup();
          }}
        >
          {t("stoppedScreen.setup")}
        </button>
      ) : null}
      {lost && shown ? (
        <button
          aria-label={t("lostScreen.dismiss")}
          className="icon-button lost-screen__dismiss"
          type="button"
          onClick={(event) =>
            focusComposerAfter(event.currentTarget, () => {
              dismissedIn.set(session.id, lost.since);
              setDismissed(lost.since);
            })
          }
        >
          <CloseIcon />
        </button>
      ) : null}
    </div>
  );
}
