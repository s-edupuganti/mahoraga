import type { DesktopNotificationPermissionStatus } from "../../../contracts/ipc";
import type { NotificationPreferences } from "../../../contracts/desktop-state";
import { useTranslation, type MessageKey, type Translate } from "../../i18n";
import { SettingsSwitch } from "./settings-controls";
import { SettingsGroup, SettingsRow } from "./settings-utils";

/** What the person can do about each status. Where nothing is, there is nothing to do. */
const TURN_ON: Partial<Record<DesktopNotificationPermissionStatus, MessageKey>> = {
  default: "settings.notifications.turnOn.descriptionAsk",
  asked: "settings.notifications.turnOn.descriptionAsked",
  denied: "settings.notifications.turnOn.descriptionOpen",
  unknown: "settings.notifications.turnOn.descriptionUnknown",
};

interface SettingsNotificationsSectionProps {
  readonly notificationPreferences: NotificationPreferences;
  /** Undefined before the first look at it has ended. */
  readonly notificationPermissionStatus: DesktopNotificationPermissionStatus | undefined;
  readonly notificationPermissionPending: boolean;
  readonly onSetNotificationPreferences: (preferences: Partial<NotificationPreferences>) => void;
  readonly onCheckNotificationPermission: () => void;
  readonly onRequestNotificationPermission: () => void;
  readonly onOpenSystemNotificationSettings: () => void;
}

export function SettingsNotificationsSection({
  notificationPreferences,
  notificationPermissionStatus,
  notificationPermissionPending,
  onSetNotificationPreferences,
  onCheckNotificationPermission,
  onRequestNotificationPermission,
  onOpenSystemNotificationSettings,
}: SettingsNotificationsSectionProps) {
  const { t } = useTranslation();
  const checking = notificationPermissionStatus === "unknown" && notificationPermissionPending;
  const status = checking ? undefined : notificationPermissionStatus;
  const statusLabel = labelForPermissionStatus(t, status);
  const statusDescription = descriptionForPermissionStatus(t, status);
  const turnOn = notificationPermissionStatus && TURN_ON[notificationPermissionStatus];

  return (
    <>
      <SettingsGroup
        title={t("settings.notifications.groupSystem")}
        description={t("settings.notifications.groupSystem.description")}
      >
        <SettingsRow
          title={t("settings.notifications.access.title")}
          description={statusDescription}
        >
          <span className="settings-row__value">{statusLabel}</span>
        </SettingsRow>
        {turnOn ? (
          <SettingsRow title={t("settings.notifications.turnOn.title")} description={t(turnOn)}>
            <div className="settings-row__actions">
              {notificationPermissionStatus === "unknown" ? (
                <button
                  className="button button--secondary"
                  disabled={notificationPermissionPending}
                  type="button"
                  onClick={onCheckNotificationPermission}
                >
                  {t("settings.notifications.turnOn.check")}
                </button>
              ) : null}
              {notificationPermissionStatus === "default" ? (
                <button
                  className="button button--secondary"
                  disabled={notificationPermissionPending}
                  type="button"
                  onClick={onRequestNotificationPermission}
                >
                  {t("settings.notifications.turnOn.ask")}
                </button>
              ) : null}
              <button
                className="button button--secondary"
                disabled={notificationPermissionPending}
                type="button"
                onClick={onOpenSystemNotificationSettings}
              >
                {t("settings.notifications.turnOn.openSettings")}
              </button>
            </div>
          </SettingsRow>
        ) : null}
      </SettingsGroup>

      <SettingsGroup
        title={t("settings.notifications.groupInApp")}
        description={t("settings.notifications.groupInApp.description")}
      >
        <SettingsRow
          title={t("settings.notifications.completion.title")}
          description={t("settings.notifications.completion.description")}
        >
          <SettingsSwitch
            checked={notificationPreferences.backgroundCompletion}
            label={t("settings.notifications.completion.title")}
            onChange={(checked) => onSetNotificationPreferences({ backgroundCompletion: checked })}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.notifications.failures.title")}
          description={t("settings.notifications.failures.description")}
        >
          <SettingsSwitch
            checked={notificationPreferences.backgroundFailure}
            label={t("settings.notifications.failures.title")}
            onChange={(checked) => onSetNotificationPreferences({ backgroundFailure: checked })}
          />
        </SettingsRow>
        <SettingsRow
          title={t("settings.notifications.attention.title")}
          description={t("settings.notifications.attention.description")}
        >
          <SettingsSwitch
            checked={notificationPreferences.attentionNeeded}
            label={t("settings.notifications.attention.title")}
            onChange={(checked) => onSetNotificationPreferences({ attentionNeeded: checked })}
          />
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}

function labelForPermissionStatus(
  t: Translate,
  status: DesktopNotificationPermissionStatus | undefined,
): string {
  switch (status) {
    case "granted":
      return t("settings.notifications.access.enabled");
    case "denied":
      return t("settings.notifications.access.turnedOff");
    case "default":
    case "asked":
      return t("settings.notifications.access.notEnabled");
    case "unsupported":
      return t("settings.notifications.access.unavailable");
    case "unknown":
      return t("settings.notifications.access.notKnown");
    default:
      return t("settings.notifications.access.checking");
  }
}

function descriptionForPermissionStatus(
  t: Translate,
  status: DesktopNotificationPermissionStatus | undefined,
): string {
  switch (status) {
    case "granted":
      return t("settings.notifications.access.descriptionGranted");
    case "denied":
      return t("settings.notifications.access.descriptionDenied");
    case "default":
    case "asked":
      return t("settings.notifications.access.descriptionDefault");
    case "unsupported":
      return t("settings.notifications.access.descriptionUnsupported");
    case "unknown":
      return t("settings.notifications.access.descriptionUnknown");
    default:
      return t("settings.notifications.access.descriptionChecking");
  }
}
