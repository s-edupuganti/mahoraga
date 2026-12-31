import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { act, EYES, handOver, look, screen, startPi, until } from "./hunt-pi";
import { load, TASK } from "./hunt-fast";

const LINES = ["click 1 2", "wait 5000", "click 3 4", "click 5 6"];

// A correction ends delegated work at once (docs/using-mahoraga.md), and lets a direct batch finish.
for (const route of ["raw", "fast", "delegated"] as const) {
  for (const end of route === "delegated"
    ? (["Stop", "a correction"] as const)
    : (["Stop"] as const)) {
    test(`${end} during a running ${route} batch tells Freefall to stop it, as for a task`, async () => {
      const step =
        route === "raw" ? { tool: screen("act"), args: { lines: LINES } } : act(...LINES);
      const pi = await startPi({
        stdio: true,
        ...(route === "delegated"
          ? { choice: EYES, chat: [handOver, { text: "All right." }], eyes: [look, step] }
          : { chat: [look, step, { text: "All right." }] }),
      });
      // The peer has the batch and has not answered yet.
      await writeFile(join(pi.root, "hold"), "");
      const running = pi.session.prompt("Work.");
      await expect
        .poll(async () => (await pi.dispatched()).includes("freefall_act"), { timeout: 10_000 })
        .toBe(true);
      if (end === "Stop") await pi.session.abort();
      else await pi.session.prompt("Stop that, leave it.", { streamingBehavior: "steer" });
      if (end === "Stop") await running;
      else await new Promise((done) => setTimeout(done, 1_000));
      const sent = await pi.dispatched();
      console.log(sent.join(" "));
      await pi.session.abort();
      await running;
      await pi.session.dispose();
      expect(sent).toContain("freefall_stop");
    });
  }
}

test("control: Stop during a running task tells Freefall to stop it", async () => {
  const h = await load("drive", "drive", (tool) => {
    if (tool === "run_task") return JSON.stringify(TASK);
    if (tool === "task_status") {
      h.abort.abort();
      return JSON.stringify({ ...TASK, outcome: null });
    }
    return JSON.stringify({ stopped: true });
  });
  await h.run("screen_task", { text: "Export" });
  expect(h.steps).toContain("stop");
});

test("a task whose start got no answer is stopped, and is not started a second time without a question", async () => {
  const h = await load("drive", "drive", (tool) =>
    // The job began, only the reply is missing: what Pi's MCP client says after its 60 s.
    tool === "run_task"
      ? new Error('MCP request "tools/call" timed out after 60000 ms')
      : JSON.stringify({ seq: 2, mode: "drive" }),
  );
  const first = await h.run("screen_task", { text: "Send the report" });
  console.log(JSON.stringify(first, null, 1), h.steps);
  await h.run("screen_task", { text: "Send the report" });
  console.log(h.steps, h.asked);
  expect.soft(h.steps).toContain("stop");
  expect(h.steps.filter((step) => step === "run_task").length - h.asked.length).toBe(1);
});

test("Stop while the agent follows a task it started itself tells Freefall to stop it", async () => {
  const pi = await startPi({
    stdio: true,
    task: "task=9999:completed",
    chat: [{ tool: screen("run_task"), args: { text: "Clean up the inbox" } }, "waits"],
  });
  const running = pi.session.prompt("Clean up my inbox.");
  await until(() => pi.requests.chat.length === 2);
  await pi.session.abort();
  await running;
  await new Promise((done) => setTimeout(done, 500));
  const sent = await pi.dispatched();
  await pi.session.dispose();
  expect(sent).toEqual(["freefall_run_task", "freefall_stop"]);
});

test("a correction the person takes back no longer holds the screen", async () => {
  let release!: () => void;
  const pi = await startPi({
    firstReply: new Promise<void>((resolve) => (release = resolve)),
    chat: [act("click 1 2"), { text: "Done." }],
  });
  const running = pi.session.prompt("Click it.");
  await until(() => pi.requests.chat.length === 1);
  await pi.session.steer("No, wait.");
  // What the driver does when the person removes the queued message: clear, then queue the rest.
  pi.session.clearQueue();
  release();
  await running;
  console.log(pi.requests.chat.at(-1)?.text);
  await pi.session.dispose();
  expect(pi.steps).toContain("click 1 2");
});
