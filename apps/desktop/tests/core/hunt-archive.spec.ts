import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { createNamedThread, getDesktopState, launchDesktop, makeUserDataDir, makeWorkspace, seedAgentDir } from "../helpers/electron-app";
import { startScriptedOpenAiServer } from "../helpers/scripted-openai-server";
import { pasteTinyPng } from "../helpers/electron-app";

const FIXTURE = resolve(__dirname, "../../../../packages/pi-sdk-driver/test/fixtures/mcp-stdio-server.mjs");
const target = async (window: Page, title: string) => {
  const state = await getDesktopState(window);
  const ws = state.workspaces[0]!;
  return { workspaceId: ws.id, sessionId: ws.sessions.find((s) => s.title === title)!.id };
};
const call = (window: Page, name: "archiveSession" | "unarchiveSession" | "selectSession", t: { workspaceId: string; sessionId: string }) =>
  window.evaluate(async ([n, x]) => { await (globalThis.window.piApp as never as Record<string, (v: unknown) => Promise<unknown>>)[n as string]!(x); }, [name, t] as const);
const archived = async (window: Page, id: string) => Boolean((await getDesktopState(window)).workspaces[0]!.sessions.find((s) => s.id === id)?.archivedAt);


async function local(names: string[], slow = false, own = "") {
  const home = await makeUserDataDir(); const agentDir = join(home, "agent"); const markers = join(home, "markers");
  const servers = await Promise.all(names.map((n) => startScriptedOpenAiServer(() => ({ text: `Hello from ${n}.` }))));
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: names[0], defaultModel: "m" }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: Object.fromEntries(names.map((n, i) => [n, { name: n, baseUrl: servers[i]!.baseUrl, api: "openai-completions", apiKey: "x", models: [{ id: "m", name: `Model ${n}`, input: ["text"] }] }])) }));
  await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { fixture: { command: process.execPath, args: [FIXTURE, markers] } } }));
  if (slow) { await mkdir(join(agentDir, "extensions"), { recursive: true }); await writeFile(join(agentDir, "extensions", "slow.ts"), "export default async () => { await new Promise((r) => setTimeout(r, 1500)); };"); }
  if (own) { await mkdir(join(agentDir, "extensions"), { recursive: true }); await writeFile(join(agentDir, "extensions", "own.ts"), own); }
  const live = async () => existsSync(join(markers, "initialized.txt")) ? (await readFile(join(markers, "initialized.txt"), "utf8")).trim().split("\n").filter((pid) => { try { return process.kill(Number(pid), 0); } catch { return false; } }).length : 0;
  const harness = await launchDesktop(home, { agentDir, initialWorkspaces: [await makeWorkspace("arch")], testMode: "background" });
  return { harness, live, servers, close: async () => { await harness.close(); await Promise.all(servers.map((x) => x.close())); } };
}
test("T4 which model answers after a restore", async () => {
  const all = await local(["first", "second"]);
  try {
    const window = await all.harness.firstWindow();
    await createNamedThread(window, "Mine"); const mine = await target(window, "Mine");
    await window.evaluate((t) => (globalThis.window.piApp as never as { setSessionModel: (...a: unknown[]) => Promise<unknown> }).setSessionModel(t.workspaceId, t.sessionId, "second", "m"), mine);
    const badge = window.locator(".composer__bar .model-selector__badge").first(); await expect(badge).toContainText("second");
    if (!process.env.PLAIN) { await call(window, "archiveSession", mine); await window.waitForTimeout(1_000); await call(window, "unarchiveSession", mine); await call(window, "selectSession", mine); await window.waitForTimeout(2_000); }
    const shown = (await badge.textContent())?.trim();
    const composer = window.getByTestId("composer"); await composer.fill("Hi"); await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Hello from", { timeout: 20_000 });
    console.log("T4", JSON.stringify({ shown, answered: (await window.getByTestId("transcript").innerText()).match(/Hello from \w+/)?.[0] }));
  } finally { await all.close(); }
});
for (const [name, own, first] of [
  ["T6 an extension that never finishes ending, then archive", `export default (pi) => { pi.on("session_shutdown", () => new Promise(() => {})); };`, "archive"],
  ["T6b an extension that takes 6 s to end, then archive", `export default (pi) => { pi.on("session_shutdown", () => new Promise((r) => setTimeout(r, 6000))); };`, "archive"],
] as const)
  test(name, async () => {
    const all = await local(["first"], false, own);
    try {
      const window = await all.harness.firstWindow();
      await createNamedThread(window, "Other"); await createNamedThread(window, "Mine"); const mine = await target(window, "Mine"); const other = await target(window, "Other");
      const from = Date.now(); void first;
      const row = window.locator(".session-list > .session-row").filter({ hasText: "Mine" }).first(); await row.hover(); await row.getByLabel("Archive Mine").click();
      await window.waitForTimeout(300);
      const select = window.evaluate((t) => globalThis.window.piApp!.selectSession(t), other).then(() => Date.now() - from).catch(() => -1);
      const took = await Promise.race([select, new Promise<string>((r) => setTimeout(() => r("still waiting after 12 s"), 12_000))]);
      const composer = window.getByTestId("composer"); await composer.fill("Hi").catch(() => undefined); await composer.press("Enter").catch(() => undefined);
      const answered = await expect(window.getByTestId("transcript")).toContainText("Hello from", { timeout: 6_000 }).then(() => true, () => false);
      console.log(name.split(" ")[0], JSON.stringify({ otherThreadSelectedAfterMs: took, title: await window.locator(".chat-header__title").textContent(), messageAnswered: answered, mineArchived: await archived(window, mine.sessionId) }));
    } finally { await Promise.race([all.close(), new Promise((r) => setTimeout(r, 8_000))]); }
  });
