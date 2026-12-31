import { expect, test } from "@playwright/test";
import { startPi } from "./hunt-pi";

const running = { tool: "screen_task", args: { text: "Clean up the inbox", seconds: 3 } };

async function startTask() {
  const pi = await startPi({
    stdio: true,
    task: "task=9999:completed",
    level: "drive",
    chat: [running, { text: "All right." }],
  });
  const run = pi.session.prompt("Clean up my inbox.");
  await expect
    .poll(async () => (await pi.dispatched()).includes("freefall_task_status"), { timeout: 10_000 })
    .toBe(true);
  return { pi, run };
}

for (const then of ["alone", "and pressing Stop"] as const) {
  test(`lowering the level to Talk ${then} still stops a task Freefall is working on`, async () => {
    const { pi, run } = await startTask();
    pi.state.level = "talk";
    if (then !== "alone") await pi.session.abort();
    await run;
    const text = pi.session.messages.flatMap((message) =>
      message.role === "toolResult"
        ? message.content.map((part) => (part.type === "text" ? part.text : ""))
        : [],
    );
    console.log(text[0], (await pi.dispatched()).join(" "));
    await pi.session.dispose();
    expect(await pi.dispatched()).toContain("freefall_stop");
  });
}

test("control: Stop at Drive, and the time limit, both stop the task", async () => {
  for (const stop of [true, false]) {
    const { pi, run } = await startTask();
    if (stop) await pi.session.abort();
    await run;
    await pi.session.dispose();
    expect(await pi.dispatched()).toContain("freefall_stop");
  }
});
