import { expect, test } from "@playwright/test";
import type {
  RuntimeCommandRecord,
  RuntimeExtensionRecord,
  RuntimeProviderRecord,
} from "@pi-gui/session-driver/runtime-types";
import {
  buildProviderOptions,
  buildSlashCommandSections,
} from "../../src/features/conversation/composer-commands";
import {
  extensionGroupLabel,
  extensionScopeLabel,
  PI_ADDONS_LABEL,
} from "../../src/features/extensions/extension-display";
import { en } from "../../src/i18n/messages/en";
import { zhCN } from "../../src/i18n/messages/zh-CN";

const demoCommand: RuntimeCommandRecord = {
  name: "demo",
  source: "extension",
  description: "Run demo",
  sourceInfo: {
    path: "/tmp/demo.ts",
    source: "extension:demo",
    scope: "project",
    origin: "top-level",
  },
};

const builtinAddon: RuntimeExtensionRecord = {
  path: "builtin:mcp",
  displayName: "MCP servers",
  enabled: true,
  tools: [],
  commands: [],
  flags: [],
  shortcuts: [],
  diagnostics: [],
  sourceInfo: {
    path: "builtin:mcp",
    source: "builtin",
    scope: "user",
    origin: "top-level",
  },
};

function provider(overrides: Partial<RuntimeProviderRecord>): RuntimeProviderRecord {
  return {
    id: "openai",
    name: "OpenAI",
    hasAuth: false,
    authSource: "none",
    oauthSupported: false,
    apiKeySetupSupported: false,
    ...overrides,
  };
}

test("slash menu section headings and provider descriptions use plain words", () => {
  const sections = buildSlashCommandSections("/", undefined, [demoCommand]);
  expect(sections.map((section) => section.title)).toEqual(["Commands", "App actions"]);

  const options = buildProviderOptions([
    provider({ id: "signed-in", name: "Alpha", hasAuth: true, authSource: "oauth" }),
    provider({ id: "sign-in-available", name: "Beta", oauthSupported: true }),
  ]);
  expect(options.map((option) => option.description)).toEqual(["Signed in", "Sign-in available"]);
});

test("built-in add-ons use the Built in label", () => {
  expect(PI_ADDONS_LABEL).toBe("Built in");
  expect(extensionScopeLabel(builtinAddon)).toBe("Built in");
  expect(extensionGroupLabel(builtinAddon)).toBe("Built in");
});

test("provider settings copy avoids OAuth and manage auth in English and Chinese", () => {
  const keys = [
    "ui.signInWithOAuthOrSaveAnAPIKeyToConnectA",
    "settings.section.providers.description",
    "settings.provider.status.oauth",
    "settings.provider.status.oauthOrApiKey",
    "settings.provider.status.oauthOnly",
  ] as const;

  for (const key of keys) {
    expect(en[key]).not.toMatch(/\bOAuth\b|manage auth/i);
    expect(zhCN[key]).toBeTruthy();
    expect(zhCN[key]).not.toMatch(/\bOAuth\b|管理认证/);
  }
});
