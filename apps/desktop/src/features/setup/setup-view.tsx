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
const KEY_PAGES: Readonly<Record<string, string>> = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  anthropic: "https://platform.claude.com/keys/api-keys",
};
const PROVIDER_IDS = Object.keys(KEY_PAGES);

/** What a person reads for each mode in which Freefall does more than practise. */
const MODES: Readonly<Record<string, { readonly name: MessageKey; readonly why: MessageKey }>> = {
  drive: { name: "setup.screen.mode.drive", why: "setup.screen.drive.why" },
  background: { name: "setup.screen.mode.background", why: "setup.screen.background.why" },
  guide: { name: "setup.screen.mode.guide", why: "setup.screen.guide.why" },
};

/** Why Freefall did not restart or change mode, and which of the two was asked for. */
interface ScreenError {
  readonly from: "open" | "mode";
  readonly text: string;
}

interface SetupViewProps {
  readonly api: PiDesktopApi;
  readonly state: DesktopAppState;
  readonly screen: ScreenSetup | null;
  /** In place of Freefall's step, when the driver inside Mahoraga uses the screen. */
  readonly builtInStep: ReactNode;
  readonly onState: (state: DesktopAppState) => void;
  /** Leaves setup for a view of the app, or for the one underneath. */
  readonly onClose: (view?: "new-thread" | "settings") => void;
}

export function SetupView({ api, state, screen, builtInStep, onState, onClose }: SetupViewProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  // Kept here because the screen step goes away when a restart outlasts its deadline.
  const [screenError, setScreenError] = useState<ScreenError>();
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

  const level = effectivePermissionLevel(state);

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
    <div className="setup">
      <div className="setup__titlebar" />
      <div
        aria-labelledby="setup-title"
        aria-modal="true"
        className="setup__scroll"
        data-testid="setup"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Tab") trapDialogFocus(event, dialogRef.current);
        }}
      >
        <div className="setup__content">
          <header>
            <h1 className="setup__title" id="setup-title">
              {t("setup.title")}
            </h1>
            <p className="setup__muted">{t("setup.intro")}</p>
          </header>

          <Step
            number={1}
            required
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

          <Step
            number={2}
            required
            title={t("setup.model.title")}
            body={connected ? undefined : t("setup.model.body")}
            done={connected}
          >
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

          {builtInStep ? (
            builtInStep
          ) : screen ? (
            <ScreenStep api={api} screen={screen} error={screenError} onError={setScreenError} />
          ) : (
            <Step number={3} title={t("setup.screen.title")}>
              <p className="setup__error" role="alert">
                {t("setup.screen.unavailable")}
              </p>
              {screenError ? (
                <p className="setup__error" role="alert">
                  {screenError.text}
                </p>
              ) : null}
            </Step>
          )}

          <Step number={4} title={t("permissionLevel.title")} body={t("permissionLevel.body")}>
            {screen?.mode && (screen.mode === "drive") !== (level === "drive") ? (
              <p className="setup__muted">{t("setup.level.apart")}</p>
            ) : null}
            {level === "drive" ? (
              <p data-testid="setup-level-note">{t("setup.level.drive")}</p>
            ) : null}
            <PermissionLevelPicker
              state={state}
              onChange={(next) => {
                api.setPermissionLevel(next).then(onState, (error: unknown) => {
                  console.error("[setup] setPermissionLevel failed", error);
                });
              }}
            />
          </Step>

          <p className="setup__level" data-testid="setup-level-start">
            {t("setup.level.start", {
              level: t(`permissionLevel.${level}.short`),
            })}
          </p>
          <footer className="setup__footer">
            <button className="setup__link" type="button" onClick={() => onClose("settings")}>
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

