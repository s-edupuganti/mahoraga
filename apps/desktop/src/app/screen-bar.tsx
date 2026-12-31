import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { PiDesktopApi, ScreenBarState } from "../../contracts/ipc";
import { useTranslation } from "../i18n";
import { LoadingWheel } from "../ui/loading-wheel";

export function ScreenBarFrame({
  api,
  children,
}: {
  readonly api: PiDesktopApi | undefined;
  /** What the bar covers; a window that is only a bar has nothing under it. */
  readonly children?: ReactNode;
}) {
  const [bar, setBar] = useState<ScreenBarState | null>(null);
  const focused = useRef<Element | null>(null);

  useEffect(() => {
    if (!api) return;
    let pushed = false;
    const accept = (next: ScreenBarState | null) => {
      if (next) focused.current ??= document.activeElement;
      setBar(next);
    };
    const unsubscribe = api.onScreenBarChanged((next) => {
      pushed = true;
      accept(next);
    });
    api.getScreenBar().then(
      (current) => {
        if (!pushed) accept(current);
      },
      (error: unknown) => console.error("[renderer] getScreenBar failed", error),
    );
    return unsubscribe;
  }, [api]);

  const shown = bar !== null;
  useEffect(() => {
    if (shown) return;
    const element = focused.current;
    focused.current = null;
    if (element instanceof HTMLElement) element.focus({ preventScroll: true });
  }, [shown]);

  return (
    <>
      <div
        className={bar ? "screen-bar-app screen-bar-app--covered" : "screen-bar-app"}
        inert={shown}
        style={bar ? { width: bar.width, height: bar.height } : undefined}
      >
        {children}
      </div>
      {/* A new bar gets new buttons, so a press that began on the one before ends on none. */}
      {api && bar ? <ScreenBar key={bar.id} api={api} bar={bar} /> : null}
    </>
  );
}

function ScreenBar({
  api,
  bar: { id, words, thread, missedStop },
}: {
  readonly api: PiDesktopApi;
  readonly bar: ScreenBarState;
}) {
  const { t } = useTranslation();
  const threadId = useId();

  // Each bar is a window, so its thread is also its name for VoiceOver and in the Window menu.
  useEffect(() => {
    if (thread === undefined) return;
    const before = document.title;
    document.title = thread;
    return () => {
      document.title = before;
    };
  }, [thread]);

  return (
    <div className="screen-bar" data-testid="screen-bar">
      <button
        type="button"
        className="screen-bar__open"
        title={t("screenBar.open")}
        onClick={() => api.leaveScreenBar(id)}
      >
        <LoadingWheel />
        <span className="screen-bar__text">
          {thread === undefined ? null : (
            <span id={threadId} className="screen-bar__thread" dir="auto" title={thread}>
              {thread}
            </span>
          )}
          {missedStop ? (
            <span className="screen-bar__words screen-bar__words--missed" role="alert">
              {t("screenBar.missedStop")}
            </span>
          ) : (
            <span className="screen-bar__words">{words ?? t("screenBar.working")}</span>
          )}
        </span>
      </button>
      <button
        type="button"
        className="screen-bar__stop"
        aria-describedby={threadId}
        onClick={() => {
          api.stopScreenBar(id).catch((error: unknown) => {
            console.error("[renderer] stopScreenBar failed", error);
          });
        }}
      >
        {t("screenBar.stop")}
      </button>
    </div>
  );
}
