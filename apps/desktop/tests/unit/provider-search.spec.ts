import { expect, test } from "@playwright/test";
import type { RuntimeProviderRecord } from "@pi-gui/session-driver/runtime-types";
import { filterProviders } from "../../src/features/settings/settings-utils";

function provider(id: string, name: string): RuntimeProviderRecord {
  return {
    id,
    name,
    hasAuth: false,
    authType: "none",
    authSource: "none",
    oauthSupported: false,
    apiKeySetupSupported: true,
  };
}

const providers = [
  provider("anthropic", "Anthropic"),
  provider("google", "Google"),
  provider("google-vertex", "Google Vertex AI"),
  provider("minimax", "MiniMax"),
  provider("openai", "OpenAI"),
  provider("openai-codex", "OpenAI Codex (legacy)"),
  provider("xai", "xAI"),
];

function found(query: string): string[] {
  return filterProviders(providers, query).map((entry) => entry.id);
}

test("provider search finds a company by the names of its models", () => {
  expect(found("Claude")).toEqual(["anthropic"]);
  expect(found("Gemini")).toEqual(["google"]);
  expect(found("ChatGPT")).toEqual(["openai"]);
  expect(found("GPT")).toEqual(["openai"]);
  expect(found("Grok")).toEqual(["xai"]);
});

test("provider search matches those names while they are being typed, ignoring case and spaces", () => {
  expect(found("  cLaUd ")).toEqual(["anthropic"]);
  expect(found("chat")).toEqual(["openai"]);
});

test("provider search does not match the middle of those names", () => {
  expect(found("mini")).toEqual(["minimax"]);
  expect(found("in")).toEqual(["minimax"]);
  expect(found("llama")).toEqual([]);
});

test("provider search still matches id, name and sign-in type", () => {
  expect(found("google")).toEqual(["google", "google-vertex"]);
  expect(found("codex")).toEqual(["openai-codex"]);
  expect(found("none")).toEqual(providers.map((entry) => entry.id));
  expect(found("")).toEqual(providers.map((entry) => entry.id));
  expect(found("nothing-by-this-name")).toEqual([]);
});
