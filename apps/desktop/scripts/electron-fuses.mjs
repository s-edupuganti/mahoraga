import { FuseV1Options, getCurrentFuseWire } from "@electron/fuses";

/**
 * The switches inside Electron ("fuses") as a finished package must have them. They are set by
 * `electronFuses` in electron-builder.yml. Without them any script can run as Mahoraga.
 */
export function wantedFuses(platform) {
  return {
    // Windows only: node-pty ends a terminal with child_process.fork, which needs this.
    RunAsNode: platform === "win32",
    EnableNodeOptionsEnvironmentVariable: false,
    EnableNodeCliInspectArguments: false,
    // Electron checks the archive on macOS and Windows. On Linux this has no effect.
    EnableEmbeddedAsarIntegrityValidation: true,
    OnlyLoadAppFromAsar: true,
  };
}

/** Reads the switches of a packaged app (an `.app`, or the executable elsewhere). */
export async function assertFuses(app, platform) {
  const wire = await getCurrentFuseWire(app);
  // The binary holds the characters "0" and "1"; anything else is a switch it does not have.
  const states = { 48: "off", 49: "on" };
  const wrong = Object.entries(wantedFuses(platform)).flatMap(([name, wanted]) => {
    const found = states[wire[FuseV1Options[name]]] ?? "missing";
    const expected = wanted ? "on" : "off";
    return found === expected ? [] : [`${name} is ${found} and must be ${expected}`];
  });
  if (wrong.length > 0) {
    throw new Error(`Electron's switches in ${app} are wrong:\n${wrong.join("\n")}`);
  }
}
