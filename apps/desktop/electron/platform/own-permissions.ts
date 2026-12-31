/** Mahoraga's own two macOS permissions, which the screen driver inside Mahoraga needs. */
import type { desktopCapturer, shell, systemPreferences } from "electron";
import { readFileSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  OWN_PERMISSIONS,
  type OwnPermission,
  type OwnPermissions,
  type OwnPermissionStatus,
} from "../../contracts/ipc";
import { permissionPage } from "../freefall/setup";

export interface MacOs {
  /** Whether macOS allows it. Undefined when it does not say. */
  read(permission: OwnPermission): boolean | undefined;
  /** Makes macOS ask the person. Only for their own press. */
  ask(permission: OwnPermission): Promise<void>;
  openSettings(permission: OwnPermission): Promise<void>;
}

/** Knows only what a test tells it, and notes what it would have done. */
export interface StandInMacOs extends MacOs {
  answers: Partial<Record<OwnPermission, boolean>>;
  readonly did: string[];
}

interface ElectronParts {
  readonly systemPreferences: Pick<
    typeof systemPreferences,
    "isTrustedAccessibilityClient" | "getMediaAccessStatus"
  >;
  readonly desktopCapturer: Pick<typeof desktopCapturer, "getSources">;
  readonly shell: Pick<typeof shell, "openExternal">;
}

/**
 * The only way from here to macOS. A run that a test started or drives gets the stand-in, so it
 * cannot read this Mac's permissions, make macOS ask, or open System Settings.
 */
export function macOsFor(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Playwright starts every app this way, also where a test leaves the test mode out. */
  readonly debugged: boolean;
  readonly electron: ElectronParts;
}): MacOs {
  const { env, debugged, electron } = options;
  const automated =
    env.PI_APP_TEST_MODE !== undefined || env.PI_APP_TEST_LANE !== undefined || debugged;
  return automated ? standInMacOs(env.PI_APP_TEST_OWN_PERMISSIONS) : realMacOs(electron);
}

function standInMacOs(answers = "{}"): StandInMacOs {
  const macOs: StandInMacOs = {
    answers: JSON.parse(answers) as StandInMacOs["answers"],
    did: [],
    read: (permission) => macOs.answers[permission],
    ask: async (permission) => void macOs.did.push(`ask ${permission}`),
    openSettings: async (permission) => void macOs.did.push(`open ${permission}`),
  };
  return macOs;
}

function realMacOs({ systemPreferences, desktopCapturer, shell }: ElectronParts): MacOs {
  return {
    read: (permission) => {
      if (permission === "accessibility") {
        return systemPreferences.isTrustedAccessibilityClient(false);
      }
      const status = systemPreferences.getMediaAccessStatus("screen");
      return status === "unknown" ? undefined : status === "granted";
    },
    ask: async (permission) => {
      if (permission === "accessibility") {
        systemPreferences.isTrustedAccessibilityClient(true);
        return;
      }
      // Electron has no call of its own for this question. On a Mac, asking for the list of screens
      // starts with it, and fails as long as the person has not allowed it.
      await desktopCapturer
        .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
        .catch(() => undefined);
    },
    openSettings: (permission) => shell.openExternal(permissionPage(permission)),
  };
}

export interface OwnPermissionsOwner {
  read(): OwnPermissions;
  /** The person's press: macOS asks the first time, and afterwards System Settings opens. */
  allow(permission: OwnPermission): Promise<void>;
  /** The person came back to the app, perhaps from System Settings. */
  becameActive(): void;
}

export function createOwnPermissions(options: {
  readonly macOs: MacOs;
  /** Where it is kept which ones macOS was asked for. macOS does not tell, and may ask only once. */
  readonly askedFile: string;
  readonly onChange: (next: OwnPermissions) => void;
}): OwnPermissionsOwner {
  const { macOs, askedFile, onChange } = options;
  const asked = new Set(readAsked(askedFile));
  // About Screen Recording since Mahoraga was opened: macOS said no, the person was sent to turn it
  // on, and they came back.
  let refused = false;
  let sent = false;
  let returned = false;

  const says = (permission: OwnPermission): OwnPermissionStatus => {
    try {
      const allowed = macOs.read(permission);
      return allowed === undefined ? "unknown" : allowed ? "on" : "off";
    } catch (error) {
      console.error(`[own-permissions] reading ${permission} failed`, error);
      return "unknown";
    }
  };
  const look = (): OwnPermissions => {
    const screen = says("screen-recording");
    refused ||= screen === "off";
    return {
      status: {
        // A running app may not hear that it was turned on, so a no is not known to be true then.
        "screen-recording": screen === "off" && returned ? "unknown" : screen,
        accessibility: says("accessibility"),
      },
      asked: OWN_PERMISSIONS.filter((permission) => asked.has(permission)),
      reopen: returned || (refused && screen === "on"),
    };
  };

  let current = look();
  const refresh = (): OwnPermissions => {
    const next = look();
    if (!isDeepStrictEqual(next, current)) {
      current = next;
      onChange(next);
    }
    return current;
  };

  return {
    read: refresh,
    allow: async (permission) => {
      if (refresh().status[permission] === "on") return;
      const again = asked.has(permission);
      if (!again) {
        asked.add(permission);
        saveAsked(askedFile, [...asked]);
      }
      sent ||= permission === "screen-recording";
      try {
        await (again ? macOs.openSettings(permission) : macOs.ask(permission));
      } finally {
        refresh();
      }
    },
    becameActive: () => {
      returned ||= sent;
      refresh();
    },
  };
}

function readAsked(file: string): readonly OwnPermission[] {
  try {
    const saved: unknown = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(saved) ? OWN_PERMISSIONS.filter((name) => saved.includes(name)) : [];
  } catch {
    // Not asked yet, or not readable: then the first press may show nothing, and the next one opens
    // System Settings.
    return [];
  }
}

function saveAsked(file: string, asked: readonly OwnPermission[]): void {
  try {
    writeFileSync(file, JSON.stringify(asked));
  } catch (error) {
    console.error("[own-permissions] saving what macOS was asked for failed", error);
  }
}
