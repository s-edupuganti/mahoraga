import { useCallback, useEffect, useState } from "react";
import type { DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import type { ScreenSetup } from "../../../contracts/setup";
import { deriveModelOnboardingState } from "../settings/model-onboarding";
import { onOpenSetup } from "./open-setup";
import { SetupView } from "./setup-view";

const DONE_KEY = "mahoraga.setup.done";
const SCREEN_REFRESH_MS = 1_000;

/** Shows setup over the app on a first launch with no usable model, or when it is asked for. */
export function SetupGate({ api }: { readonly api: PiDesktopApi | undefined }) {
  const [timesAskedFor, setTimesAskedFor] = useState(0);
  useEffect(() => onOpenSetup(() => setTimesAskedFor((times) => times + 1)), []);
  if (!api || (timesAskedFor === 0 && window.localStorage.getItem(DONE_KEY))) return null;
  return <Setup key={timesAskedFor} api={api} askedFor={timesAskedFor > 0} />;
}

function Setup({ api, askedFor }: { readonly api: PiDesktopApi; readonly askedFor: boolean }) {
  const [phase, setPhase] = useState<"deciding" | "open" | "closed">(
    askedFor ? "open" : "deciding",
  );
  const [state, setState] = useState<DesktopAppState | null>(null);
  const [screen, setScreen] = useState<ScreenSetup | null>(null);

  const accept = useCallback((next: DesktopAppState) => {
    setState((current) => (current && next.revision < current.revision ? current : next));
  }, []);

  useEffect(() => {
    if (phase === "closed") return;
    const unsubscribe = api.onStateChanged((push) => {
      setState((current) => {
        // A push leaves the model catalog out when it did not change.
        const runtimeByWorkspace = push.runtimeByWorkspace ?? current?.runtimeByWorkspace;
        if (!runtimeByWorkspace || (current && push.revision < current.revision)) return current;
        return { ...push, runtimeByWorkspace };
      });
    });
    api.getState().then(accept, (error: unknown) => {
      console.error("[setup] getState failed", error);
    });
    return unsubscribe;
  }, [accept, api, phase]);

  useEffect(() => {
    if (phase === "closed") return;
    let live = true;
    const read = () => {
      api.getScreenSetup().then(
        (next) => {
          if (!live) return;
          if (next) setScreen(next);
          else setPhase("closed");
        },
        (error: unknown) => console.error("[setup] getScreenSetup failed", error),
      );
    };
    read();
    const timer = window.setInterval(read, SCREEN_REFRESH_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [api, phase]);

  useEffect(() => {
    if (phase !== "deciding" || !state || !screen) return;
    if (state.workspaces.length === 0) {
      setPhase("open");
      return;
    }
    const runtime = state.runtimeByWorkspace[state.selectedWorkspaceId || state.workspaces[0]!.id];
    if (!runtime) return;
    const models = deriveModelOnboardingState(runtime, { provider: undefined, modelId: undefined });
    setPhase(models.hasSelectableModels ? "closed" : "open");
  }, [phase, screen, state]);

  if (phase !== "open" || !state || !screen) return null;
  return (
    <SetupView
      api={api}
      state={state}
      screen={screen}
      onState={accept}
      onClose={(view) => {
        window.localStorage.setItem(DONE_KEY, "1");
        setPhase("closed");
        if (view) {
          api.setActiveView(view).catch((error: unknown) => {
            console.error("[setup] setActiveView failed", error);
          });
        }
      }}
    />
  );
}
