import { join } from "node:path";
import {
  type AgentSession,
  createAgentSession,
  createExtensionRuntime,
  type CreateAgentSessionOptions,
  type ModelRegistry,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { SessionModelSelection } from "@pi-gui/session-driver";
import { openPiSettings } from "./pi-settings.js";

export interface SideSessionOptions {
  readonly cwd: string;
  readonly agentDir: string;
  readonly systemPrompt: string;
  /** Pi's own first choice when omitted. */
  readonly model?: SessionModelSelection;
  readonly thinkingLevel?: string;
  /** The only tools it has. */
  readonly tools?: readonly ToolDefinition[];
  /** Where to find providers that a thread's own extensions added. */
  readonly registry?: ModelRegistry;
  readonly maxRetries?: number;
}

export type StartSideSession = (options: SideSessionOptions) => Promise<AgentSession | undefined>;

/**
 * A small Pi session beside the person's threads. It is kept in memory only and loads no
 * extensions, skills or project files. Undefined when Pi does not know the model.
 */
export const startSideSession: StartSideSession = async (options) => {
  const { cwd, agentDir, model, thinkingLevel, tools = [], registry, maxRetries = 0 } = options;
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    refreshOnCreate: false,
  });
  if (registry) addExtensionProviders(modelRuntime, registry);
  await modelRuntime.refresh({ allowNetwork: false });
  const selected = model && modelRuntime.getModel(model.provider, model.modelId);
  if (model && !selected) return undefined;

  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    resourceLoader: onlyPrompt(options.systemPrompt),
    settingsManager: SettingsManager.inMemory({
      cacheWarming: openPiSettings(cwd, agentDir).getCacheWarmingMode(),
      compaction: { enabled: false },
      retry: { enabled: maxRetries > 0, maxRetries },
    }),
    sessionManager: SessionManager.inMemory(),
    tools: tools.map(({ name }) => name),
    ...(tools.length > 0 ? { customTools: [...tools] } : {}),
    ...(selected ? { model: selected } : {}),
    ...(thinkingLevel
      ? { thinkingLevel: thinkingLevel as NonNullable<CreateAgentSessionOptions["thinkingLevel"]> }
      : {}),
  });
  return session;
};

function addExtensionProviders(runtime: ModelRuntime, registry: ModelRegistry): void {
  for (const id of registry.getRegisteredProviderIds()) {
    const native = registry.getRegisteredNativeProvider(id);
    const config = registry.getRegisteredProviderConfig(id);
    if (native) runtime.registerNativeProvider(native);
    if (config) runtime.registerProvider(id, { ...config });
  }
}

function onlyPrompt(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}
