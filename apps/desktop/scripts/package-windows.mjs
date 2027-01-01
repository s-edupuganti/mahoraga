import { runElectronBuilder } from "./run-electron-builder.mjs";

const electronBuilderArgs = process.argv.slice(2);
if (electronBuilderArgs.length === 0) {
  throw new Error("Usage: package-windows.mjs <electron-builder args...>");
}

// On Windows node-pty ends a terminal with child_process.fork, which runs the app as Node. With this
// switch off, closing a terminal would start a second Mahoraga instead.
process.exit(
  await runElectronBuilder([...electronBuilderArgs, "--config.electronFuses.runAsNode=true"]),
);
