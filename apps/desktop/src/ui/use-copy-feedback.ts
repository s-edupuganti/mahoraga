import { useCallback, useEffect, useState } from "react";

export const COPIED_FEEDBACK_MS = 1_500;

export function useCopyFeedback(onCopied?: () => void): {
  readonly copied: boolean;
  readonly copy: (text: string) => void;
} {
  // Bumped on each successful copy so repeat clicks restart the confirmation timer.
  const [copyCount, setCopyCount] = useState(0);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (copyCount === 0) return undefined;
    setCopied(true);
    const timer = window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => window.clearTimeout(timer);
  }, [copyCount]);

  const copy = useCallback(
    (text: string) => {
      if (!navigator.clipboard?.writeText) return;
      void navigator.clipboard.writeText(text).then(
        () => {
          setCopyCount((count) => count + 1);
          onCopied?.();
        },
        (error: unknown) => {
          console.error("[renderer] navigator.clipboard.writeText failed", error);
        },
      );
    },
    [onCopied],
  );

  return { copied, copy };
}
