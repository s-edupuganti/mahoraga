import { expect, test } from "@playwright/test";
import { act, EYES, handOver, look, startPi, until, type Reply } from "./hunt-pi";

const rowOf = (pi: Awaited<ReturnType<typeof startPi>>) => pi.rows().at(-1)?.[1] ?? "";

for (const [what, freefall] of [
  ["refused", (lines: readonly string[]) => lines.map((line) => `${line} (denied: not confirmed)`)],
  ["lost", () => Promise.reject(new Error("connection closed"))],
] as const) {
  test(`a report of "Partly done" is not repeated as fact when every step was ${what}`, async () => {
    const pi = await startPi({
      choice: EYES,
      chat: [handOver, { text: "Fine." }],
      eyes: [act("click 1 2"), { text: "Partly done: I pressed Save, the rest is open." }],
      freefall: freefall as never,
    });
    await pi.session.prompt("Click it.");
    console.log(pi.result());
    console.log(rowOf(pi));
    expect(pi.result()).not.toContain("partly done. You do not get");
    expect(rowOf(pi)).not.toContain("not finished");
    await pi.session.dispose();
  });
}

test('a report of "Partly done" without any step is not repeated as fact', async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver, { text: "Fine." }],
    eyes: [{ text: "Partly done: I pressed Save, the rest is open." }],
  });
  await pi.session.prompt("Click it.");
  console.log(pi.result());
  console.log(rowOf(pi));
  expect(pi.result()).not.toContain("partly done. You do not get");
  await pi.session.dispose();
});

for (const [what, eyes] of [
  ["while its answer is open", [act("click 1 2"), act("click 3 4")]],
] as const) {
  test(`a steer ${what} does not call a click that may have run "not done"`, async () => {
    const pi = await startPi({
      choice: EYES,
      chat: [handOver, { text: "All right." }],
      eyes: eyes as readonly Reply[],
      // As the MCP client does: the wait ends, whatever Freefall has already posted.
      freefall: (_lines, signal) =>
        new Promise((_done, fail) =>
          signal?.addEventListener("abort", () => fail(new Error("Request was cancelled"))),
        ),
    });
    const running = pi.session.prompt("Work.");
    await until(() => pi.steps.includes("click 1 2"));
    await pi.session.prompt("Do something else.", { streamingBehavior: "steer" });
    await running;
    console.log(pi.result());
    console.log(JSON.stringify(pi.rows(), null, 1));
    expect(pi.result()).not.toContain(": not done.");
    expect(rowOf(pi)).not.toContain("not done");
    await pi.session.dispose();
  });
}

test("a cut job whose only click has an unclear reply is not called not done", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver, { text: "All right." }],
    eyes: [act("click 1 2"), "waits"],
    freefall: (lines) => lines.map((line) => `${line} (error: no acknowledgement)`),
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.requests.eyes.length === 2);
  await pi.session.prompt("Do something else.", { streamingBehavior: "steer" });
  await running;
  console.log(pi.result());
  console.log(rowOf(pi));
  expect(pi.result()).not.toContain(": not done.");
  expect(rowOf(pi)).not.toContain("not done");
  await pi.session.dispose();
});

test("control: a cut job that only looked is not done", async () => {
  const pi = await startPi({
    choice: EYES,
    chat: [handOver, { text: "All right." }],
    eyes: [look, "waits"],
  });
  const running = pi.session.prompt("Work.");
  await until(() => pi.requests.eyes.length === 2);
  await pi.session.prompt("Do something else.", { streamingBehavior: "steer" });
  await running;
  expect(rowOf(pi)).toContain("not done");
  await pi.session.dispose();
});
