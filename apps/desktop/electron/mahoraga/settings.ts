import { SCHEDULED_ANSWER_MINUTES } from "../../contracts/held-step";
import {
  DEFAULT_MAHORAGA_SETTINGS,
  PERMISSION_LEVELS,
  type MahoragaSettings,
  type PermissionLevel,
} from "../../contracts/mahoraga";

function isPermissionLevel(value: string | undefined): value is PermissionLevel {
  return PERMISSION_LEVELS.some((level) => level === value);
}

export function settingsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): MahoragaSettings {
  const level = env.MAHORAGA_LEVEL;
  return isPermissionLevel(level)
    ? { ...DEFAULT_MAHORAGA_SETTINGS, defaultLevel: level }
    : DEFAULT_MAHORAGA_SETTINGS;
}

/** Only an automated run can shorten the wait, with `PI_APP_TEST_SCHEDULED_ANSWER_MS`. */
export function scheduledAnswerLimitMs(
  env: Readonly<Record<string, string | undefined>>,
  automated: boolean,
): number {
  const shorter = automated ? Number(env.PI_APP_TEST_SCHEDULED_ANSWER_MS) : 0;
  return shorter > 0 ? shorter : SCHEDULED_ANSWER_MINUTES * 60_000;
}
