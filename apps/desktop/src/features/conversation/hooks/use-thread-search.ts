import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceSessionTarget } from "../../../../contracts/desktop-state";
import { searchPattern } from "../../../../contracts/ipc";
import { markWords, type WordMarks } from "../word-marks";

const NO_MARKS: WordMarks = { places: [], clear: () => undefined };

/** A message with the words of a search through all threads. */
export interface FoundMessage {
  readonly messageId: string;
  readonly words: string;
}

interface WaitingFound extends FoundMessage {
  readonly threadKey: string;
  /** The thread that was open when this one was asked for. */
  readonly openBefore: string;
}

export function useThreadSearch(
  timelinePaneRef: React.RefObject<HTMLDivElement | null>,
  navigateToElement: (element: HTMLElement) => void,
  setSearchMode: (enabled: boolean) => void,
  openThreadKey: string,
  /** Whether the messages of the open thread are on the page. */
  isThreadReady: boolean,
) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [found, setFound] = useState<WaitingFound>();
  const marks = useRef(NO_MARKS);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showPlace = useCallback(
    (index: number) => {
      marks.current.places.forEach((place, at) => {
        for (const mark of place) {
          mark.className = at === index ? "thread-find-active" : "thread-find-match";
        }
      });
      setActiveIndex(index);
      const [first] = marks.current.places[index] ?? [];
      if (first) navigateToElement(first);
    },
    [navigateToElement],
  );

  const clearMarks = useCallback(() => {
    marks.current.clear();
    marks.current = NO_MARKS;
    setMatchCount(0);
    setActiveIndex(-1);
  }, []);

  /** Marks the words, and shows the first place, or the first one in this message. */
  const searchImmediate = useCallback(
    (words: string, messageId?: string) => {
      clearMarks();
      const rows = timelinePaneRef.current?.querySelector(".timeline");
      const pattern = searchPattern(words);
      if (!rows || !pattern) return;
      marks.current = markWords(rows, pattern);
      const { places } = marks.current;
      setMatchCount(places.length);
      if (messageId === undefined) {
        if (places.length > 0) showPlace(0);
        return;
      }
      const id = CSS.escape(messageId);
      const row = rows.querySelector<HTMLElement>(
        `[data-source-message-id="${id}"], [data-message-id="${id}"]`,
      );
      if (row) {
        const index = places.findIndex((place) => place.some((mark) => row.contains(mark)));
        showPlace(index);
        // The words can be in an address, which the message does not show.
        if (index === -1) navigateToElement(row);
        return;
      }
      // A message of the person has another ID until the thread is opened anew. What was found is the
      // newest with the words.
      const spoken = ".timeline-item--user, .timeline-item--assistant";
      showPlace(places.map(([first]) => Boolean(first?.closest(spoken))).lastIndexOf(true));
    },
    [clearMarks, timelinePaneRef, navigateToElement, showPlace],
  );

  const search = useCallback(
    (q: string) => {
      setQuery(q);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (!q.trim()) {
        clearMarks();
        return;
      }
      debounceRef.current = setTimeout(() => searchImmediate(q), 150);
    },
    [clearMarks, searchImmediate],
  );

  const goToMatch = useCallback(
    (direction: 1 | -1) => {
      const { length } = marks.current.places;
      const from = Math.max(activeIndex, direction === 1 ? -1 : 0);
      if (length > 0) showPlace((from + direction + length) % length);
    },
    [activeIndex, showPlace],
  );

  const open = useCallback(() => {
    setSearchMode(true);
    setIsOpen(true);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [setSearchMode]);

  const close = useCallback(() => {
    setSearchMode(false);
    setIsOpen(false);
    setQuery("");
    if (debounceRef.current) clearTimeout(debounceRef.current);
    clearMarks();
  }, [clearMarks, setSearchMode]);

  /** Shows a message once its thread is open. Another one that is opened meanwhile ends that. */
  const showFound = useCallback(
    ({ workspaceId, sessionId }: WorkspaceSessionTarget, message: FoundMessage) =>
      setFound({
        ...message,
        threadKey: `${workspaceId}:${sessionId}`,
        openBefore: openThreadKey,
      }),
    [openThreadKey],
  );

  const searchedThreadKey = useRef(openThreadKey);
  useEffect(() => {
    if (searchedThreadKey.current !== openThreadKey) {
      searchedThreadKey.current = openThreadKey;
      // The words and the count belong to the thread before. Once it is closed, this runs again.
      if (isOpen) {
        close();
        return;
      }
    }
    if (!found) return;
    if (found.threadKey !== openThreadKey) {
      if (found.openBefore !== openThreadKey) setFound(undefined);
    } else if (isThreadReady && !isOpen) {
      // From then on all rows are on the page, not only those in view.
      open();
    } else if (isThreadReady) {
      setFound(undefined);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      setQuery(found.words);
      searchImmediate(found.words, found.messageId);
      inputRef.current?.focus();
    }
  }, [found, openThreadKey, isThreadReady, isOpen, open, close, searchImmediate]);

  // Clean up debounce timer on unmount
  useEffect(
    () => () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    [],
  );

  return useMemo(
    () => ({
      isOpen,
      query,
      matchCount,
      activeIndex,
      inputRef,
      open,
      close,
      search,
      goToMatch,
      showFound,
    }),
    [isOpen, query, matchCount, activeIndex, open, close, search, goToMatch, showFound],
  );
}
