import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  NOTHING_KNOWN,
  type BuiltInPermissions,
  type BuiltInPermissionsSource,
} from "../../contracts/built-in-permissions";
import {
  createHelperPermissions,
  permissionsFromDriver,
  SETTINGS_PAGE,
} from "../../electron/screen-driver/permissions";

test.skip(process.platform === "win32", "the stand-in helper is a shell script");

const STAND_IN = `
const { appendFileSync } = require("node:fs");
const [log, mode, ...args] = process.argv.slice(2);
appendFileSync(log, args.join(" ") + "\\n");
if (mode === "refuses") {
  process.stderr.write("mahoraga-screen: refused, because the program that started it is not dev.mahoraga.desktop\\n");
  process.exit(77);
}
if (args[0] === "request") {
  process.stdin.once("data", (word) => {
    appendFileSync(log, "heard " + word);
    // The real helper cannot see who is there once the other end is closed.
    process.stdin.once("end", () => appendFileSync(log, "closed too early\\n"));
    setTimeout(() => process.exit(0), 300);
  });
  return;
}
if (mode === "silent") setInterval(() => {}, 1000);
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const end = buffer.indexOf("\\n");
    if (end < 0) return;
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    if (mode === "silent") continue;
    if (message.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { serverInfo: { name: "stand-in" } } }) + "\\n");
    } else if (message.method === "tools/call") {
      appendFileSync(log, "called " + message.params.name + "\\n");
      process.stdout.write("not json\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { structuredContent: JSON.parse(mode) } }) + "\\n");
    }
  }
});
`;

const NOT_ASKED =
  /^Mahoraga could not ask macOS for this\. Press the button again to open System Settings, and allow it there\.$/;

function helper(mode: string, timeoutMs = 30_000) {
  const folder = mkdtempSync(join(tmpdir(), "screen-permissions-"));
  const script = join(folder, "stand-in.cjs");
  const log = join(folder, "log.txt");
  const helperPath = join(folder, "mahoraga-screen");
  writeFileSync(script, STAND_IN);
  writeFileSync(log, "");
  writeFileSync(
    helperPath,
    `#!/bin/sh\nexec "${process.execPath}" "${script}" "${log}" '${mode}' "$@"\n`,
  );
  chmodSync(helperPath, 0o755);
  const opened: string[] = [];
  const problems: string[] = [];
  return {
    opened,
    problems,
    did: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean),
    source: createHelperPermissions({
      helperPath,
      openExternal: async (url) => void opened.push(url),
      onProblem: (message) => problems.push(message),
      timeoutMs,
    }),
    remove: () => rmSync(folder, { recursive: true, force: true }),
  };
}

test("the driver's words become the two rows, and any other word is not known", () => {
  expect(
    permissionsFromDriver({ accessibility_scope: "all_apps", screen_recording: true }),
  ).toEqual({ appControl: "all_apps", screenRecording: "on" });
  expect(
    permissionsFromDriver({ accessibility_scope: "per_app", screen_recording: false }),
  ).toEqual({ appControl: "per_app", screenRecording: "off" });
  expect(permissionsFromDriver({ accessibility_scope: "none" }).appControl).toBe("none");
  expect(
    permissionsFromDriver({ accessibility_scope: "everything", screen_recording: "yes" }),
  ).toEqual(NOTHING_KNOWN);
  expect(permissionsFromDriver({ accessibility: true }).appControl).toBe("all_apps");
  expect(permissionsFromDriver({ accessibility: false }).appControl).toBe("none");
  for (const nothing of [undefined, null, "all_apps", []]) {
    expect(permissionsFromDriver(nothing)).toEqual(NOTHING_KNOWN);
  }
});

test("reading starts the helper afresh each time and asks only for its permission check", async () => {
  const run = helper(
    '{"accessibility":true,"accessibility_scope":"per_app","screen_recording":true}',
  );
  try {
    const allowed: BuiltInPermissions = { appControl: "per_app", screenRecording: "on" };
    expect(await run.source.readScreenPermissions()).toEqual(allowed);
    await run.source.readScreenPermissions();
    expect(run.did()).toEqual([
      "mcp",
      "called check_permissions",
      "mcp",
      "called check_permissions",
    ]);
    expect(run.opened).toEqual([]);
    expect(run.problems).toEqual([]);
  } finally {
    run.remove();
  }
});

test("a helper that refuses, stays silent or is missing reads as not known, with the reason kept", async () => {
  const refuses = helper("refuses");
  const silent = helper("silent", 1_500);
  try {
    const reason = "the program that started it is not dev.mahoraga.desktop";
    expect(await refuses.source.readScreenPermissions()).toEqual({
      ...NOTHING_KNOWN,
      problem: "refused",
    });
    expect(refuses.problems).toEqual([`Mahoraga’s screen helper refused, because ${reason}.`]);
    expect(await silent.source.readScreenPermissions()).toEqual(NOTHING_KNOWN);
    expect(silent.problems.join()).toContain("did not answer in time");
  } finally {
    refuses.remove();
    silent.remove();
  }
  const problems: string[] = [];
  const missing: BuiltInPermissionsSource = createHelperPermissions({
    helperPath: undefined,
    openExternal: () => Promise.resolve(),
    onProblem: (message) => problems.push(message),
  });
  expect(await missing.readScreenPermissions()).toEqual(NOTHING_KNOWN);
  expect(problems.join()).toContain("not part of this build");
  await expect(missing.askFor("appControl")).rejects.toThrow(NOT_ASKED);
  expect(problems).toHaveLength(2);
});

test("asking goes through the helper and opens the page too, since macOS may show nothing", async () => {
  const run = helper("{}");
  try {
    await run.source.askFor("screenRecording");
    expect(run.did()).toEqual(["request", "heard screen"]);
    expect(run.opened).toEqual([SETTINGS_PAGE.screenRecording]);
    await run.source.askFor("appControl");
    expect(run.did()).toEqual(["request", "heard screen", "request", "heard control"]);
    expect(run.opened).toEqual([SETTINGS_PAGE.screenRecording, SETTINGS_PAGE.appControl]);
    await run.source.openSettingsFor("screenRecording");
    expect(run.opened).toHaveLength(3);
    expect(run.did()).toHaveLength(4);
  } finally {
    run.remove();
  }
  const refuses = helper("refuses");
  try {
    // The person gets plain words, and the log the helper's own.
    await expect(refuses.source.askFor("appControl")).rejects.toThrow(NOT_ASKED);
    expect(refuses.problems.join()).toContain("refused, because the program");
    expect(refuses.opened).toEqual([]);
  } finally {
    refuses.remove();
  }
});
