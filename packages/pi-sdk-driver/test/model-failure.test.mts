import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getOverflowPatterns, isContextOverflow } from "@earendil-works/pi-ai";
import type { ModelFailureReason, SessionDriverEvent } from "@pi-gui/session-driver";
import { modelFailureReason, withoutKeys } from "../dist/model-failure.js";
import { setUp, until } from "./fixtures/scripted-thread.mts";

/**
 * What Pi hands on for each provider: the text its adapter makes of the answer. The words are those
 * that the providers document, or that Pi's own code names.
 */
const SAID: Readonly<Partial<Record<ModelFailureReason, readonly string[]>>> = {
  keyRefused: [
    '401: {"message":"Incorrect API key provided: sk-proj-****. You can find your API key at https://platform.openai.com/account/api-keys.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}',
    "OpenAI API error (401): Invalid Authentication",
    '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_011CSHoEeqs5C35K2UUqR7Fy"}',
    '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
    '{"error":{"code":403,"message":"Your API key was reported as leaked. Please use another API key.","status":"PERMISSION_DENIED"}}',
    'Mistral API error (401): {"detail":"Unauthorized"}',
    '400: {"code":"Client specified an invalid argument","error":"Incorrect API key provided: xa***st."}',
    '401: {"message":"Authentication Fails, Your api key: ****abcd is invalid","type":"authentication_error"}',
    '401: {"message":"No auth credentials found","code":401}',
    '401: {"message":"API key temporarily suspended"}',
    "UnrecognizedClientException: The security token included in the request is invalid.",
  ],
  noKey: ["No API key for provider: openai", "Provider is not configured: openai"],
  signInFailed: [
    "OAuth refresh failed for openai: 400 invalid_grant",
    "Authentication failed for \"openai\". Credentials may have expired or network is unavailable. Run '/login openai' to re-authenticate.",
  ],
  noCredit: [
    '429: {"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}',
    '429: {"message":"Your credit balance is used up.","type":"insufficient_quota","code":"credit_balance_exhausted"}',
    '429: {"message":"The project reached its limit.","code":"project_spend_limit_exceeded"}',
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}',
    '402 {"type":"error","error":{"type":"billing_error","message":"Check your payment details."}}',
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits: …","details":{"error_code":"enforced_spend_limit_reached"}}}',
    '402: {"message":"Insufficient Balance","type":"unknown_error","param":null,"code":"invalid_request_error"}',
    '402: {"message":"This request requires more credits, or fewer max_tokens.","code":402}',
  ],
  limitReached: [
    "You have hit your ChatGPT usage limit (plus plan). Try again in ~93 min.",
    "OpenAI API error (429): subscription_sharing_usage_limit_exceeded\nCheck your ChatGPT usage: https://chatgpt.com",
    '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Please retry in 32.3s.","status":"RESOURCE_EXHAUSTED"}}',
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-02-01."}}',
    '429: {"type":"GoUsageLimitError","message":"Monthly usage limit reached"}',
  ],
  tooManyRequests: [
    '429: {"message":"Rate limit reached for gpt-5.5 in organization org-x on tokens per min (TPM): Limit 30000, Used 30000.","type":"tokens","code":"rate_limit_exceeded"}',
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization’s rate limit."}}',
    '429: {"message":"Slow down","type":"rate_limit_error","code":"slow_down"}',
    "Throttling error: Too many tokens, please wait before trying again.",
    "429 status code (no body)",
  ],
  serverFailed: [
    '500: {"message":"The server had an error while processing your request. Sorry about that!","type":"server_error"}',
    "server_error: An error occurred while processing your request.",
    '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    '{"error":{"code":503,"message":"This model is currently experiencing high demand.","status":"UNAVAILABLE"}}',
    '503: {"message":"The model is currently not available","code":"server_is_overloaded"}',
    "Service unavailable: try later",
    "The engine is temporarily unavailable",
    '503: {"message":"Temporarily out of capacity"}',
    '400: {"message":"The model is temporarily overloaded"}',
    '502: {"message":"Provider returned error","code":502}',
    "520 status code (no body)",
    "Provider finish_reason: network_error",
  ],
  notReached: [
    "Connection error.",
    "Connection error.: other side closed",
    "fetch failed: read ECONNRESET",
    "fetch failed",
    "getaddrinfo ENOTFOUND api.openai.com",
    "connect ECONNREFUSED 127.0.0.1:1234",
    "OAuth refresh failed for openai: fetch failed",
  ],
  timedOut: [
    "Request timed out.",
    '504 {"type":"error","error":{"type":"timeout_error","message":"The request timed out."}}',
    "WebSocket idle timeout after 60000ms",
  ],
  brokeOff: [
    "terminated",
    "Anthropic stream ended before message_stop",
    "Stream ended without finish_reason",
    "OpenAI Responses stream ended before a terminal response event",
    "WebSocket closed 1006",
    "socket hang up",
  ],
  needsRetention: [
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"In order to access this model, your organization or workspace must have data retention enabled."}}',
  ],
  modelMissing: [
    '404: {"message":"The model `gpt-9` does not exist or you do not have access to it.","type":"invalid_request_error","code":"model_not_found"}',
    '404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-nine"}}',
    '{"error":{"code":404,"message":"models/gemini-9 is not found for API version v1beta, or is not supported for generateContent.","status":"NOT_FOUND"}}',
    '403: {"message":"Project `proj_1` does not have access to model `gpt-9`","code":"model_not_found"}',
    '404: {"message":"No endpoints found for some/model.","code":404}',
    '404: {"message":"model \\"llama9\\" not found, try pulling it first"}',
    "The 'gpt-9' model is not supported when using Codex with a ChatGPT account.",
  ],
  tooLarge: [
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 213462 tokens > 200000 maximum"}}',
    '413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
    '400: {"message":"Your input exceeds the context window of this model.","code":"context_length_exceeded"}',
  ],
  declined: [
    "The model refused to complete the request",
    "Provider finish_reason: content_filter",
    "Provider stopped with: SAFETY",
    "Response incomplete: content_filter",
    '403: {"message":"Your chosen model requires moderation and your input was flagged","code":403}',
  ],
  notAllowed: [
    '403: {"message":"Account temporarily disabled"}',
    '403 {"type":"error","error":{"type":"permission_error","message":"Your API key does not have permission to use the specified resource."}}',
    '403: {"message":"Country, region, or territory not supported","code":"unsupported_country_region_territory"}',
  ],
  unknown: [
    "Run failed",
    "An unknown error occurred",
    "404 status code (no body)",
    '400: {"message":"Invalid value: \'x\'.","type":"invalid_request_error"}',
    '422: {"detail":"The request took too long to validate"}',
  ],
};

