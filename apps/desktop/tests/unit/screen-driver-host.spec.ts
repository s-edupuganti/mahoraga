import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBuiltInScreenExtension } from "../../electron/screen-driver/extension";
import { createBuiltInScreenDriver } from "../../electron/screen-driver/host";

async function withHelper(run: (helperPath: string) => Promise<void>): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), "screen-helper-"));
  const helperPath = join(folder, "mahoraga-screen");
  writeFileSync(helperPath, "");
  try {
    await run(helperPath);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

function pi() {
  const handlers = new Map<string, () => void>();
  const servers = new Map<string, Record<string, unknown>>();
  const api = {
    on: (event: string, handler: () => void) => {
      handlers.set(event, handler);
      return () => undefined;
    },
    registerMcpServer: (name: string, config: Record<string, unknown>) => servers.set(name, config),
    unregisterMcpServer: (name: string) => servers.delete(name),
  } as unknown as ExtensionAPI;
  return { api, handlers, servers };
}

test("without the helper on disk the driver is not installed and no tools are offered", async () => {
  for (const helperPath of [undefined, "/nowhere/mahoraga-screen"]) {
    const driver = createBuiltInScreenDriver({ helperPath });
    driver.start();
    expect(driver.state()).toEqual({ status: "not-installed" });
    const { api, handlers, servers } = pi();
    await createBuiltInScreenExtension(driver)(api);
    handlers.get("session_start")?.();
    expect(servers.size).toBe(0);
  }
});

test("the helper is started with mcp alone: no socket, no flags and no environment of ours", async () => {
  await withHelper(async (helperPath) => {
    const driver = createBuiltInScreenDriver({ helperPath });
    const seen: string[] = [];
    driver.subscribe((state) => seen.push(state.status));
    expect(driver.state().status).toBe("stopped");
    driver.start();
    expect(driver.state()).toEqual({
      status: "ready",
      generation: 1,
      mcp: { command: helperPath, args: ["mcp"] },
    });
    const { api, handlers, servers } = pi();
    await createBuiltInScreenExtension(driver)(api);
    handlers.get("session_start")?.();
    expect([...servers.keys()]).toEqual(["screen"]);
    const server = servers.get("screen");
    expect(server).toMatchObject({ command: helperPath, args: ["mcp"], exposure: "direct" });
    expect(server).not.toHaveProperty("env");
    expect(JSON.stringify(server)).not.toMatch(/socket|\.sock/);
    expect(seen).toEqual(["ready"]);
  });
});

test("stopping takes the tools away at once, and a new start offers them again", async () => {
  await withHelper(async (helperPath) => {
    const driver = createBuiltInScreenDriver({ helperPath });
    driver.start();
    const { api, handlers, servers } = pi();
    await createBuiltInScreenExtension(driver)(api);
    handlers.get("session_start")?.();
    expect(servers.has("screen")).toBe(true);
    driver.stop();
    expect(driver.state()).toEqual({ status: "stopped" });
    expect(servers.has("screen")).toBe(false);
    driver.start();
    expect(driver.state()).toMatchObject({ status: "ready", generation: 2 });
    expect(servers.has("screen")).toBe(true);
    handlers.get("session_shutdown")?.();
    driver.stop();
    expect(servers.has("screen")).toBe(true);
  });
});

test("the tools that are the app's own business stay hidden from the model", async () => {
  await withHelper(async (helperPath) => {
    const driver = createBuiltInScreenDriver({ helperPath });
    driver.start();
    const { api, servers } = pi();
    await createBuiltInScreenExtension(driver)(api);
    const hidden = servers.get("screen")?.toolExposure as Record<string, string>;
    for (const tool of ["set_config", "check_for_update", "start_recording", "screen_lock"]) {
      expect(hidden[tool], tool).toBe("hidden");
    }
    for (const tool of ["click", "type_text", "get_window_state", "invoke_menu"]) {
      expect(hidden[tool], tool).toBeUndefined();
    }
  });
});
