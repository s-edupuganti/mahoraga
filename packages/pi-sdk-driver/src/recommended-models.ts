import type { RuntimeAuthType } from "@pi-gui/session-driver/runtime-types";

/**
 * The model to start with for the providers first-launch setup offers. Pi keeps its own list
 * private (`defaultModelPerProvider` in `core/model-resolver.js`); a test holds these to it.
 */
export const RECOMMENDED_MODELS: Readonly<Record<string, string>> = {
  anthropic: "claude-opus-4-8",
  openai: "gpt-5.5",
  google: "gemini-3.1-pro-preview",
  openrouter: "moonshotai/kimi-k2.6",
};

export const RECOMMENDED_SIGN_IN_MODELS: Readonly<Record<string, readonly string[]>> = {
  openai: ["gpt-6.1-sol", "gpt-6-astra"],
};

interface ModelChoice {
  readonly providerId: string;
  readonly modelId: string;
  readonly available: boolean;
  readonly authType: RuntimeAuthType;
}

export function recommendedModel<T extends ModelChoice>(
  models: readonly T[],
  providerId: string,
): T | undefined {
  const usable = models.filter((model) => model.available && model.providerId === providerId);
  const forSignIn = RECOMMENDED_SIGN_IN_MODELS[providerId] ?? [];
  const preferred =
    usable[0]?.authType === "oauth" && forSignIn.length > 0
      ? forSignIn
      : [RECOMMENDED_MODELS[providerId], ...forSignIn];
  for (const modelId of preferred) {
    const match = usable.find((model) => model.modelId === modelId);
    if (match) return match;
  }
  return usable[0];
}
