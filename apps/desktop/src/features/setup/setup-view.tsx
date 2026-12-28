import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from "react";
import { effectivePermissionLevel, type DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import type { ScreenPermission } from "../../../contracts/mahoraga";
import {
  SCREEN_PERMISSIONS,
  FREEFALL_VERSION,
  type ScreenSetup,
  type ScreenSetupMode,
} from "../../../contracts/setup";
import { useTranslation, type MessageKey } from "../../i18n";
import { trapDialogFocus } from "../../ui/dialog-focus";
import { deriveModelOnboardingState } from "../settings/model-onboarding";
import { getEffectiveModelRuntime } from "../settings/model-settings";
import { PermissionLevelPicker } from "../settings/permission-level-picker";
import { ScreenModelRow } from "../settings/screen-model-row";

/** The providers most people have a key for; every other one is in full settings. */
const PROVIDER_IDS = ["openai", "google", "openrouter", "anthropic"];

/** What a person reads for each mode in which Freefall does more than practise. */
const MODE_TEXT: Readonly<Record<string, MessageKey>> = {
  drive: "setup.screen.mode.drive",
  background: "setup.screen.mode.background",
  guide: "setup.screen.mode.guide",
};

interface SetupViewProps {
  readonly api: PiDesktopApi;
  readonly state: DesktopAppState;
  readonly screen: ScreenSetup;
  readonly onState: (state: DesktopAppState) => void;
  /** Leaves setup for a view of the app, or for the one underneath. */
  readonly onClose: (view?: "new-thread" | "settings") => void;
}

export function SetupView({ api, state, screen, onState, onClose }: SetupViewProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const workspace =
    state.workspaces.find((entry) => entry.id === state.selectedWorkspaceId) ?? state.workspaces[0];
  const runtime = getEffectiveModelRuntime(state, workspace);
  const { defaultProvider, defaultModelId } = runtime?.settings ?? {};
  const connected = !deriveModelOnboardingState(runtime, {
    provider: defaultProvider,
    modelId: defaultModelId,
  }).requiresModelSelection;
  const modelLabel =
    runtime?.models.find(
      (model) => model.providerId === defaultProvider && model.modelId === defaultModelId,
    )?.label ?? defaultModelId;

  useEffect(() => dialogRef.current?.focus(), []);

  const chooseFolder = () => {
    api
      .pickWorkspace()
      .then(async (picked) => {
        const chosenId = picked.selectedWorkspaceId;
        if (!workspace || !chosenId || chosenId === workspace.id) return picked;
        if (!isUnused(picked, workspace.id)) return picked;
        const removed = await api.removeWorkspace(workspace.id);
        return removed.selectedWorkspaceId === chosenId ? removed : api.selectWorkspace(chosenId);
      })
      .then(onState, (error: unknown) => {
        console.error("[setup] choosing a folder failed", error);
      });
  };

  return (
    <div
      aria-labelledby="setup-title"
      aria-modal="true"
      className="setup"
      data-testid="setup"
      ref={dialogRef}
      role="dialog"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Tab") trapDialogFocus(event, dialogRef.current);
      }}
    >
      <div className="setup__drag" />
      <div className="setup__content">
        <header>
          <h1 className="setup__title" id="setup-title">
            {t("setup.title")}
          </h1>
          <p className="setup__muted">{t("setup.intro")}</p>
        </header>

        <Step
          title={t("setup.folder.title")}
          body={t("setup.folder.body")}
          done={Boolean(workspace)}
        >
          {workspace ? <p className="setup__path">{workspace.path}</p> : null}
          <button
            className={`button ${workspace ? "button--ghost" : "button--primary"} setup__choose`}
            type="button"
            onClick={chooseFolder}
          >
            {workspace ? t("setup.folder.change") : t("setup.folder.choose")}
          </button>
        </Step>

        <Step title={t("setup.model.title")} body={t("setup.model.body")} done={connected}>
          {connected ? (
            <>
              <p role="status">{t("setup.model.connected", { name: modelLabel ?? "" })}</p>
              <ScreenModel
                api={api}
                models={runtime?.models}
                choice={state.screenModel}
                onState={onState}
              />
            </>
          ) : (
            <ConnectModel
              api={api}
              providers={runtime?.providers ?? []}
              workspaceId={workspace?.id}
              onState={onState}
            />
          )}
        </Step>

        <ScreenStep api={api} screen={screen} />

        <Step title={t("permissionLevel.title")} body={t("permissionLevel.body")}>
          {effectivePermissionLevel(state) === "drive" ? (
            <p data-testid="setup-level-note">{t("setup.level.drive")}</p>
          ) : null}
          <PermissionLevelPicker
            state={state}
            onChange={(level) => {
              api.setPermissionLevel(level).then(onState, (error: unknown) => {
                console.error("[setup] setPermissionLevel failed", error);
              });
            }}
          />
        </Step>

        <p className="setup__level" data-testid="setup-level-start">
          {t("setup.level.start", {
            level: t(`permissionLevel.${effectivePermissionLevel(state)}.short`),
          })}
        </p>
        <footer className="setup__footer">
          <button
            className="button button--ghost"
            type="button"
            onClick={() => onClose("settings")}
          >
            {t("setup.settings")}
          </button>
          {connected ? (
            <button
              className="button button--primary"
              type="button"
              onClick={() => onClose("new-thread")}
            >
              {t("setup.start")}
            </button>
          ) : (
            <button className="button button--ghost" type="button" onClick={() => onClose()}>
              {t("setup.skip")}
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

function isUnused(state: DesktopAppState, workspaceId: string): boolean {
  const folder = state.workspaces.find((entry) => entry.id === workspaceId);
  return (
    folder?.kind === "primary" &&
    folder.sessions.length === 0 &&
    !state.workspaces.some(
      (entry) => entry.id !== workspaceId && entry.rootWorkspaceId === workspaceId,
    )
  );
}

function Step(props: {
  readonly title: string;
  readonly body: string;
  readonly done?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section className="setup__step">
      <h2 className="setup__step-title">
        {props.title}
        {props.done ? <Tick /> : null}
      </h2>
      <p className="setup__muted">{props.body}</p>
      {props.children}
    </section>
  );
}

function Tick() {
  return (
    <span aria-hidden="true" className="setup__tick">
      ✓
    </span>
  );
}

function ConnectModel(props: {
  readonly api: PiDesktopApi;
  readonly providers: readonly {
    readonly id: string;
    readonly name: string;
    readonly oauthSupported: boolean;
  }[];
  readonly workspaceId: string | undefined;
  readonly onState: (state: DesktopAppState) => void;
}) {
  const { api, workspaceId, onState } = props;
  const { t } = useTranslation();
  const [providerId, setProviderId] = useState(PROVIDER_IDS[0]!);
  const [apiKey, setApiKey] = useState("");
  const [pending, setPending] = useState<"key" | "sign-in" | null>(null);
  const [error, setError] = useState<string>();
  const providers = PROVIDER_IDS.flatMap(
    (id) => props.providers.find((provider) => provider.id === id) ?? [],
  );
  const provider = providers.find((entry) => entry.id === providerId);
  const name = provider?.name ?? "";

  const run = (kind: "key" | "sign-in", action: () => Promise<DesktopAppState>) => {
    setPending(kind);
    setError(undefined);
    action()
      .then((next) => {
        setError(next.lastError);
        onState(next);
      })
      .catch((failure: unknown) => {
        setError(failure instanceof Error ? failure.message : String(failure));
      })
      .finally(() => setPending(null));
  };

  const connect = (event: FormEvent) => {
    event.preventDefault();
    if (!workspaceId || !apiKey.trim()) return;
    run("key", () => api.connectProvider(workspaceId, providerId, apiKey.trim()));
  };

  const signIn = () => {
    if (!workspaceId) return;
    run("sign-in", async () => {
      const next = await api.loginProvider(workspaceId, providerId);
      return next.lastError ? next : api.useRecommendedModel(workspaceId, providerId);
    });
  };

  const disabled = !workspaceId || pending !== null;
  return (
    <form className="setup__form" onSubmit={connect}>
      {workspaceId ? null : <p className="setup__note">{t("setup.model.needsFolder")}</p>}
      <select
        aria-label={t("setup.model.provider")}
        className="settings-search"
        disabled={disabled}
        value={providerId}
        onChange={(event) => {
          setProviderId(event.target.value);
          setError(undefined);
        }}
      >
        {providers.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}
          </option>
        ))}
      </select>
      <input
        aria-label={t("setup.model.key", { name })}
        autoComplete="off"
        className="settings-search"
        disabled={disabled}
        placeholder={t("setup.model.key", { name })}
        type="password"
        value={apiKey}
        onChange={(event) => setApiKey(event.target.value)}
      />
      <button
        className="button button--primary"
        disabled={disabled || !apiKey.trim()}
        type="submit"
      >
        {pending === "key" ? t("setup.model.connecting") : t("setup.model.connect")}
      </button>
      {provider?.oauthSupported ? (
        <button className="setup__link" disabled={disabled} type="button" onClick={signIn}>
          {pending === "sign-in" ? t("setup.model.signingIn") : t("setup.model.signIn", { name })}
        </button>
      ) : null}
      {providerId === "anthropic" ? (
        <p className="setup__note">{t("providers.anthropicKeyBilling")}</p>
      ) : null}
      {error ? (
        <p className="setup__error" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Folded away unless another model was chosen: one model is enough for most people. */
function ScreenModel(props: {
  readonly api: PiDesktopApi;
  readonly models: ComponentProps<typeof ScreenModelRow>["models"];
  readonly choice: DesktopAppState["screenModel"];
  readonly onState: (state: DesktopAppState) => void;
}) {
  const { api, models, choice, onState } = props;
  const { t } = useTranslation();
  const [open, setOpen] = useState(choice !== undefined);
  const [error, setError] = useState<string>();
  return (
    <details
      className="setup__screen-model"
      data-testid="setup-screen-model"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>{t("setup.screenModel.title")}</summary>
      <ScreenModelRow
        models={models}
        choice={choice}
        onChange={(next) => {
          setError(undefined);
          api.setScreenModel(next).then(onState, (cause: unknown) => setError(ipcErrorText(cause)));
        }}
      />
      <p className="setup__muted">{t("setup.screenModel.more")}</p>
      {error ? (
        <p className="setup__error" role="alert">
          {error}
        </p>
      ) : null}
    </details>
  );
}

function ScreenStep({ api, screen }: { readonly api: PiDesktopApi; readonly screen: ScreenSetup }) {
  const { t } = useTranslation();
  const openPermission = (permission: ScreenPermission) => {
    api.openScreenPermission(permission).catch((error: unknown) => {
      console.error("[setup] openScreenPermission failed", error);
    });
  };
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string>();
  // Closes it first when it is open but not connected.
  const openApp = () => {
    setOpening(true);
    setOpenError(undefined);
    api
      .openScreenApp()
      .catch((cause: unknown) => setOpenError(ipcErrorText(cause)))
      .finally(() => setOpening(false));
  };
  const { needsChoice, status } = screen;
  const practising = screen.mode === "dry-run";
  const usable = status === "ready" && !practising;
  const canOpen = status === "stopped" || status === "failed";
  const modes =
    needsChoice || status === "failed" || screen.mode !== undefined ? (
      <ScreenModes api={api} mode={screen.mode} first={needsChoice} />
    ) : null;
  if (status === "not-installed") {
    return (
      <Step title={t("setup.screen.title")} body={t("setup.screen.install.body")} done={false}>
        <InstallScreenApp api={api} percent={screen.installing} />
      </Step>
    );
  }
  const update = screen.outdated ? <UpdateScreenApp api={api} version={screen.outdated} /> : null;
  if (needsChoice) {
    return (
      <Step title={t("setup.screen.title")} body={t("setup.screen.choose")} done={false}>
        {update}
        {modes}
      </Step>
    );
  }
  return (
    <Step title={t("setup.screen.title")} body={t("setup.screen.body")} done={usable}>
      <ul className="setup__permissions">
        {SCREEN_PERMISSIONS.map((permission) => {
          const name = t(`setup.screen.${permission}`);
          const allowed = screen.allowed[permission];
          return (
            <li key={permission} data-allowed={allowed} data-testid={`setup-${permission}`}>
              <span className="setup__mark">{allowed ? <Tick /> : null}</span>
              <span>
                {name}
                <span className="setup__muted">{t(`setup.screen.${permission}.why`)}</span>
              </span>
              {allowed ? (
                <span className="setup__muted">{t("setup.screen.allowed")}</span>
              ) : (
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => openPermission(permission)}
                >
                  {t("setup.screen.allow", { name })}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      <div className="setup__status">
        <span role="status">
          {screen.status === "failed"
            ? screen.message
            : practising
              ? t("setup.screen.practising")
              : t(`setup.screen.status.${screen.status}`)}
        </span>
        {canOpen ? (
          <button
            className="button button--ghost"
            type="button"
            disabled={opening}
            onClick={openApp}
          >
            {t(status === "stopped" ? "setup.screen.open" : "setup.screen.restart")}
          </button>
        ) : null}
      </div>
      {openError ? (
        <p className="setup__error" role="alert">
          {openError}
        </p>
      ) : null}
      {update}
      {modes}
    </Step>
  );
}

/** What the main process said, without the words Electron puts before it. */
function ipcErrorText(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, "");
}

function openDownload(api: PiDesktopApi) {
  api.openScreenDownload().catch((error: unknown) => {
    console.error("[setup] openScreenDownload failed", error);
  });
}

function InstallScreenApp(props: {
  readonly api: PiDesktopApi;
  /** How much is downloaded, while an install runs. */
  readonly percent: number | undefined;
}) {
  const { api, percent } = props;
  const { t } = useTranslation();
  const [asked, setAsked] = useState(false);
  const [error, setError] = useState<string>();
  const busy = asked || percent !== undefined;
  const install = () => {
    setAsked(true);
    setError(undefined);
    api
      .installScreenApp()
      .catch((cause: unknown) => setError(ipcErrorText(cause)))
      .finally(() => setAsked(false));
  };
  return (
    <div className="setup__install" data-testid="setup-install">
      <p>{t("setup.screen.install.what", { version: FREEFALL_VERSION })}</p>
      <p className="setup__muted">{t("setup.screen.install.unsigned")}</p>
      <p className="setup__muted">{t("setup.screen.shares")}</p>
      <p role="status">
        {!busy
          ? t("setup.screen.status.not-installed")
          : percent === 100
            ? t("setup.screen.install.checking")
            : t("setup.screen.install.downloading", { percent: percent ?? 0 })}
      </p>
      {error ? (
        <p className="setup__error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="setup__modes">
        <button className="button button--primary" type="button" disabled={busy} onClick={install}>
          {t("setup.screen.install")}
        </button>
        <button className="setup__link" type="button" onClick={() => openDownload(api)}>
          {t("setup.screen.install.yourself")}
        </button>
      </div>
    </div>
  );
}

function UpdateScreenApp(props: { readonly api: PiDesktopApi; readonly version: string }) {
  const { t } = useTranslation();
  const wanted = FREEFALL_VERSION;
  return (
    <div className="setup__status" data-testid="setup-outdated">
      <span>{t("setup.screen.outdated", { version: props.version, wanted })}</span>
      <button
        className="button button--ghost"
        type="button"
        onClick={() => openDownload(props.api)}
      >
        {t("setup.screen.update", { wanted })}
      </button>
    </div>
  );
}

function ScreenModes(props: {
  readonly api: PiDesktopApi;
  readonly mode: string | undefined;
  /** Freefall was never set up: say where the pictures go instead of that it restarts. */
  readonly first: boolean;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const driving = props.mode === "drive";
  const modeText = MODE_TEXT[props.mode ?? ""];
  const use = (mode: ScreenSetupMode) => {
    setBusy(true);
    setError(undefined);
    props.api
      .useScreenMode(mode)
      .catch((cause: unknown) => setError(ipcErrorText(cause)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="setup__drive" data-allowed={driving} data-testid="setup-drive">
      <span className="setup__mark">{driving ? <Tick /> : null}</span>
      <div>
        {t("setup.screen.drive")}
        <p className="setup__muted">{t("setup.screen.drive.why")}</p>
        <p className="setup__muted">{t("setup.screen.background.why")}</p>
        <p role="status">{modeText ? t(modeText) : null}</p>
        <p className="setup__muted">
          {props.first ? t("setup.screen.shares") : t("setup.screen.restarts")}
        </p>
        <div className="setup__modes">
          {driving ? null : (
            <button
              className="button button--primary"
              type="button"
              disabled={busy}
              onClick={() => use("drive")}
            >
              {t("setup.screen.useDrive")}
            </button>
          )}
          {props.mode === "background" ? null : (
            <button
              className="button button--ghost"
              type="button"
              disabled={busy}
              onClick={() => use("background")}
            >
              {t("setup.screen.useBackground")}
            </button>
          )}
        </div>
        {error ? (
          <p className="setup__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </div>
  );
}
