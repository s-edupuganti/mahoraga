import { useEffect, useState } from "react";
import type { PiDesktopApi, ThreadSearchAnswer } from "../../../contracts/ipc";

export interface MessageSearch extends ThreadSearchAnswer {
  readonly failed: boolean;
}

const NOTHING: MessageSearch = { hits: [], done: true, unreadable: 0, failed: false };
const WAITING: MessageSearch = { ...NOTHING, done: false };
/** Somebody who writes on is not finished. */
const PAUSE_MS = 120;

/** Looks for the words in the messages of all threads, until all were looked through. */
export function useMessageSearch(api: PiDesktopApi, query: string): MessageSearch {
  const typed = query.trim();
  // A single letter is in every thread, but a single Chinese sign can be a word.
  const words = /^[ -~]$/.test(typed) ? "" : typed;
  const [found, setFound] = useState({ words: "", search: NOTHING });

  useEffect(() => {
    if (!words) return undefined;
    let current = true;
    const ask = async () => {
      for (let done = false; current && !done;) {
        const answer = await api.searchThreads(words);
        done = answer.done;
        if (current) setFound({ words, search: { ...answer, failed: false } });
      }
    };
    const timer = setTimeout(() => {
      ask().catch(() => {
        console.error("[renderer] searchThreads failed");
        if (current) setFound({ words, search: { ...NOTHING, failed: true } });
      });
    }, PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, words]);

  if (!words) return NOTHING;
  // What was found for other words would not fit.
  return found.words === words ? found.search : WAITING;
}