export function Step(props: {
  readonly number: number;
  /** Someone who only wants to chat needs this one, so it stands out until it is done. */
  readonly required?: boolean;
  readonly title: string;
  readonly body?: string;
  readonly done?: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation();
  const { number, required = false, done = false } = props;
  return (
    <section className="setup__step" data-done={done} data-required={required}>
      <h2 className="setup__step-title">
        <span
          aria-label={t(done ? "setup.step.done" : "setup.step", { number })}
          className="setup__number"
          role="img"
        >
          {done ? <Tick /> : number}
        </span>
        {props.title}
      </h2>
      {props.body ? <p className="setup__muted">{props.body}</p> : null}
      {props.children}
    </section>
  );
}

export function Tick() {
  return (
    <span aria-hidden="true" className="setup__tick">
      ✓
    </span>
  );
}

function KeyLink({ api, name, url }: { api: PiDesktopApi; name: string; url: string }) {
  const { t } = useTranslation();
  const [failed, setFailed] = useState(false);
  return (
    <>
      <a
        className="setup__link"
        href={url}
        onClick={(event) => {
          event.preventDefault();
          setFailed(false);
          api.openExternal(url).catch(() => setFailed(true));
        }}
      >
        {t("setup.model.getKey", { name })}
      </a>
      {failed ? (
        <p className="setup__error" role="alert">
          {t("setup.model.openKeyPageFailed", { url })}
        </p>
      ) : null}
    </>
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
  const keyPage = provider && KEY_PAGES[provider.id];
  const keyLabel = provider ? t("setup.model.key", { name }) : t("setup.model.anyKey");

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
        {provider ? null : <option value={providerId}>{t("setup.model.provider")}</option>}
        {providers.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}
          </option>
        ))}
      </select>
      <input
        aria-label={keyLabel}
        autoComplete="off"
        className="settings-search"
        disabled={disabled}
        placeholder={keyLabel}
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
      {keyPage ? <KeyLink key={keyPage} api={api} name={name} url={keyPage} /> : null}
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

