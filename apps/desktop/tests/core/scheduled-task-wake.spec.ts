import { expect, test } from "@playwright/test";
import { createNamedThread, fireDueScheduledTasks, getDesktopState } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";

test("a task due during sleep runs once on resume", async () => {
  const { launch, server } = await scriptedApp("schedule-resume", () => ({ text: "Done." }));
  const app = await launch();
  try {
    const page = await app.firstWindow();
    await createNamedThread(page, "Wake");
    const due = Date.now() + 3 * 60 * 60_000;
    await page.evaluate(async (at) => {
      const api = window.piApp!;
      const { selectedWorkspaceId: workspaceId, selectedSessionId: sessionId } =
        await api.getState();
      if (!workspaceId || !sessionId) throw new Error("Missing scheduled task target");
      await api.createScheduledTask({
        title: "Check report",
        instruction: "Say hello",
        schedule: { kind: "once", at },
        target: { kind: "existing-thread", workspaceId, sessionId },
      });
    }, new Date(due).toISOString());
    const task = async () => (await getDesktopState(page)).scheduledTasks[0];
    expect((await task())?.nextRunAt).toBe(new Date(due).toISOString());

    // Advance only this app's wall clock. The relative timer has not elapsed while asleep.
    await app.electronApp.evaluate(
      ({ powerMonitor }, now) => {
        powerMonitor.emit("suspend");
        const Clock = Date;
        const offset = now - Clock.now();
        const wallTime = () => Clock.now() + offset;
        globalThis.Date = new Proxy(Clock, {
          construct(target, args: unknown[]) {
            return Reflect.construct(target, args.length ? args : [wallTime()]) as Date;
          },
          get(target, key): unknown {
            return key === "now" ? wallTime : Reflect.get(target, key);
          },
        });
        powerMonitor.emit("resume");
      },
      due + 60 * 60_000,
    );

    await expect(page.getByTestId("sent-by-scheduled-task")).toBeVisible();
    await expect.poll(async () => (await task())?.status).toBe("completed");
    await fireDueScheduledTasks(app);
    expect((await task())?.runs.map((run) => run.outcome)).toEqual(["started"]);
  } finally {
    await app.close();
    await server.close();
  }
});
