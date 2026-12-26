import type { ScreenPermission } from "../../contracts/mahoraga";
import type { ScreenSetup } from "../../contracts/setup";
import type { FreefallCompanion } from "./companion";

export interface ScreenSetupCapability {
  /** Null when this launch does not offer first-launch setup. */
  read(): ScreenSetup | null;
  openApp(): Promise<void>;
  openPermission(permission: ScreenPermission): Promise<void>;
}

const DOWNLOAD_URL = "https://github.com/walidboulanouar/freefall/releases";
const SETTINGS_PANES: Readonly<Record<ScreenPermission, string>> = {
  "screen-recording": "Privacy_ScreenCapture",
  accessibility: "Privacy_Accessibility",
  microphone: "Privacy_Microphone",
};

export function createScreenSetup(options: {
  readonly companion: Pick<FreefallCompanion, "state" | "allowed" | "open">;
  readonly offered: boolean;
  readonly openUrl: (url: string) => Promise<void>;
}): ScreenSetupCapability {
  const { companion, openUrl } = options;
  return {
    read: () => {
      if (!options.offered) return null;
      const state = companion.state();
      return {
        status: state.status,
        ...(state.status === "failed" ? { message: state.message } : {}),
        allowed: companion.allowed(),
      };
    },
    openApp: () =>
      companion.state().status === "not-installed" ? openUrl(DOWNLOAD_URL) : companion.open(),
    openPermission: (permission) =>
      openUrl(
        `x-apple.systempreferences:com.apple.preference.security?${SETTINGS_PANES[permission]}`,
      ),
  };
}