for (const [reason, said] of Object.entries(SAID))
  await test(`what providers say is read as ${reason}`, () => {
    for (const each of said) assert.equal(modelFailureReason(each), reason, each);
  });

await test("whatever Pi takes for too long is too large here as well", () => {
  const examples = [
    "prompt is too long: 213462 tokens > 200000 maximum",
    "Prompt exceeds max length",
    "Input is too long for requested model.",
    "Your input exceeds the context window of this model",
    "Requested token count exceeds the model's maximum context length of 131072 tokens",
    "Input length (265330) exceeds model's maximum context length (262144).",
    "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens",
    "Please reduce the length of the messages or completion",
    "This endpoint's maximum context length is 9 tokens. However, you requested about 10 tokens",
    "Input length 10 exceeds the maximum allowed input length of 9 tokens.",
    "The input (10 tokens) is longer than the model's context length (9 tokens).",
    "prompt token count of 10 exceeds the limit of 9",
    "the request exceeds the available context size, try increasing it",
    "tokens to keep from the initial prompt is greater than the context length",
    "invalid params, context window exceeds limit",
    "Your request exceeded model token limit: 9 (requested: 10)",
    "Prompt contains 10 tokens, too large for model with 9 maximum context length",
    "Prompt has 10 tokens, but the configured context size is 9 tokens",
    "Provider finish_reason: model_context_window_exceeded",
    "prompt too long; exceeded max context length by 3 tokens",
    "Range of input length should be [1, 9]",
    "context_length_exceeded",
    "too many tokens",
    "token limit exceeded",
    "decoded body exceeds 9 bytes",
    "Context window exceeded for this request",
    "413 status code (no body)",
    '413: {"error":{"type":"request_too_large"}}',
  ];
  const isOverflow = (errorMessage: string) =>
    isContextOverflow({ stopReason: "error", errorMessage } as Parameters<
      typeof isContextOverflow
    >[0]);
  for (const each of examples) {
    assert.ok(isOverflow(each), `Pi does not say so: ${each}`);
    assert.equal(modelFailureReason(each), "tooLarge", each);
  }
  // A new kind of words in Pi needs an example here.
  for (const pattern of getOverflowPatterns())
    assert.ok(
      examples.some((each) => pattern.test(each)),
      String(pattern),
    );
});

