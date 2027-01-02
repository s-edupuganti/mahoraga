import { expect, test } from "@playwright/test";
import type {
  RuntimeCommandRecord,
  RuntimeExtensionRecord,
  RuntimeProviderRecord,
} from "@pi-gui/session-driver/runtime-types";
import { forkThread, nextForkTitle } from "../../electron/workspace/app-store-worktree";
import type { WorkspaceOwnerHost } from "../../electron/workspace/app-store-workspace";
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

test("history window, empty pages, fork modal, and waiting message copy use plain words in en and zh-CN", () => {
  expect(en["queued.sendNow"]).toBe("Send now");
  expect(en["queued.sendNowHint"]).toBe("The agent reads it after its current step.");
  expect(zhCN["queued.sendNow"]).toBe("立即发送");
  expect(zhCN["queued.sendNowHint"]).toBeTruthy();

  const keys = [
    "emptyCanvas.eyebrow",
    "emptyCanvas.folderBody",
    "emptyCanvas.newThread",
    "emptyCanvas.noFolderTitle",
    "emptyCanvas.noFolderBody",
    "emptyCanvas.openFolder",
    "historyWindow.eyebrow",
    "historyWindow.metaSelect",
    "historyWindow.empty",
    "historyWindow.hint",
    "historyWindow.summaryPrompt",
    "forkWindow.sameFolder",
    "forkWindow.copy",
  ] as const;

  for (const key of keys) {
    expect(en[key]).not.toMatch(
      /Session tree|\bnode\b|pi should summarize|\bcomposer\b|\bsessions\b|\bWorkspace\b|Same worktree/i,
    );
    expect(zhCN[key]).toBeTruthy();
    expect(zhCN[key]).not.toContain("对话");
  }
});

test("nextForkTitle numbers forks Finder-style and skips placeholder or unnamed threads", () => {
  expect(nextForkTitle("Trip to Rome", ["Trip to Rome"])).toBe("Trip to Rome (2)");
  expect(nextForkTitle("Trip to Rome (2)", ["Trip to Rome", "Trip to Rome (2)"])).toBe(
    "Trip to Rome (3)",
  );
  expect(
    nextForkTitle("Trip to Rome", ["Trip to Rome", "Trip to Rome (2)", "Trip to Rome (3)"]),
  ).toBe("Trip to Rome (4)");
  expect(nextForkTitle("Trip to Rome", ["Trip to Rome", "Trip to Rome (3)"])).toBe(
    "Trip to Rome (2)",
  );
  expect(nextForkTitle("Trip to Rome (2)", [])).toBe("Trip to Rome (3)");
  expect(nextForkTitle("Q1 review (2027)", ["Q1 review (2027)"])).toBe("Q1 review (2027) (2)");
  expect(nextForkTitle("Part (1)", ["Part (1)"])).toBe("Part (1) (2)");
  expect(nextForkTitle("New thread", ["New thread"])).toBeUndefined();
  expect(nextForkTitle("   ", [])).toBeUndefined();
});

test("forkThread keeps the fork when naming fails and skips naming empty, non-message, or placeholder forks", async () => {
  const makeHost = ({
    sourceTitle,
    transcriptItems,
    renameThrows,
  }: {
    readonly sourceTitle: string;
    readonly transcriptItems: readonly { readonly id: string; readonly kind: string }[];
    readonly renameThrows?: boolean;
  }) => {
    const renamed: Array<{ readonly sessionId: string; readonly title: string }> = [];
    const host = {
      initialize: async () => undefined,
      workspaceRefFromState: (id: string) => ({ id, name: "demo", path: "/tmp/demo" }),
      withError: async () => {
        throw new Error("unexpected withError");
      },
      withErrorHandling: async (fn: () => Promise<unknown>) => fn(),
      sessionFromState: () => ({
        title: sourceTitle,
        status: "idle",
        updatedAt: "2027-01-01T00:00:00.000Z",
      }),
      workspaceState: () => ({
        workspaces: [
          {
            id: "ws-1",
            name: "demo",
            path: "/tmp/demo",
            sessions: [{ id: "s-1", title: sourceTitle }],
          },
        ],
      }),
      extensionFlagsForSession: () => undefined,
      updateSessionConfig: () => undefined,
      recordExtensionFlags: () => undefined,
      setActiveSession: () => undefined,
      reloadTranscriptFromDriver: async () => undefined,
      refreshState: async (options: unknown) => ({ refreshed: true, options }),
      driver: {
        validateForkSession: async () => undefined,
        forkSession: async () => ({
          snapshot: {
            ref: { workspaceId: "ws-1", sessionId: "s-fork" },
            title: sourceTitle,
            config: undefined,
          },
          selectedText: undefined,
        }),
        getTranscript: async () => transcriptItems,
        renameSession: async (ref: { readonly sessionId: string }, title: string) => {
          if (renameThrows) throw new Error("disk full");
          renamed.push({ sessionId: ref.sessionId, title });
        },
      },
    } as unknown as WorkspaceOwnerHost;
    return { host, renamed };
  };

  const twoMessages = [
    { id: "m-0", kind: "message" },
    { id: "m-1", kind: "message" },
  ];

  // Naming failure logs and still completes the fork without throwing or rolling back.
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const failing = makeHost({
      sourceTitle: "Trip to Rome",
      transcriptItems: twoMessages,
      renameThrows: true,
    });
    const result = await forkThread(failing.host, {
      sourceWorkspaceId: "ws-1",
      sourceSessionId: "s-1",
      rootWorkspaceId: "ws-1",
      environment: "local",
    });
    expect(result).toMatchObject({ refreshed: true });
    expect(warnings.length).toBe(1);
  } finally {
    console.warn = originalWarn;
  }

  // Fork before first message (empty history) is not renamed.
  const emptyHistory = makeHost({ sourceTitle: "Trip to Rome", transcriptItems: [] });
  await forkThread(emptyHistory.host, {
    sourceWorkspaceId: "ws-1",
    sourceSessionId: "s-1",
    rootWorkspaceId: "ws-1",
    environment: "local",
  });
  expect(emptyHistory.renamed).toEqual([]);

  // Fork whose transcript has only non-message rows (such as an extension card or notice) is not renamed.
  const nonMessageOnly = makeHost({
    sourceTitle: "Trip to Rome",
    transcriptItems: [{ id: "a-0", kind: "activity" }],
  });
  await forkThread(nonMessageOnly.host, {
    sourceWorkspaceId: "ws-1",
    sourceSessionId: "s-1",
    rootWorkspaceId: "ws-1",
    environment: "local",
  });
  expect(nonMessageOnly.renamed).toEqual([]);

  // Fork of a thread still named "New thread" is not renamed.
  const placeholder = makeHost({ sourceTitle: "New thread", transcriptItems: twoMessages });
  await forkThread(placeholder.host, {
    sourceWorkspaceId: "ws-1",
    sourceSessionId: "s-1",
    rootWorkspaceId: "ws-1",
    environment: "local",
  });
  expect(placeholder.renamed).toEqual([]);
});
