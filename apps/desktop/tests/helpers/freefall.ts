import { randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { join, resolve } from "node:path";

const MCP_FIXTURE = resolve(
  __dirname,
  "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs",
);

/**
 * A stand-in for an installed, open Freefall: its bundle, readiness file and control socket.
 * `needsToken` makes it refuse a request without its token, as releases after 0.3.2 do.
 */
export async function makeFreefall(home: string, { needsToken = false } = {}) {
  const appPath = join(home, "Freefall.app");
  const markerDir = join(home, "markers");
  const bin = join(appPath, "Contents", "Resources", "brain", "python", "bin");
  await mkdir(bin, { recursive: true });
  const python = join(bin, "python3");
  await writeFile(
    python,
    `#!/bin/sh\nexec "${process.execPath}" "${MCP_FIXTURE}" "${markerDir}"\n`,
  );
  await chmod(python, 0o755);

  const support = join(home, "Library", "Application Support", "Freefall");
  await mkdir(support, { recursive: true });
  await mkdir(join(home, ".freefall"), { mode: 0o700 });
  let accessibility = false;
  let mode = "background";
  const record = () =>
    writeFile(
      join(support, "readiness.json"),
      JSON.stringify({ version: 1, screen_recording: true, accessibility }),
    );
  await record();
  const token = needsToken ? randomBytes(32).toString("hex") : undefined;
  if (token) {
    await writeFile(join(home, ".freefall", "control-8765.token"), `${token}\n`, { mode: 0o600 });
  }
  const brain: Server = createServer((socket) => {
    socket.once("data", (chunk: Buffer) => {
      const { op, token: sent } = JSON.parse(chunk.toString()) as { op: string; token?: string };
      if (sent !== token) {
        socket.end(`${JSON.stringify({ error: "unauthorized" })}\n`);
        return;
      }
      const held = op === "observe" && !accessibility;
      const value = op === "observe" ? { mode } : [];
      socket.end(`${JSON.stringify(held ? { error: "held" } : { value })}\n`);
    });
  });
  await new Promise<void>((done) =>
    brain.listen(join(home, ".freefall", "control-8765.sock"), done),
  );
  return {
    appPath,
    markerDir,
    allow: async () => {
      accessibility = true;
      await record();
    },
    setMode: (next: string) => {
      mode = next;
    },
    quit: () => new Promise<void>((done) => brain.close(() => done())),
  };
}