await test("a model that refused tells so by how its reply ended, in whatever words", () => {
  assert.equal(modelFailureReason("This touches on something else.", "refusal"), "declined");
  assert.equal(modelFailureReason("This touches on something else."), "unknown");
});

await test("no key is left in what came back, and the rest is", () => {
  const key = "sk-proj-abcDEF123456ghiJKL";
  for (const said of [
    `Incorrect API key provided: ${key}. You can find your key.`,
    `Incorrect API key provided: sk-proj-****hJKL. You can find your key.`,
    `Your api key: my-own-secret is invalid`,
    `{"headers":{"authorization":"Bearer my-own-secret"}}`,
    `{"headers":{"x-api-key":"my-own-secret"}}`,
    `GET https://models.test/v1?key=my-own-secret&alt=sse failed`,
    `GET https://me:my-own-secret@models.test/v1 failed`,
    `Received API Key = my-own-secret, Key Hash (Token) = my-own-secret`,
    `bad token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlcnJvciJ9.sig-my-own-secret`,
    `AIzaSyA-my-own-secret was refused`,
  ]) {
    const shown = withoutKeys(said);
    assert.doesNotMatch(shown, /my-own-secret|sk-proj|hJKL/, shown);
    assert.match(shown, /•••/);
  }
  for (const said of Object.values(SAID).flat())
    if (!/sk-proj|api key(?: provided)?: /i.test(said)) assert.equal(withoutKeys(said), said);
});

await test("no secret is left in the fields that providers and sign-ins use, however they are spelled", () => {
  const names = [
    "api_key",
    "apiKey",
    "apikey",
    "API_KEY",
    "OPENAI_API_KEY",
    "openaiApiKey",
    "x-api-key",
    "x-goog-api-key",
    "api-key",
    "Ocp-Apim-Subscription-Key",
    "key",
    "secretKey",
    "secret_key",
    "aws_secret_access_key",
    "secretAccessKey",
    "private_key",
    "privateKey",
    "access_token",
    "accessToken",
    "access-token",
    "refresh_token",
    "refreshToken",
    "REFRESH_TOKEN",
    "refresh-token",
    "id_token",
    "idToken",
    "auth_token",
    "authToken",
    "session_token",
    "sessionToken",
    "X-Amz-Security-Token",
    "bearerToken",
    "token",
    "client_secret",
    "clientSecret",
    "secret",
    "password",
    "passwd",
    "authorization",
    "Proxy-Authorization",
    "credential",
    "credentials",
    "cookie",
    "Set-Cookie",
    "signature",
    "X-Amz-Signature",
    "jwt",
  ];
  const secret = "my-own-secret/+==";
  const quoted = (text: string) => JSON.stringify(text).slice(1, -1);
  for (const name of names)
    for (const said of [
      `401: {"${name}":"${secret}","type":"kept"}`,
      `401: {"${name}" : "${secret}", "type": "kept"}`,
      `401: {"${name}":"two words, my-own-secret; \\" my-own-secret","type":"kept"}`,
      `401: {"${name}":"Basic ${secret}","type":"kept"}`,
      `401: {"${name}":["${secret}","${secret}"],"type":"kept"}`,
      `401: {'${name}': '${secret}', 'type': 'kept'}`,
      // OpenRouter hands on what it got from another provider as text in its own answer.
      `502: {"raw":"${quoted(`{"${name}":"${secret}","type":"kept"}`)}"}`,
      `502: {"raw":"${quoted(quoted(`{"${name}":"${secret}","type":"kept"}`))}"}`,
      `401 kept ${name}: ${secret}`,
      `401 kept ${name}=${secret}`,
      `GET https://models.test/v1?type=kept&${name}=${encodeURIComponent(secret)} failed`,
      `401 kept ${name}: Basic ${secret}`,
      // What came back can be cut off.
      `401: {"type":"kept","${name}":"${secret} my-own-secret`,
    ]) {
      const shown = withoutKeys(said);
      assert.doesNotMatch(shown, /my-own-secret/, `${said}\n${shown}`);
      assert.match(shown, /kept/, `${said}\n${shown}`);
      assert.match(shown, /•••/);
    }
});

await test("words that only look like the name of a secret are left", () => {
  for (const said of [
    '400: {"message":"max_tokens: 9 is too large","param":"max_tokens","total_tokens":4096}',
    '401: {"code":"invalid_api_key","token_type":"bearer","expires_in":3600}',
    "Requested tokens: 5000, limit: 4000",
    "Unexpected token < in JSON at position 0",
    '{"error":{"author":"someone","keyword":"something"}}',
  ])
    assert.equal(withoutKeys(said), said);
});

