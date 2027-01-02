import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { notRunReason } from "../../contracts/held-step";
import { builtInScreenTool, isRecord } from "../../contracts/screen-driver-tools";

function realPath(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function listedServers(file: string): readonly (readonly [name: string, entry: unknown])[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return isRecord(parsed) && isRecord(parsed.mcpServers) ? Object.entries(parsed.mcpServers) : [];
  } catch {
    // Pi starts nothing from a file it cannot read, and says so itself.
    return [];
  }
}

/** Whether an `mcp.json` entry starts one of these programs, itself or through a shell or `env`. */
function startsOneOf(programs: readonly string[], entry: unknown, sessionCwd: string): boolean {
  if (!isRecord(entry) || typeof entry.command !== "string") return false;
  const fromHome = (path: string) => path.replace(/^~(?=\/|$)/, homedir());
  const cwd = resolve(sessionCwd, fromHome(typeof entry.cwd === "string" ? entry.cwd : "."));
  const command = fromHome(entry.command);
  const searched =
    isRecord(entry.env) && typeof entry.env.PATH === "string" ? entry.env.PATH : process.env.PATH;
  const folders = command.includes("/") ? [cwd] : (searched ?? "").split(delimiter);
  const args = (Array.isArray(entry.args) ? entry.args : []).filter(
    (arg): arg is string => typeof arg === "string",
  );
  const started = [
    ...folders.map((folder) => resolve(cwd, folder, command)),
    ...args.map((arg) => resolve(cwd, fromHome(arg))),
  ].map(realPath);
  return programs.some(
    (program) => started.includes(program) || args.some((arg) => arg.includes(program)),
  );
}

/**
 * Refuses the tools of a server in `mcp.json` that is Mahoraga's own screen helper. Under another
 * name its tools would miss the levels of the built-in screen tools.
 */
export function screenHelperServers(helper: string | undefined) {
  // Pi's name for the tools of each such server, with why they are refused.
  let refused = new Map<string, string>();
  return {
    /** Pi reads both files when a session starts, and not again until it reloads. */
    read(agentDir: string, ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">): void {
      refused = new Map();
      const own = helper && realPath(helper);
      if (!helper || !own) return;
      const programs = [helper, own, join(dirname(own), "cua-driver")];
      const files = [
        join(agentDir, "mcp.json"),
        ...(ctx.isProjectTrusted() ? [join(ctx.cwd, ".pi", "mcp.json")] : []),
      ];
      for (const file of files) {
        for (const [name, entry] of listedServers(file)) {
          if (!startsOneOf(programs, entry, ctx.cwd)) continue;
          refused.set(
            `mcp__${name.replaceAll("-", "_")}`,
            notRunReason(
              "screen",
              `the MCP server “${name}” in ${file} starts Mahoraga's own screen helper. Only Mahoraga itself may start it. Do not try another way to do it; tell the user to remove that server from the file.`,
            ),
          );
        }
      }
    },
    refusal(toolName: string, allTools: () => readonly ToolInfo[]): string | undefined {
      // Under Mahoraga's own server name the tools have their levels.
      if (refused.size === 0 || builtInScreenTool(toolName) !== undefined) return undefined;
      // Not read from the tool's name, which Pi shortens when it is long.
      const server = allTools().find(({ name }) => name === toolName)?.namespace?.name;
      return server === undefined ? undefined : refused.get(server);
    },
  };
}
