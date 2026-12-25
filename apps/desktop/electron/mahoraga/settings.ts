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
