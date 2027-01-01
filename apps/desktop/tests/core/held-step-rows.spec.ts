import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { levelTooLowReason, userSaidNoReason } from "../../contracts/held-step";
import { createNamedThread } from "../helpers/electron-app";
import { scriptedApp } from "../helpers/scripted-app";
import type { ScriptedChatRequest, ScriptedReply } from "../helpers/scripted-openai-server";

const ARTIFACTS = resolve(__dirname, "../../../../.artifacts/held-step-rows");
const FAILING_ASK = "Show the missing notes.";
const DELETE_ASK = "Delete the old notes.";
const TALK_ASK = "Make a new file.";
const COMMANDS: Readonly<Record<string, string>> = {
  [FAILING_ASK]: "cat missing.txt",
  [DELETE_ASK]: "rm old-notes.txt",
  [TALK_ASK]: "touch new.txt",
};

function scriptAgent({ messages }: ScriptedChatRequest): ScriptedReply {
  const last = messages.at(-1);
  const asked =
    messages
      .filter(({ role }) => role === "user")
      .at(-1)
      ?.content.trim() ?? "";
  if (last?.role === "tool") return { text: `Finished: ${asked}` };
  const command = COMMANDS[asked];
  return command ? { tool: "bash", args: { command } } : { text: "Thread title" };
}

const colours = (row: Locator) =>
  row.evaluate((element) => {
    const colour = (selector: string) => {
      const found = element.querySelector(selector);
      return found && getComputedStyle(found).color;
    };
    return [colour(".timeline-tool__glyph"), colour(".timeline-tool__label")];
  });

test("a no and a refusal by the level are not shown as failures", async () => {
  const { workspace, server, launch } = await scriptedApp("held-step-rows", scriptAgent);
  await writeFile(join(workspace, "old-notes.txt"), "old\n");
  const harness = await launch();
  try {
    const window = await harness.firstWindow();
    await createNamedThread(window, "Held steps");
    await window.evaluate(() => globalThis.window.piApp!.setPermissionLevel("look"));
    const transcript = window.getByTestId("transcript");
    const rows = transcript.locator(".timeline-tool");
    const send = async (text: string) => {
      await window.getByTestId("composer").fill(text);
      await window.getByTestId("composer").press("Enter");
    };
    const modelRead = () =>
      server.requests.flatMap(({ messages }) =>
        messages.filter(({ role }) => role === "tool").map(({ content }) => content),
      );
    const expectHeld = async (row: Locator, label: string) => {
      await expect
        .soft(row.locator(".timeline-tool__meta-inline"))
        .toHaveText(`shellbash · ${label}`);
      await expect.soft(row).toHaveClass(/timeline-tool--held/);
      await expect.soft(row).not.toHaveClass(/timeline-tool--error/);
      await expect.soft(row.locator(".timeline-tool__status-pip")).toHaveCount(0);
      await expect.soft(row.locator(".timeline-tool__detail")).toHaveCount(0);
      await expect.soft(row).not.toContainText("Do not try another way");
      expect.soft(await colours(row)).not.toEqual(await colours(rows.nth(0)));
    };

    await test.step("a step that really failed is red and says failed", async () => {
      await send(FAILING_ASK);
      await expect(transcript).toContainText(`Finished: ${FAILING_ASK}`);
      await expect(rows.nth(0)).toHaveClass(/timeline-tool--error/);
      await expect(rows.nth(0)).toContainText("bash · failed");
      await expect(rows.nth(0).locator(".timeline-tool__status-pip")).toHaveCount(1);
      await expect(rows.nth(0).locator(".timeline-tool__detail")).toContainText("No such file");
    });

    await test.step("a no is the person's own answer", async () => {
      await send(DELETE_ASK);
      await window.getByTestId("extension-dialog-cancel").click();
      await expect(transcript).toContainText(`Finished: ${DELETE_ASK}`);
      expect(existsSync(join(workspace, "old-notes.txt"))).toBe(true);
      await expectHeld(rows.nth(1), "You said no");
      expect(modelRead()).toContain(userSaidNoReason("shell"));
      await window.screenshot({ path: join(ARTIFACTS, "said-no.png") });
    });

    await test.step("a refusal by the level names the level", async () => {
      await window.evaluate(() => globalThis.window.piApp!.setPermissionLevel("talk"));
      await send(TALK_ASK);
      await expect(transcript).toContainText(`Finished: ${TALK_ASK}`);
      expect(existsSync(join(workspace, "new.txt"))).toBe(false);
      await expectHeld(rows.nth(2), "Not allowed at Talk");
      expect(modelRead()).toContain(levelTooLowReason("shell", "write", "talk"));
      await window.screenshot({ path: join(ARTIFACTS, "not-allowed.png") });
    });
  } finally {
    await harness.close();
    await server.close();
  }
});
