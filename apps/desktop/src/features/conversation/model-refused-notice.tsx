import type { RuntimeModelRecord, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { useTranslation } from "../../i18n";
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

export function ModelRefusedNotice({
  refused: { model, replacement },
  canResend,
  onSwitch,
}: {
  readonly refused: RefusedModel;
  readonly canResend: boolean;
  readonly onSwitch: (provider: string, modelId: string) => void;
}) {
  const { t } = useTranslation();
  const sentence =
    model.authType !== "oauth"
      ? "modelRefused.apiKey"
      : model.providerId === "openai"
        ? "modelRefused.chatGptSignIn"
        : "modelRefused.signIn";
  return (
    <div className="model-onboarding-notice" data-testid="model-refused-notice" role="alert">
      <div className="model-onboarding-notice__body">
        <span className="model-onboarding-notice__description">
          {t(sentence, { provider: model.providerName, model: model.label })}
          {replacement ? null : ` ${t("modelRefused.pickAnother")}`}
        </span>
      </div>
      {replacement ? (
        <button
          className="model-onboarding-notice__action"
          type="button"
          onClick={() => onSwitch(replacement.providerId, replacement.modelId)}
        >
          {t(canResend ? "modelRefused.switchAndResend" : "modelRefused.switch", {
            model: replacement.label,
          })}
        </button>
      ) : null}
    </div>
  );
}
