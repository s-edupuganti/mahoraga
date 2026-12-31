import type { ScreenPermission } from "../../contracts/mahoraga";
import { FREEFALL_VERSION, type ScreenSetup, type ScreenSetupMode } from "../../contracts/setup";
import { compareSemver } from "../platform/update-checker";
import type { FreefallCompanion } from "./companion";
import type { FreefallInstaller } from "./install";

export interface ScreenSetupCapability {
  /** Null when this launch does not offer first-launch setup. */
  read(): ScreenSetup | null;
  openApp(): Promise<void>;
  install(): Promise<void>;
  openDownload(): Promise<void>;
  useMode(mode: ScreenSetupMode): Promise<void>;
  openPermission(permission: ScreenPermission): Promise<void>;
}

const DOWNLOAD_URL = `https://github.com/walidboulanouar/freefall/releases/tag/v${FREEFALL_VERSION}`;
const SETTINGS_PANES: Readonly<Record<ScreenPermission, string>> = {
  "screen-recording": "Privacy_ScreenCapture",
  accessibility: "Privacy_Accessibility",
  microphone: "Privacy_Microphone",
};

export function createScreenSetup(options: {
  readonly companion: Pick<
    FreefallCompanion,
    | "state"
    | "allowed"
    | "open"
    | "mode"
    | "refreshMode"
    | "needsChoice"
    | "use"
    | "version"
    | "check"
  >;
  readonly installer: FreefallInstaller;
  readonly offered: boolean;
  readonly openUrl: (url: string) => Promise<void>;
}): ScreenSetupCapability {
  const { companion, installer, openUrl } = options;
  return {
    read: () => {
      if (!options.offered) return null;
      companion.refreshMode().catch((error: unknown) => {
        console.error("[freefall] asking for the mode failed", error);
      });
      // Starting a refresh can immediately retire a replaced listener.
      const state = companion.state();
      const mode = companion.mode();
      const installing = installer.percent();
      const version = companion.version();
      const outdated = version !== undefined && compareSemver(version, FREEFALL_VERSION) < 0;
      return {
        status: state.status,
        ...(state.status === "failed" ? { message: state.message } : {}),
        // Without it, Freefall itself said which one is missing.
        ...(state.status === "needs-permission" && state.missing.length === 0
          ? { message: "Freefall has not shown which permissions it has." }
          : {}),
        allowed: companion.allowed(),
        ...(mode === undefined ? {} : { mode }),
        needsChoice: companion.needsChoice(),
        ...(installing === undefined ? {} : { installing }),
        ...(outdated ? { outdated: version } : {}),
      };
    },
    openApp: () => companion.open(),
    install: async () => {
      await installer.install();
      await companion.check();
    },
    openDownload: () => openUrl(DOWNLOAD_URL),
    useMode: (mode) => companion.use(mode),
    openPermission: (permission) =>
      openUrl(
        `x-apple.systempreferences:com.apple.preference.security?${SETTINGS_PANES[permission]}`,
      ),
  };
}
