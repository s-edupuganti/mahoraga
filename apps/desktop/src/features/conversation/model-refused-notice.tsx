import type { RuntimeModelRecord, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { useTranslation, type Translate } from "../../i18n";
import { buildModelOptions } from "./composer-commands";

export interface RefusedModel {
  readonly model: RuntimeModelRecord;
  readonly replacement: RuntimeModelRecord | undefined;
}

export function findRefusedModel(
  runtime: RuntimeSnapshot | undefined,
  provider: string | undefined,
  modelId: string | undefined,
): RefusedModel | undefined {
  const find = (providerId: string | undefined, id: string | undefined) =>
    runtime?.models.find((model) => model.providerId === providerId && model.modelId === id);
  const model = find(provider, modelId);
  if (!model?.notOffered) return undefined;
  const { defaultProvider, defaultModelId } = runtime?.settings ?? {};
  const usable = buildModelOptions(runtime).some(
    (option) => option.providerId === defaultProvider && option.modelId === defaultModelId,
  );
  return { model, replacement: usable ? find(defaultProvider, defaultModelId) : undefined };
}

/** Which model the provider does not let this key or sign-in use. */
export function refusedSentence(t: Translate, { model, replacement }: RefusedModel): string {
  const sentence =
    model.authType !== "oauth"
      ? "modelRefused.apiKey"
      : model.providerId === "openai"
        ? "modelRefused.chatGptSignIn"
        : "modelRefused.signIn";
  const words = t(sentence, { provider: model.providerName, model: model.label });
  return replacement ? words : `${words} ${t("modelRefused.pickAnother")}`;
}

export function ModelRefusedNotice({
  refused,
  onSwitch,
}: {
  readonly refused: RefusedModel;
  readonly onSwitch: (provider: string, modelId: string) => void;
}) {
  const { t } = useTranslation();
  const { replacement } = refused;
  return (
    <div className="model-onboarding-notice" data-testid="model-refused-notice" role="alert">
      <div className="model-onboarding-notice__body">
        <span className="model-onboarding-notice__description">{refusedSentence(t, refused)}</span>
      </div>
      {replacement ? (
        <button
          className="model-onboarding-notice__action"
          type="button"
          onClick={() => onSwitch(replacement.providerId, replacement.modelId)}
        >
          {t("modelRefused.switch", { model: replacement.label })}
        </button>
      ) : null}
    </div>
  );
}