const REFUSED = '401: {"message":"Incorrect API key provided: sk-proj-abcDEF123456."}';
const failing = (message: string) => async () => {
  throw new Error(message);
};

await test("a failure is told with its reason and without the key, live and from the file", async (t) => {
  const { send, ref, hear, whenAsked, restart, driver, file } = await setUp(t);
  const events: SessionDriverEvent[] = [];
  hear((event) => void events.push(event));
  assert.equal(await send("First"), "sent");
  whenAsked(failing(REFUSED));
  assert.equal(await send("Second"), "sent");
  await until(() => events.some(({ type }) => type === "runFailed"));
  const message = '401: {"message":"Incorrect API key provided: •••."}';
  const failure = { reason: "keyRefused", provider: "sent-test" };
  const failed = events.find((event) => event.type === "runFailed");
  assert.deepEqual(failed?.error, { message, code: "ERROR", modelFailure: failure });

  const shown = async () =>
    (await driver().getTranscript(ref)).map((item) =>
      item.kind === "message" ? item.text : { ...item, id: "", createdAt: "" },
    );
  const expected = [
    "First",
    "Answer 1",
    "Second",
    { kind: "failure", id: "", createdAt: "", message, ...failure },
  ];
  assert.deepEqual(await shown(), expected);
  await restart();
  assert.deepEqual(await shown(), expected);
  // Pi's file is its own, and is left as it is.
  assert.match(await readFile(await file(), "utf8"), /sk-proj-abcDEF123456/);
});

await test("no secret from a provider's fields is shown, live, in the history or after a restart", async (t) => {
  const { send, ref, hear, whenAsked, restart, driver } = await setUp(t);
  const told: SessionDriverEvent[] = [];
  hear((event) => void told.push(event));
  const secrets = /made-up-(?:key|access|refresh)/;
  whenAsked(
    failing(
      '401: {"apiKey":"made-up-key","access_token":"made-up-access","refreshToken":"made-up-refresh"}',
    ),
  );
  assert.equal(await send("First"), "sent");
  await until(() => told.some(({ type }) => type === "runFailed"));
  const message = '401: {"apiKey":"•••","access_token":"•••","refreshToken":"•••"}';
  const shown = async () => {
    const [transcript, tree, list] = [
      await driver().getTranscript(ref),
      await driver().getSessionTree(ref),
      await driver().listSessions(),
    ];
    const failure = transcript.at(-1);
    assert.equal(failure?.kind === "failure" && failure.message, message);
    assert.doesNotMatch(JSON.stringify([transcript, tree, list]), secrets);
  };
  await shown();
  await restart();
  await shown();
  assert.doesNotMatch(JSON.stringify(await driver().openSession(ref)), secrets);
  assert.doesNotMatch(JSON.stringify(told), secrets);
});

await test("while Pi asks again by itself this is told, and only the last try is a failure", async (t) => {
  const { send, ref, hear, session, whenAsked, driver, asked } = await setUp(t);
  session().settingsManager.applyOverrides({ retry: { maxRetries: 2, baseDelayMs: 1 } });
  const told: string[] = [];
  hear((event) => {
    if (event.type === "runRetrying" || event.type === "runFailed")
      told.push(`${event.type} ${event.error.modelFailure?.reason}`);
  });
  whenAsked(failing("Connection error."));
  assert.equal(await send("First"), "sent");
  await until(() => told.length === 3);
  assert.deepEqual(told, [
    "runRetrying notReached",
    "runRetrying notReached",
    "runFailed notReached",
  ]);
  assert.equal(asked.length, 3);
  assert.deepEqual(
    (await driver().getTranscript(ref)).map(({ kind }) => kind),
    ["message", "failure"],
  );
});

await test("an error of this app is not blamed on the model", async (t) => {
  const { send, ref, hear, whenAsked, driver } = await setUp(t);
  const events: SessionDriverEvent[] = [];
  hear((event) => void events.push(event));
  whenAsked(failing("ENOSPC: no space left on device, write, token=made-up-secret"));
  await send("First");
  await until(() => events.some(({ type }) => type === "runFailed"));
  const failed = events.find((event) => event.type === "runFailed");
  assert.equal(failed?.error.modelFailure, undefined);
  assert.equal(failed?.error.message, "ENOSPC: no space left on device, write, token=•••");
  assert.deepEqual(
    (await driver().getTranscript(ref)).map(({ kind }) => kind),
    ["message"],
  );
});
