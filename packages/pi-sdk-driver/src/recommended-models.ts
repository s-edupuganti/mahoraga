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

interface ModelChoice {
  readonly providerId: string;
  readonly modelId: string;
  readonly available: boolean;
}

export function recommendedModel<T extends ModelChoice>(
  models: readonly T[],
  providerId: string,
): T | undefined {
  const usable = models.filter((model) => model.available && model.providerId === providerId);
  return usable.find((model) => model.modelId === RECOMMENDED_MODELS[providerId]) ?? usable[0];
}
