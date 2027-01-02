import { SettingsManager } from "@earendil-works/pi-coding-agent";

/**
 * Between two runs, Pi 1.12 keeps a long conversation ready at the provider with small paid requests of
 * its own. Here it does so only while a run goes on, unless the person's own settings say otherwise.
 */
export function onlyPayDuringRuns(settings: SettingsManager): SettingsManager {
  settings.getCacheWarmingMode = () => {
    const chosen = settings.getGlobalSettings().cacheWarming;
    return chosen === "off" || chosen === "idle" ? chosen : "streaming";
  };
  return settings;
}

export const openPiSettings = (cwd: string, agentDir: string): SettingsManager =>
  onlyPayDuringRuns(SettingsManager.create(cwd, agentDir));
