import { useEffect, useRef, type RefObject } from "react";
import { formatShortcut, platformShortcutModifier } from "../../../contracts/ipc";
import { isEventInsideTerminal } from "../../app/app-shell-utils";
import { StopSquareIcon } from "../../ui/icons";
import { APP_WINDOW } from "../../ui/dialog-focus";

/** Stop for the run that the page shows, with a key that also works while a message is typed. */
export function StopButton({
  onStop,
  composerRef,
}: {
  readonly onStop: () => void;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const platform = window.piApp?.platform ?? "linux";
  const stopRef = useRef(onStop);
  stopRef.current = onStop;
  useEffect(() => {
    const stopOnKey = (event: KeyboardEvent) => {
      const isStop =
        event.key === "." &&
        !event.altKey &&
        platformShortcutModifier(platform, { meta: event.metaKey, control: event.ctrlKey });
      // A question or another window in front covers the button, and so its key too.
      if (!isStop || isEventInsideTerminal(event) || document.querySelector(APP_WINDOW)) return;
      event.preventDefault();
      if (!event.repeat) stopRef.current();
    };
    window.addEventListener("keydown", stopOnKey);
    return () => window.removeEventListener("keydown", stopOnKey);
  }, [platform]);

  return (
    <div className="shortcut-tooltip-wrap composer__stop">
      <button
        aria-label="Stop run"
        className="button button--primary button--cta-icon"
        data-testid="stop"
        type="button"
        onClick={() => {
          onStop();
          // The button goes with the run, and what is typed next is still a message.
          composerRef.current?.focus();
        }}
      >
        <StopSquareIcon />
      </button>
      <span className="shortcut-tooltip composer__stop-tooltip" role="tooltip">
        <span>Stop</span>
        <kbd>{formatShortcut(platform, ".")}</kbd>
      </span>
    </div>
  );
}
