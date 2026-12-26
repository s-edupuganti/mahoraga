import { useRef } from "react";
import type { AppView } from "../../contracts/desktop-state";

type SecondaryView = Extract<AppView, "settings" | "skills" | "extensions">;

/** The Settings-style page that covers the app, if any, and the view to return to from it. */
export function useSecondaryView(activeView: AppView = "threads") {
  const returnView = useRef<AppView>("threads");
  const covered =
    activeView === "settings" || activeView === "skills" || activeView === "extensions";
  if (!covered) returnView.current = activeView;
  const secondarySurfaceView: SecondaryView | null = covered ? activeView : null;
  return { secondarySurfaceView, returnView };
}
