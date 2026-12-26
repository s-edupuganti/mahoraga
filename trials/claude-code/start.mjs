// Starts the Claude Code already installed on this Mac, unmodified, for the person to type into.
// It adds Mahoraga's level check and Freefall's screen tools for this one session.
// usage: node trials/claude-code/start.mjs [session id to reopen]
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const dir = mkdtempSync(join(tmpdir(), "mahoraga-claude-"));
const hook = join(dir, "hook.mjs");
await build({
  entryPoints: [resolve(import.meta.dirname, "hook.ts")],
  outfile: hook,
  bundle: true,
  platform: "node",
  format: "esm",
});

const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
const settings = join(dir, "settings.json");
writeFileSync(
  settings,
  JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: ".*",
          hooks: [
            {
              type: "command",
              command: `${quote(process.execPath)} ${quote(hook)}`,
              timeout: 10,
              onFailure: "block",
            },
          ],
        },
      ],
    },
  }),
);

const python = "/Applications/Freefall.app/Contents/Resources/brain/python/bin/python3";
// Without the Freefall app open, its server would look at the screen under the terminal's own permission.
const freefallOpen = existsSync(join(homedir(), ".freefall", "control-8765.sock"));
const mcp = join(dir, "mcp.json");
writeFileSync(
  mcp,
  JSON.stringify({
    mcpServers: freefallOpen
      ? { freefall: { command: python, args: ["-m", "freefall", "mcp"] } }
      : {},
  }),
);

const reopen = process.argv[2];
const session = reopen ?? randomUUID();
console.log(
  `Session ${session}. Level: ${process.env.MAHORAGA_LEVEL ?? "write"}. Screen tools: ${freefallOpen ? "on" : "off, open Freefall first"}.`,
);
const child = spawn(
  "claude",
  ["--settings", settings, "--mcp-config", mcp, reopen ? "--resume" : "--session-id", session],
  { stdio: "inherit" },
);
child.on("error", (error) => console.error(`Could not start Claude Code: ${error.message}`));
child.on("exit", (code) => process.exit(code ?? 1));