test.skip("T5 restored and archived again while it opens", async () => {
  test.setTimeout(120_000);
  const all = await local(["first"], true);
  try {
    const window = await all.harness.firstWindow();
    await createNamedThread(window, "Mine"); const mine = await target(window, "Mine");
    const composer = window.getByTestId("composer"); await composer.fill("Hi"); await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Hello from", { timeout: 20_000 }); await window.waitForTimeout(500);
    await call(window, "archiveSession", mine); await window.waitForTimeout(3_500); const seen: unknown[] = [["after the first archive", await all.live()]];
    for (const pause of [30, 150, 400, 900]) {
      await window.evaluate(async ([t, ms]) => { const app = globalThis.window.piApp!; const a = app.unarchiveSession(t as never); await new Promise((r) => setTimeout(r, ms as number)); await app.archiveSession(t as never); await a; }, [mine, pause] as const);
      await window.waitForTimeout(4_500); const now = [await archived(window, mine.sessionId), await all.live()];
      await window.evaluate((t) => globalThis.window.piApp!.renameSession(t, "Mine"), mine); await window.waitForTimeout(700);
      seen.push([pause, { archived: now[0], processes: now[1], archivedAfterRename: await archived(window, mine.sessionId) }]);
      await call(window, "unarchiveSession", mine); await window.waitForTimeout(2_500); await call(window, "archiveSession", mine); await window.waitForTimeout(3_500);
    }
    console.log("T5", JSON.stringify(seen));
  } finally { await all.close(); }
});
test("T5b restored and archived again while it opens, with another thread in front", async () => {
  test.setTimeout(120_000);
  const all = await local(["first"], true);
  try {
    const window = await all.harness.firstWindow();
    await createNamedThread(window, "Other"); await createNamedThread(window, "Mine"); const other = await target(window, "Other"); const mine = await target(window, "Mine");
    const composer = window.getByTestId("composer"); await composer.fill("Hi"); await composer.press("Enter");
    await expect(window.getByTestId("transcript")).toContainText("Hello from", { timeout: 20_000 }); await window.waitForTimeout(500); await call(window, "selectSession", other); await window.waitForTimeout(2_000);
    await call(window, "archiveSession", mine); await window.waitForTimeout(3_500); const seen: unknown[] = [["after the first archive", await all.live()]];
    for (const pause of [50, 600]) {
      await window.evaluate(async ([t, ms]) => { const app = globalThis.window.piApp!; const a = app.unarchiveSession(t as never); await new Promise((r) => setTimeout(r, ms as number)); await a; await app.archiveSession(t as never); }, [mine, pause] as const);
      await window.waitForTimeout(4_500); const now = [await archived(window, mine.sessionId), await all.live()];
      await window.evaluate((t) => globalThis.window.piApp!.renameSession(t, "Mine"), mine); await window.waitForTimeout(700);
      seen.push([pause, { archived: now[0], processes: now[1], archivedAfterRename: await archived(window, mine.sessionId) }]);
      await call(window, "unarchiveSession", mine); await window.waitForTimeout(2_500); await call(window, "archiveSession", mine); await window.waitForTimeout(3_500);
    }
    console.log("T5", JSON.stringify(seen));
  } finally { await all.close(); }
});
test.skip("T1 draft, picture, model and level of a thread nobody wrote in yet", async () => {
  const home = await makeUserDataDir(); const agentDir = join(home, "agent"); await seedAgentDir(agentDir);
  const harness = await launchDesktop(home, { agentDir, initialWorkspaces: [await makeWorkspace("arch")], testMode: "background" });
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Other"); await createNamedThread(window, "Mine");
    const footer = window.locator(".composer__bar"); const composer = window.getByTestId("composer");
    await pasteTinyPng(window); await composer.fill("A draft");
    await expect.poll(async () => (await getDesktopState(window)).composerDraft).toBe("A draft");
    await footer.getByRole("button", { name: "OpenAI · GPT-5" }).click(); await footer.getByRole("button", { name: "GPT-4o" }).click();
    await expect(footer.getByRole("button", { name: "OpenAI · GPT-4o" })).toBeVisible();
    const look = async () => ({ badges: (await footer.locator(".model-selector__badge").allTextContents()).map((x) => x.trim()), draft: await composer.inputValue(), pictures: await window.locator(".composer-attachment--image").count() });
    const before = await look(); const mine = await target(window, "Mine");
    await call(window, "archiveSession", mine); await expect(window.locator(".chat-header__title")).toHaveText("Other");
    await call(window, "unarchiveSession", mine); await call(window, "selectSession", mine);
    await expect(window.locator(".chat-header__title")).toHaveText("Mine"); await window.waitForTimeout(2_000);
    console.log("T1", JSON.stringify({ before, after: await look() }));
    // The app keeps its own copy of the choice, so ask what the session would really use.
    await window.reload(); await expect(window.locator(".chat-header__title")).toHaveText("Mine"); await window.waitForTimeout(1_500);
    console.log("T1 config", JSON.stringify((await getDesktopState(window)).workspaces[0]!.sessions.find((s) => s.id === mine.sessionId)?.config));
  } finally { await harness.close(); }
});

