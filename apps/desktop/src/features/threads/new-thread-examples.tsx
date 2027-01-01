import type { PermissionLevel } from "../../../contracts/mahoraga";
import { useTranslation } from "../../i18n";
import { useScreenControl } from "./hooks/use-screen-control";

interface NewThreadExamplesProps {
  readonly level: PermissionLevel;
  /** Something is in the box. */
  readonly away: boolean;
  readonly onPick: (text: string) => void;
}

/**
 * What the agent can do, for somebody who has no thread yet. Only what works at this level is there.
 * The others keep their place, so nothing on the page moves when one comes or all of them go.
 */
export function NewThreadExamples({ level, away, onPick }: NewThreadExamplesProps) {
  const { t } = useTranslation();
  const usesTools = level !== "talk";
  const usesScreen = useScreenControl(!away && (level === "act" || level === "drive"));
  const examples = [
    { text: t("newThread.example.ask"), works: true },
    { text: t("newThread.example.files"), works: usesTools },
    { text: t("newThread.example.command"), works: usesTools },
    { text: t("newThread.example.screen"), works: usesScreen },
  ];
  return (
    <ul
      aria-label={t("newThread.examples")}
      className="new-thread__examples"
      data-testid="new-thread-examples"
    >
      {examples.map(({ text, works }) => (
        <li data-shown={works && !away} key={text}>
          <button className="new-thread__example" type="button" onClick={() => onPick(text)}>
            {text}
          </button>
        </li>
      ))}
    </ul>
  );
}
