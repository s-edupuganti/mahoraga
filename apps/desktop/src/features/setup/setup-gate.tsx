import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { asScreenMode } from "../../../contracts/screen-tools";
import type { ScreenSetup } from "../../../contracts/setup";
import { usePushed } from "../../lib/use-pushed";
import { deriveModelOnboardingState } from "../settings/model-onboarding";
import { onOpenSetup } from "./open-setup";
import { OwnPermissionsStep, ownPermissions, setupReturn } from "./own-permissions-step";
import { SetupView } from "./setup-view";

const DONE_KEY = "mahoraga.setup.done";
const SCREEN_REFRESH_MS = 1_000;
const REQUEST_TIMEOUT_MS = 5_000;
// A restart can spend ten seconds just waiting for Freefall to quit.
const RESTART_TIMEOUT_MS = 20_000;
// Four early reads around launch, then back to idle even if Freefall never connects.
const START_DELAYS = [125, 150, 250, 500];
const MODE_DELAYS = [75, 150, 250];

/** Shows setup over the app on a first launch with no usable model, or when it is asked for. */
export function SetupGate({ api }: { readonly api: PiDesktopApi | undefined }) {
  const [timesAskedFor, setTimesAskedFor] = useState(() => (setupReturn.waiting() ? 1 : 0));
  useEffect(() => onOpenSetup(() => setTimesAskedFor((times) => times + 1)), []);
  if (!api || (timesAskedFor === 0 && window.localStorage.getItem(DONE_KEY))) return null;
  return <Setup key={timesAskedFor} api={api} askedFor={timesAskedFor > 0} />;
}

function Setup({ api, askedFor }: { readonly api: PiDesktopApi; readonly askedFor: boolean }) {
  const [phase, setPhase] = useState<"deciding" | "open" | "closed">(
    askedFor ? "open" : "deciding",
  );
  const [state, setState] = useState<DesktopAppState | null>(null);
  // Undefined while deciding, null if the desktop could not report screen access.
  const [screen, setScreen] = useState<ScreenSetup | null>();
  const own = usePushed(ownPermissions);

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

  const closed = phase === "closed";
  const restart = useRef((action: Promise<void>) => action);
  useEffect(() => {
    if (closed) return;
    let timer: number | undefined;
    let live = true;
    let reading = false;
    let changing = 0;
    let revision = 0;
    let starts = 0;
    let modeReads = 0;

    // IPC cannot be cancelled. Retire a late answer and hide stale controls without
    // stacking requests. The next read still waits for the outstanding one to settle.
    const armDeadline = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(
        () => {
          revision++;
          setScreen(null);
        },
        changing ? RESTART_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      );
    };

    const read = () => {
      if (!live || reading || changing) return;
      reading = true;
      armDeadline();
      const request = revision;
      const finish = (reply?: ScreenSetup | null) => {
        // The mode is Freefall's own word. One Mahoraga does not know counts as none.
        const next = reply && { ...reply, mode: asScreenMode(reply.mode) };
        reading = false;
        if (!live || changing) return;
        window.clearTimeout(timer);
        if (request !== revision) return read();
        if (next === null) return setPhase("closed");
        // The first ready read asks for the mode but returns the previous cache. Check it
        // again soon without guessing Drive or stranding older controllers with no mode.
        const waiting = next?.status === "ready" && next.mode === undefined;
        if (next?.status !== "starting") starts = 0;
        if (!waiting) modeReads = 0;
        const early = waiting
          ? MODE_DELAYS[modeReads++]
          : next?.status === "starting"
            ? START_DELAYS[starts++]
            : undefined;
        // A Freefall that setup already showed as connected did not start again: it lost its mode.
        setScreen((shown) =>
          waiting && early && shown?.status !== "ready"
            ? { ...next, status: "starting" }
            : (next ?? null),
        );
        timer = window.setTimeout(read, early ?? SCREEN_REFRESH_MS);
      };
      api.getScreenSetup().then(finish, (error: unknown) => {
        console.error("[setup] getScreenSetup failed", error);
        finish();
      });
    };

    // Retire both the previous mode and any reply sent before the person's choice.
    restart.current = (action) => {
      revision++;
      changing++;
      armDeadline();
      starts = modeReads = 0;
      // Reads wait for the restart, so show it here. A failed or stopped one has no mode.
      setScreen((current) => current && { ...current, status: "starting", mode: undefined });
      return action.finally(() => {
        changing--;
        if (!live || changing) return;
        if (reading) armDeadline();
        else read();
      });
    };
    // Let Strict Mode retire its temporary mount before issuing the first request.
    queueMicrotask(read);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [api, closed]);

  const setupApi = useMemo<PiDesktopApi>(
    () => ({
      ...api,
      openScreenApp: () => restart.current(api.openScreenApp()),
      useScreenMode: (mode) => restart.current(api.useScreenMode(mode)),
    }),
    [api],
  );

  useEffect(() => {
    if (phase !== "deciding" || !state || screen === undefined) return;
    if (state.workspaces.length === 0) {
      setPhase("open");
      return;
    }
    const runtime = state.runtimeByWorkspace[state.selectedWorkspaceId || state.workspaces[0]!.id];
    if (!runtime) return;
    const models = deriveModelOnboardingState(runtime, { provider: undefined, modelId: undefined });
    setPhase(models.hasSelectableModels ? "closed" : "open");
  }, [phase, screen, state]);

  if (phase !== "open" || !state || screen === undefined || !own) return null;
  return (
    <SetupView
      api={setupApi}
      state={state}
      screen={own === "freefall" ? screen : null}
      ownStep={own === "freefall" ? null : <OwnPermissionsStep api={api} state={state} own={own} />}
      onState={accept}
      onClose={(view) => {
        window.localStorage.setItem(DONE_KEY, "1");
        setupReturn.clear();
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
