import { useCallback, useEffect, useState } from "react";

export const COPIED_FEEDBACK_MS = 1_500;

export type CopyFeedbackStatus = "idle" | "copied" | "failed";

export function useCopyFeedback(onResult?: (result: Exclude<CopyFeedbackStatus, "idle">) => void): {
  readonly status: CopyFeedbackStatus;
  readonly copy: (text: string) => void;
} {
  // Bumped on each copy attempt so repeat clicks restart the confirmation timer.
  const [attempt, setAttempt] = useState<{
    readonly count: number;
    readonly result: CopyFeedbackStatus;
  }>({ count: 0, result: "idle" });
  const [status, setStatus] = useState<CopyFeedbackStatus>("idle");

  useEffect(() => {
    if (attempt.count === 0) return undefined;
    setStatus(attempt.result);
    const timer = window.setTimeout(() => setStatus("idle"), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [attempt]);

  const record = useCallback(
    (result: Exclude<CopyFeedbackStatus, "idle">) => {
      setAttempt((current) => ({ count: current.count + 1, result }));
      onResult?.(result);
    },
    [onResult],
  );

  const copy = useCallback(
    (text: string) => {
      if (!navigator.clipboard?.writeText) {
        console.error("[renderer] navigator.clipboard.writeText is unavailable");
        record("failed");
        return;
      }
      void navigator.clipboard.writeText(text).then(
        () => record("copied"),
        (error: unknown) => {
          console.error("[renderer] navigator.clipboard.writeText failed", error);
          record("failed");
        },
      );
    },
    [record],
  );

  return { status, copy };
}