function ScreenStep(props: {
  readonly api: PiDesktopApi;
  readonly screen: ScreenSetup;
  readonly error: ScreenError | undefined;
  /** Without an error, a new attempt has begun. */
  readonly onError: (error?: ScreenError) => void;
}) {
  const { api, screen, error, onError } = props;
  const { t } = useTranslation();
  const openPermission = (permission: ScreenPermission) => {
    api.openScreenPermission(permission).catch((error: unknown) => {
      console.error("[setup] openScreenPermission failed", error);
    });
  };
  const [opening, setOpening] = useState(false);
  // Closes it first when it is open but not connected.
  const openApp = () => {
    setOpening(true);
    onError(undefined);
    api
      .openScreenApp()
      .catch((cause: unknown) => onError({ from: "open", text: ipcErrorText(cause) }))
      .finally(() => setOpening(false));
  };
  const { needsChoice, status } = screen;
  const practising = screen.mode === "dry-run";
  // Connected, but the setup gate's early looks brought no mode: it may refuse every step.
  const unconfirmed = status === "ready" && screen.mode === undefined;
  // Connected, but neither its own word nor a picture says whether it has its permissions.
  const unproven = status === "needs-permission" && screen.message !== undefined;
  const usable = status === "ready" && !practising && !unconfirmed;
  const canOpen = status === "stopped" || status === "failed";
  const modes = (
    <>
      {needsChoice || status === "failed" || status === "ready" ? (
        <ScreenModes
          api={api}
          mode={screen.mode}
          first={needsChoice}
          onError={(text) => onError(text === undefined ? undefined : { from: "mode", text })}
        />
      ) : null}
      {error?.from === "mode" ? (
        <p className="setup__error" role="alert">
          {error.text}
        </p>
      ) : null}
    </>
  );
  if (status === "not-installed") {
    return (
      <Step number={3} title={t("setup.screen.title")} body={t("setup.screen.install.body")}>
        <InstallScreenApp api={api} percent={screen.installing} />
      </Step>
    );
  }
  const update = screen.outdated ? <UpdateScreenApp api={api} version={screen.outdated} /> : null;
  if (needsChoice) {
    return (
      <Step number={3} title={t("setup.screen.title")} body={t("setup.screen.choose")}>
        {update}
        {modes}
      </Step>
    );
  }
  return (
    <Step
      number={3}
      title={t("setup.screen.title")}
      body={usable ? undefined : t("setup.screen.body")}
      done={usable}
    >
      <div className="setup__status">
        <span role="status">
          {screen.status === "failed"
            ? screen.message
            : practising
              ? t("setup.screen.practising")
              : unconfirmed
                ? t("setup.screen.unconfirmed")
                : unproven
                  ? t("setup.screen.unproven")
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
      {error?.from === "open" ? (
        <p className="setup__error" role="alert">
          {error.text}
        </p>
      ) : null}
      <ul className="setup__permissions" data-compact={usable}>
        {SCREEN_PERMISSIONS.map((permission) => {
          const name = t(`setup.screen.${permission}`);
          const allowed = screen.allowed[permission];
          return (
            <li key={permission} data-allowed={allowed} data-testid={`setup-${permission}`}>
              <span className="setup__mark">{allowed ? <Tick /> : null}</span>
              <span>
                {name}
                {usable && allowed ? null : (
                  <span className="setup__muted">{t(`setup.screen.${permission}.why`)}</span>
                )}
              </span>
              {allowed ? (
                // The compact row shows only the tick, which a screen reader skips.
                <span className={usable ? "sr-only" : "setup__muted"}>
                  {t("setup.screen.allowed")}
                </span>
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
      {status === "needs-permission" ? <RecoverPermissions allowed={screen.allowed} /> : null}
      {update}
      {modes}
    </Step>
  );
}

/** For someone whose switch is already on: macOS can keep it for a copy that an update replaced. */
function RecoverPermissions({ allowed }: Pick<ScreenSetup, "allowed">) {
  const { t, locale } = useTranslation();
  // Freefall works without the microphone.
  const missing = SCREEN_PERMISSIONS.filter((name) => name !== "microphone" && !allowed[name]);
  if (missing.length === 0) return null;
  const names = new Intl.ListFormat(locale).format(
    missing.map((name) => t(`setup.screen.${name}`)),
  );
  return (
    <div className="setup__callout" data-testid="setup-recover">
      {allowed.accessibility === false ? <p>{t("setup.screen.recover.chooseApps")}</p> : null}
      <p>{t("setup.screen.recover", { names })}</p>
      <p>{t("setup.screen.recover.reopen", { open: t("setup.screen.open") })}</p>
    </div>
  );
}

/** What the main process said, without the words Electron puts before it. */
export function ipcErrorText(cause: unknown): string {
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
    <div className="setup__callout" data-testid="setup-outdated">
      <p>{t("setup.screen.outdated", { version: props.version, wanted })}</p>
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
  readonly onError: (message?: string) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const mode = MODES[props.mode ?? ""];
  const picked = props.mode === "drive" || props.mode === "background";
  const use = (next: ScreenSetupMode) => {
    setBusy(true);
    props.onError(undefined);
    props.api
      .useScreenMode(next)
      .catch((cause: unknown) => props.onError(ipcErrorText(cause)))
      .finally(() => setBusy(false));
  };
  // One button fits beside the words; two go under them.
  const buttons = (
    <div className="setup__modes">
      {props.mode === "drive" ? null : (
        <button
          className={`button ${picked ? "button--ghost" : "button--primary"}`}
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
          title={t("setup.screen.background.why")}
          type="button"
          disabled={busy}
          onClick={() => use("background")}
        >
          {t("setup.screen.useBackground")}
        </button>
      )}
    </div>
  );
  return (
    <div
      className="setup__drive"
      data-allowed={picked}
      data-first={props.first}
      data-testid="setup-drive"
    >
      {props.first ? null : <span className="setup__mark">{picked ? <Tick /> : null}</span>}
      <div>
        <span className="setup__mode">
          {t("setup.screen.mode")}
          <span className="setup__badge" role="status">
            {mode ? t(mode.name) : null}
          </span>
        </span>
        <p className="setup__muted">
          {t(mode?.why ?? "setup.screen.mode.why")}{" "}
          {props.first ? null : t("setup.screen.restarts")}
        </p>
        {/* Without a named mode, the line above already says what Drive does. */}
        {mode && props.mode !== "drive" ? (
          <p className="setup__muted">{t("setup.screen.drive.switch")}</p>
        ) : null}
        {props.first ? <p className="setup__muted">{t("setup.screen.shares")}</p> : null}
        {picked ? null : buttons}
      </div>
      {picked ? buttons : null}
    </div>
  );
}
