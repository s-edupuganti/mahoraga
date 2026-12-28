import { useEffect, useState } from "react";
import { thinkingWord, WORKING_WORDS } from "./working-words";

/** A word stays at least this long, so quick steps do not make it flicker. */
const MIN_WORD_MS = 900;
/** Every word at once, unseen: the label is always as wide as the widest. */
const ALL_WORDS = WORKING_WORDS.join("\n");

interface RunningLabelProps {
  readonly startedAt: string | undefined;
  /** The word for the step under way; the thinking words show without one. */
  readonly stepWord: string | undefined;
}

export function RunningLabel(props: RunningLabelProps) {
  return <RunLabel key={props.startedAt} {...props} />;
}

function RunLabel({ startedAt, stepWord }: RunningLabelProps) {
  const elapsedMs = useElapsed(startedAt);
  const { word, previous } = useSteadyWord(stepWord ?? thinkingWord(elapsedMs));
  return (
    <span className="running-label">
      <span
        className="running-label__words"
        data-all={ALL_WORDS}
        data-previous={previous ?? ""}
        key={word}
      >
        <span className="running-label__word">{word}</span>
      </span>{" "}
      {startedAt ? <span className="running-label__time">{formatElapsed(elapsedMs)}</span> : null}
    </span>
  );
}

function useElapsed(startedAt: string | undefined): number {
  const read = () => (startedAt ? Math.max(0, Date.now() - Date.parse(startedAt)) : 0);
  const [elapsedMs, setElapsedMs] = useState(read);
  useEffect(() => {
    if (!startedAt) return undefined;
    const interval = window.setInterval(() => setElapsedMs(read()), 500);
    return () => window.clearInterval(interval);
  }, [startedAt]);
  return elapsedMs;
}

function useSteadyWord(wanted: string): { readonly word: string; readonly previous?: string } {
  const [shown, setShown] = useState<{ word: string; previous?: string; since: number }>(() => ({
    word: wanted,
    since: Date.now(),
  }));
  useEffect(() => {
    if (wanted === shown.word) return undefined;
    const timeout = window.setTimeout(
      () => setShown({ word: wanted, previous: shown.word, since: Date.now() }),
      Math.max(0, MIN_WORD_MS - (Date.now() - shown.since)),
    );
    return () => window.clearTimeout(timeout);
  }, [wanted, shown]);
  return shown;
}

function formatElapsed(elapsedMs: number): string {
  const seconds = Math.max(1, Math.floor(elapsedMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return remaining === 0 ? `${minutes}m` : `${minutes}m ${remaining}s`;
}
