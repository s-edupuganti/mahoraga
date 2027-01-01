import { readFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  desktopShortcut,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  type DesktopHarness,
} from "../helpers/electron-app";

const PORT = 1455;
const HOST = process.env.PI_OAUTH_CALLBACK_HOST || "127.0.0.1";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const MODELS_URL = "https://api.openai.com/v1/models";
const SCREENSHOT = resolve(__dirname, "../../../../.artifacts/mahoraga/sign-in-waiting.png");

type Reply = { readonly status: number; readonly body: unknown };
type MainGlobals = { openedUrls: string[]; fetchedUrls: string[]; testFetch: typeof fetch };

function portIsFree(): Promise<boolean> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolvePort(false);
      else reject(error);
    });
    server.listen(PORT, HOST, () => server.close(() => resolvePort(true)));
  });
}

function returnFromBrowser(params: Record<string, string>): Promise<number | undefined> {
  const path = `/auth/callback?${new URLSearchParams(params).toString()}`;
  return new Promise((resolveStatus, reject) => {
    get({ host: HOST, port: PORT, path, agent: false }, (response) => {
      response.resume();
      response.once("end", () => resolveStatus(response.statusCode));
    }).once("error", reject);
  });
}

/** Records browser links instead of opening them, and answers every web request in the app. */
async function keepOffline(harness: DesktopHarness, replies: Record<string, Reply>) {
  await harness.electronApp.evaluate(({ shell }, answers) => {
    const globals = globalThis as unknown as MainGlobals;
    globals.openedUrls = [];
    globals.fetchedUrls = [];
    shell.openExternal = async (url: string) => {
      globals.openedUrls.push(url);
    };
    globals.testFetch = async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      globals.fetchedUrls.push(url);
      const reply = answers[url];
      if (!reply) throw new Error(`This test does not allow a request to ${url}`);
      return Response.json(reply.body, { status: reply.status });
    };
    globalThis.fetch = globals.testFetch;
  }, replies);
}

async function openedUrl(harness: DesktopHarness): Promise<URL> {
  const urls = () =>
    harness.electronApp.evaluate(() => (globalThis as unknown as MainGlobals).openedUrls);
  await expect.poll(async () => (await urls()).length).toBe(1);
  return new URL((await urls())[0] ?? "");
}

async function expectStillOffline(harness: DesktopHarness) {
  expect(
    await harness.electronApp.evaluate(
      () => globalThis.fetch === (globalThis as unknown as MainGlobals).testFetch,
    ),
  ).toBe(true);
}

async function launch(name: string, setup: boolean, replies: Record<string, Reply>) {
  const userDataDir = await makeUserDataDir();
  const agentDir = join(userDataDir, "agent");
  const workspace = await makeWorkspace(name);
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });
  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspace],
    scrubProviderEnv: true,
    testMode: "background",
    ...(setup ? { envOverrides: { MAHORAGA_SETUP: "1" } } : {}),
  });
  const window = await harness.firstWindow();
  await keepOffline(harness, replies);
  return { agentDir, harness, window };
}

async function openSignIn(harness: DesktopHarness, start: () => Promise<void>): Promise<Page> {
  const opened = harness.electronApp.waitForEvent("window");
  await start();
  const waiting = await opened;
  await expect(
    waiting.getByRole("heading", { name: "Finish signing in using your browser" }),
  ).toBeVisible();
  return waiting;
}

async function cancelSignIn(waiting: Page): Promise<void> {
  const closed = waiting.waitForEvent("close");
  await waiting
    .getByRole("button", { name: "Cancel sign-in" })
    .click()
    .catch((error: unknown) => {
      if (!waiting.isClosed()) throw error;
    });
  await closed;
}

async function openProviderSettings(window: Page, search: string) {
  await window.keyboard.press(desktopShortcut(","));
  await window.getByRole("button", { name: "Providers", exact: true }).click();
  await window.getByLabel("Search providers").fill(search);
  return window.getByTestId("settings-available-providers");
}

