import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";

/**
 * What a level also means while the driver inside Mahoraga uses the screen. Freefall asks by itself
 * before it sends, deletes or pays there. This driver does not, so at Drive nobody does.
 */
export function AboutScreen({ level }: { readonly level: PermissionLevel }) {
  const { t } = useTranslation();
  if (level !== "drive" || !window.piApp?.usesBuiltInScreen) return null;
  return <>{t("permissionLevel.drive.screen")}</>;
}
