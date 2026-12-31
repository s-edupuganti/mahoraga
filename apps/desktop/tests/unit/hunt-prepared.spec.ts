import { expect, test } from "@playwright/test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { startPi, until, type Call } from "./hunt-pi";

/** Records commands and runs none: nothing on this Mac is clicked, sent or deleted. */
function inertTools(ran: string[]): ExtensionFactory {
  return (api) => {
    for (const [name, key] of [
      ["bash", "command"],
      ["write", "path"],
    ] as const)
      api.registerTool({
        name,
        label: name,
        description: name,
        parameters: { type: "object", properties: {} } as never,
        execute: async (_id, input) => {
          ran.push(String((input as unknown as Record<string, unknown>)[key]));
          return { content: [{ type: "text", text: "ok" }], details: {} };
        },
      });
  };
}

const push: Call = { tool: "bash", args: { command: "git push" } };

/** One reply with a step that is allowed at once and one that asks. The question stays open. */
async function askBeside(first: Call) {
  const ran: string[] = [];
  let answer!: (yes: boolean) => void;
  const answered = new Promise<boolean>((resolve) => (answer = resolve));
  const pi = await startPi({
    chat: [{ calls: [first, push] }, { text: "Done." }],
    extra: [inertTools(ran)],
    level: "drive",
    answer: (_message, signal) =>
      Promise.race([
        answered,
        new Promise<boolean>((resolve) => signal?.addEventListener("abort", () => resolve(false))),
      ]),
  });
  const running = pi.session.prompt("Go on.");
  await until(() => pi.asked.length === 1);
  expect(ran).toEqual([]);
  return { pi, ran, answer, running };
}

for (const [what, first] of [
  ["a shell click", { tool: "bash", args: { command: "cliclick c:10,20" } }],
  ["a changed file", { tool: "write", args: { path: "notes.txt", content: "x" } }],
] as const) {
  test(`lowering the level to Talk while a question is open also holds ${what} from the same reply`, async () => {
    const { pi, ran, answer, running } = await askBeside(first);
    pi.state.level = "talk";
    answer(false);
    await running;
    expect(ran).toEqual([]);
    await pi.session.dispose();
  });
}

test("a correction while a question is open also holds a shell click from the same reply", async () => {
  const { pi, ran, answer, running } = await askBeside({
    tool: "bash",
    args: { command: "cliclick c:10,20" },
  });
  await pi.session.prompt("Stop, do not click there.", { streamingBehavior: "steer" });
  answer(false);
  await running;
  expect(ran).toEqual([]);
  await pi.session.dispose();
});

test("control: Stop while a question is open holds the shell click", async () => {
  const { pi, ran, running } = await askBeside({
    tool: "bash",
    args: { command: "cliclick c:10,20" },
  });
  await pi.session.abort();
  await running;
  expect(ran).toEqual([]);
  await pi.session.dispose();
});