test.describe("signing in with ChatGPT", () => {
  test.beforeEach(async () => {
    test.skip(!(await portIsFree()), `Port ${PORT} is in use, probably by the Codex CLI`);
  });

  test("setup waits for the browser until it comes back", async () => {
    const { agentDir, harness, window } = await launch("sign-in-setup", true, {
      [TOKEN_URL]: {
        status: 200,
        body: {
          access_token: "test-access",
          refresh_token: "test-refresh",
          id_token: "test-id",
          expires_in: 3600,
          scope: "openid chatgpt.tokens.use.direct",
        },
      },
      [MODELS_URL]: {
        status: 200,
        body: {
          models: [
            { slug: "gpt-5.6-sol", visibility: "list" },
            { slug: "gpt-6-astra", visibility: "list" },
          ],
        },
      },
    });
    const dialogs: string[] = [];
    window.on("dialog", (dialog) => {
      dialogs.push(dialog.message());
      dialog.dismiss().catch(() => undefined);
    });
    try {
      const setup = window.getByTestId("setup");
      await setup.getByLabel("Provider").selectOption("openai");
      const waiting = await openSignIn(harness, () =>
        setup.getByRole("button", { name: /^Sign in to/ }).click(),
      );
      const url = await openedUrl(harness);
      expect(url.searchParams.get("agent_name_hint")).toBe("Mahoraga");

      const address = waiting.getByLabel("If the browser ends on a page that cannot load");
      await expect(address).toBeVisible();
      await waiting.screenshot({ path: SCREENSHOT });

      await waiting.getByRole("button", { name: "Submit" }).click();
      await expect(waiting.getByRole("status")).toContainText("Nothing is pasted yet");
      await address.press("Enter");
      await address.press("Escape");
      await harness.electronApp.evaluate(({ BrowserWindow }) => {
        for (const each of BrowserWindow.getAllWindows()) {
          if (each.getParentWindow()) each.close();
        }
      });
      expect(await returnFromBrowser({ code: "x", state: "an-older-attempt" })).toBe(400);
      expect(waiting.isClosed()).toBe(false);

      await expectStillOffline(harness);
      const closed = waiting.waitForEvent("close");
      const state = url.searchParams.get("state") ?? "";
      const clientId = "6f1d5a0e-7a57-4c4e-9a55-0b8f3a1f2c3d";
      expect(await returnFromBrowser({ code: "x", state, client_id: clientId })).toBe(200);
      await closed;
      await expect(setup.getByText(/^Connected\. New chats use .+\./)).toBeVisible();
      await expect(setup.getByText("Connected. New chats use GPT-6 Astra.")).toBeVisible();
      expect(JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8"))).toMatchObject({
        openai: { type: "oauth", access: "test-access" },
      });
      expect(dialogs).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test("cancelling frees the port, and a wrong address says why it failed", async () => {
    const { harness, window } = await launch("sign-in-cancel", true, {});
    try {
      const setup = window.getByTestId("setup");
      // The step for the screen can have something to say of its own.
      const said = setup.locator("form").getByRole("alert");
      await setup.getByLabel("Provider").selectOption("openai");
      const signIn = () => setup.getByRole("button", { name: /^Sign in to/ }).click();
      await cancelSignIn(await openSignIn(harness, signIn));
      await expect(said).toHaveText("Login cancelled");
      await expect.poll(portIsFree).toBe(true);

      const waiting = await openSignIn(harness, signIn);
      const closed = waiting.waitForEvent("close");
      await waiting
        .getByLabel("If the browser ends on a page that cannot load")
        .fill(`http://127.0.0.1:${PORT}/auth/callback?code=x&state=an-older-attempt`);
      await waiting
        .getByRole("button", { name: "Submit" })
        .click()
        .catch((error: unknown) => {
          if (!waiting.isClosed()) throw error;
        });
      await closed;
      await expect(said).toHaveText("OAuth state mismatch");
    } finally {
      await harness.close();
    }
  });

  test("Settings shows what OpenAI answered, and quitting ends a waiting sign-in", async () => {
    const { harness, window } = await launch("sign-in-settings", false, {
      [TOKEN_URL]: { status: 400, body: { error: "invalid_grant" } },
    });
    try {
      const providers = await openProviderSettings(window, "openai");
      const row = providers.locator(".settings-row", {
        has: window.locator(".settings-row__title", { hasText: /^OpenAI$/ }),
      });
      const signIn = () => row.getByRole("button", { name: "Login" }).click();
      const waiting = await openSignIn(harness, signIn);
      const state = (await openedUrl(harness)).searchParams.get("state") ?? "";
      await expectStillOffline(harness);
      const closed = waiting.waitForEvent("close");
      await returnFromBrowser({ code: "x", state, client_id: "issued-client" });
      await closed;
      await expect(row.getByRole("alert")).toHaveText(
        'OpenAI OAuth token request failed (400): {"error":"invalid_grant"}',
      );
      await openSignIn(harness, signIn);
      await expect(row.getByRole("alert")).toHaveCount(0);
    } finally {
      await harness.close();
    }
  });
});

test("a sign-in with a code to type keeps the code on screen", async () => {
  const { harness, window } = await launch("sign-in-code", false, {
    "https://auth.x.ai/oauth2/device/code": {
      status: 200,
      body: {
        device_code: "device",
        user_code: "ABCD-1234",
        verification_uri: "https://example.invalid/device",
        expires_in: 900,
      },
    },
  });
  try {
    const providers = await openProviderSettings(window, "xai");
    const waiting = await openSignIn(harness, () =>
      providers.getByRole("button", { name: "Login" }).click(),
    );
    await expect(waiting.getByText("Enter code: ABCD-1234")).toBeVisible();
    await expect(waiting.getByRole("textbox")).toHaveCount(0);
    expect((await openedUrl(harness)).href).toBe("https://example.invalid/device");
    await cancelSignIn(waiting);
    await expect(providers.getByRole("alert")).toHaveText("Login cancelled");
  } finally {
    await harness.close();
  }
});
