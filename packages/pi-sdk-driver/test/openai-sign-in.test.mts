import test, { afterEach, beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, get, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RuntimeLoginAuthInfo,
  RuntimeLoginManualCodePrompt,
} from "@pi-gui/session-driver/runtime-types";
import { RuntimeSupervisor } from "../dist/runtime-supervisor.js";

const PORT = 1455;
const HOST = process.env.PI_OAUTH_CALLBACK_HOST || "127.0.0.1";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const CLIENT_ID = "6f1d5a0e-7a57-4c4e-9a55-0b8f3a1f2c3d";
const APP_NAME = "Test App";

const realFetch = globalThis.fetch;
let requested: string[] = [];
let tokenResponse: () => Response;

beforeEach(() => {
  requested = [];
  tokenResponse = () =>
    Response.json({
      access_token: "test-access",
      refresh_token: "test-refresh",
      id_token: "test-id",
      expires_in: 3600,
      scope: "openid chatgpt.tokens.use.direct",
    });
  globalThis.fetch = async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    requested.push(url);
    if (url === TOKEN_URL) return tokenResponse();
    throw new Error(`This test does not allow a request to ${url}`);
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

function holdPort(): Promise<Server | undefined> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(undefined);
      else reject(error);
    });
    server.listen(PORT, HOST, () => resolve(server));
  });
}

async function portIsFree(): Promise<boolean> {
  const server = await holdPort();
  if (!server) return false;
  await new Promise((resolve) => server.close(resolve));
  return true;
}

async function skipWhenPortIsBusy(t: TestContext): Promise<boolean> {
  if (await portIsFree()) return false;
  t.skip(`Port ${PORT} is in use on this machine, probably by the Codex CLI`);
  return true;
}

function openInBrowser(url: URL): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    get({ host: HOST, port: PORT, path: url.pathname + url.search, agent: false }, (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    }).once("error", reject);
  });
}

function callbackUrl(state: string): URL {
  const url = new URL(`http://127.0.0.1:${PORT}/auth/callback`);
  url.search = new URLSearchParams({ code: "x", state, client_id: CLIENT_ID }).toString();
  return url;
}

interface WaitingPrompt {
  readonly prompt: RuntimeLoginManualCodePrompt;
  readonly paste: (text: string) => void;
}

async function startSignIn(providerId: string) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-openai-sign-in-"));
  const agentDir = join(root, "agent");
  const workspacePath = join(root, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }));
  const supervisor = new RuntimeSupervisor({ agentDir, agentName: APP_NAME });
  const cancel = new AbortController();
  let login = Promise.resolve();
  const [info, waiting] = await new Promise<[RuntimeLoginAuthInfo, WaitingPrompt]>(
    (started, failed) => {
      let info: RuntimeLoginAuthInfo;
      login = supervisor
        .login({ workspaceId: "workspace", path: workspacePath }, providerId, {
          signal: cancel.signal,
          onAuth: (shown) => {
            info = shown;
          },
          onPrompt: async (prompt) => {
            throw new Error(`Unexpected prompt: ${prompt.message}`);
          },
          onManualCodeInput: (prompt) =>
            new Promise<string>((paste, reject) => {
              prompt.signal?.addEventListener("abort", () => reject(new Error("Window closed")));
              started([info, { prompt, paste }]);
            }),
        })
        .then(() => undefined);
      login.catch(failed);
    },
  );
  return {
    login,
    cancel,
    info,
    url: new URL(info.url),
    ...waiting,
    savedCredentials: async () =>
      JSON.parse(await readFile(join(agentDir, "auth.json"), "utf8")) as Record<string, unknown>,
  };
}

await test("signing in with ChatGPT carries the app's name and ends when the browser returns", async (t) => {
  if (await skipWhenPortIsBusy(t)) return;
  const signIn = await startSignIn("openai");
  assert.equal(signIn.url.searchParams.get("agent_name_hint"), APP_NAME);
  assert.equal(signIn.prompt.signal?.aborted, false);
  assert.equal(signIn.info.signal?.aborted, false);

  const state = signIn.url.searchParams.get("state") ?? "";
  assert.equal(await openInBrowser(callbackUrl(state)), 200);
  await signIn.login;

  assert.equal(signIn.prompt.signal?.aborted, true);
  assert.equal(signIn.info.signal?.aborted, true);
  assert.ok(requested.includes(TOKEN_URL));
  assert.partialDeepStrictEqual(await signIn.savedCredentials(), {
    openai: { type: "oauth", access: "test-access", clientId: CLIENT_ID },
  });
  assert.ok(await portIsFree());
});

await test("a pasted address finishes the sign-in when the browser cannot return", async (t) => {
  if (await skipWhenPortIsBusy(t)) return;
  const signIn = await startSignIn("openai");
  signIn.paste(callbackUrl(signIn.url.searchParams.get("state") ?? "").toString());
  await signIn.login;
  assert.partialDeepStrictEqual(await signIn.savedCredentials(), { openai: { type: "oauth" } });
});

await test("a refused token exchange says what OpenAI answered", async (t) => {
  if (await skipWhenPortIsBusy(t)) return;
  tokenResponse = () => new Response("invalid_grant", { status: 400 });
  const signIn = await startSignIn("openai");
  await openInBrowser(callbackUrl(signIn.url.searchParams.get("state") ?? ""));
  await assert.rejects(signIn.login, {
    message: "OpenAI OAuth token request failed (400): invalid_grant",
  });
  assert.equal(signIn.prompt.signal?.aborted, true);
  assert.deepEqual(await signIn.savedCredentials(), {});
});

await test("an address from an earlier attempt is refused by name", async (t) => {
  if (await skipWhenPortIsBusy(t)) return;
  const signIn = await startSignIn("openai");
  signIn.paste(callbackUrl("state-from-an-earlier-attempt").toString());
  await assert.rejects(signIn.login, { message: "OAuth state mismatch" });
});

await test("cancelling ends the sign-in and frees the port", async (t) => {
  if (await skipWhenPortIsBusy(t)) return;
  const signIn = await startSignIn("openai");
  signIn.cancel.abort(new Error("Login cancelled"));
  await assert.rejects(signIn.login, { message: "Login cancelled" });
  assert.equal(signIn.prompt.signal?.aborted, true);
  assert.ok(await portIsFree());
});

await test("a busy port is named in the error", async (t) => {
  const holder = await holdPort();
  if (!holder) {
    t.skip(`Port ${PORT} is in use on this machine, probably by the Codex CLI`);
    return;
  }
  try {
    await assert.rejects(startSignIn("openai"), /^Error: Port 1455 is in use/);
  } finally {
    await new Promise((resolve) => holder.close(resolve));
  }
});

await test("the older Codex sign-in carries the app's name too", async (t) => {
  if (await skipWhenPortIsBusy(t)) return;
  const signIn = await startSignIn("openai-codex");
  assert.equal(signIn.url.searchParams.get("originator"), APP_NAME);
  signIn.cancel.abort(new Error("Login cancelled"));
  await assert.rejects(signIn.login, { message: "Login cancelled" });
  assert.equal(signIn.prompt.signal?.aborted, true);
  assert.equal(signIn.info.signal?.aborted, true);
});
