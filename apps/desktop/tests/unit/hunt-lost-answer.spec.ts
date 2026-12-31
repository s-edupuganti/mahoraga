import { expect, test } from "@playwright/test";
import { act, EYES, handOver, look, startPi } from "./hunt-pi";

// Controls: a lost Return, and a lost batch of three clicks, are both kept from running twice.
const CASES = [
  ["the same click", ["click 640 480"], ["click 640 480"]],
  ["the same click in other words", ["click 640 480"], ["double 640 480"]],
  ["the same text", ['type "Dear Sam"'], ['type "Dear Sam"']],
  ["the same shortcut", ["press cmd+shift+d"], ["press cmd+shift+d"]],
  ["the same pair of clicks one by one", ["click 10 20", "click 640 480"], ["click 640 480"]],
  ["control: Return", ["press return"], ["press return"]],
  [
    "control: three clicks",
    ["click 1 2", "click 3 4", "click 5 6"],
    ["click 1 2", "click 3 4", "click 5 6"],
  ],
] as const;

for (const delegated of [false, true]) {
  for (const [what, first, again] of CASES) {
    test(`after a lost answer ${what} does not run again without a question, ${delegated ? "delegated" : "direct"}`, async () => {
      const steps = [look, act(...first), look, act(...again), { text: "Done." }];
      const pi = await startPi({
        ...(delegated
          ? { choice: EYES, chat: [handOver, { text: "Fine." }], eyes: steps }
          : { chat: steps }),
        // Freefall may have done it. Only its answer is gone.
        freefall: () =>
          Promise.reject(new Error('MCP request "tools/call" timed out after 60000 ms')),
        answer: async () => false,
      });
      await pi.session.prompt("Send the message.");
      const sent = pi.steps.filter((step) => step !== "look");
      await pi.session.dispose();
      expect({ sent: sent.length, asked: pi.asked.length > 0 || sent.length === 1 }).toEqual({
        sent: 1,
        asked: true,
      });
    });
  }
}
