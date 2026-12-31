import path from "node:path";
import { fileURLToPath } from "node:url";
import { sign as signApp } from "app-builder-lib/out/codeSign/macCodeSign.js";

// An empty list. Without a file the packager would give the helper its own defaults.
const noEntitlements = fileURLToPath(
  new URL("../resources/entitlements.screen-helper.plist", import.meta.url),
);

/** electron-builder's own signing options, with Electron's entitlements kept from the screen helper. */
export function signingOptions(options, { forceCodeSigning = false } = {}) {
  // With a `sign` of our own, electron-builder leaves the case without a certificate to us.
  if (!options.identity && forceCodeSigning) {
    throw new Error("There is no certificate to sign with, and this build must be signed.");
  }
  const helper = path.join(options.app, "Contents", "Helpers", "Mahoraga Screen.app");
  return {
    ...options,
    identity: options.identity || "-",
    optionsForFile(file) {
      const usual = options.optionsForFile(file);
      if (file !== helper && !file.startsWith(`${helper}${path.sep}`)) return usual;
      return { ...usual, hardenedRuntime: true, entitlements: noEntitlements };
    },
  };
}

/** `mac.sign` in electron-builder.yml. */
export async function sign(options, packager) {
  if (!options.identity) console.warn("No certificate to sign with: signing ad hoc.");
  await signApp(signingOptions(options, packager));
}
