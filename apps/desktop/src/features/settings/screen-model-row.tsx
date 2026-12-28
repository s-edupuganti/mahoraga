import type { SessionModelSelection } from "@pi-gui/session-driver";
import type { RuntimeModelRecord } from "@pi-gui/session-driver/runtime-types";
import { useTranslation } from "../../i18n";
import { SettingsSelect } from "./settings-controls";
import { SettingsRow } from "./settings-utils";

const SAME_AS_CHAT = "same";

function modelKey({ provider, modelId }: SessionModelSelection): string {
  return `${provider}:${modelId}`;
}

/** Which model works the screen, and so who gets the pictures of it. */
export function ScreenModelRow({
  models,
  choice,
  onChange,
}: {
  /** Undefined while the models are not known yet. */
  readonly models: readonly RuntimeModelRecord[] | undefined;
  readonly choice: SessionModelSelection | undefined;
  readonly onChange: (choice: SessionModelSelection | null) => void;
}) {
  const { t } = useTranslation();
  const known = (models ?? []).map((model) => ({
    model,
    selection: { provider: model.providerId, modelId: model.modelId },
  }));
  const isChoice = ({ selection }: (typeof known)[number]) =>
    choice !== undefined && modelKey(selection) === modelKey(choice);
  const chosen = known.find(isChoice)?.model;
  const usable = known.filter(({ model }) => model.available && model.supportsImages);
  const connected = usable.some(isChoice);
  const offered = usable.filter((entry) => entry.model.scope !== "off" || isChoice(entry));

  return (
    <div data-testid="screen-model-row">
      <SettingsRow
        title={t("screenModel.title")}
        description={
          choice
            ? t("screenModel.otherDescription", {
                company: chosen?.providerName ?? choice.provider,
              })
            : t("screenModel.sameDescription")
        }
      >
        <div className="settings-row__actions">
          {choice ? (
            <button
              className="button button--secondary"
              type="button"
              onClick={() => onChange(null)}
            >
              {t("screenModel.same")}
            </button>
          ) : null}
          <SettingsSelect
            label={t("screenModel.title")}
            options={[
              { value: SAME_AS_CHAT, label: t("screenModel.same") },
              ...offered.map(({ model, selection }) => ({
                value: modelKey(selection),
                label: `${model.providerName} · ${model.label}`,
              })),
            ]}
            value={choice ? modelKey(choice) : SAME_AS_CHAT}
            onChange={(value) =>
              onChange(
                offered.find(({ selection }) => modelKey(selection) === value)?.selection ?? null,
              )
            }
          />
        </div>
      </SettingsRow>
      {choice && models && !connected ? (
        <div className="settings-row">
          <span className="settings-warning">
            {t("screenModel.notConnected", { model: chosen?.label ?? choice.modelId })}
          </span>
        </div>
      ) : null}
    </div>
  );
}
