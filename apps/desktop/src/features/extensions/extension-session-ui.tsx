import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from "react";
import type { HostUiResponse } from "@pi-gui/session-driver";
import { COVERING_WINDOW, trapDialogFocus } from "../../ui/dialog-focus";
import { focusComposerAfter } from "./focus-composer";
import { nextQuestion } from "./shown-question";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon } from "../../ui/icons";
import type {
  SessionExtensionDialogRecord,
  SessionExtensionUiStateRecord,
} from "../../../contracts/desktop-state";

const ANSI_ESCAPE_PATTERN = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const DOCK_SEGMENT_SEPARATOR = "--------------------";
const GENERIC_ACTIVE_LABEL = "Extension UI active";

/**
 * Characters that draw nothing, or that move the text after them: controls, zero width and
 * direction marks, tags, private use, half a pair, the place of a missing object, and every space
 * but the ordinary one.
 */
const UNSEEN = String.raw`[[\p{Zs}--\x20]\p{Zl}\p{Zp}\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\ufffc]`;
/** Every character that is read from right to left, or that turns around the ones beside it. */
const RIGHT_TO_LEFT = String.raw`[[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefe\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]--\p{Cf}--\p{Default_Ignorable_Code_Point}]`;
/**
 * What may be read from right to left together: the letters of one word, with the marks inside
 * Hebrew words, or the digits of one number. Spaces, and every sign that means something to a
 * shell, stay outside. So a source and its destination keep the order they have in the step.
 */
const TURNED = [
  String.raw`[${RIGHT_TO_LEFT}&&[\p{L}\p{M}\u05be\u05f3\u05f4]]+`,
  String.raw`[${RIGHT_TO_LEFT}&&\p{Nd}]+`,
  RIGHT_TO_LEFT,
].join("|");
const ASKED_PART = new RegExp(
  [
    // First, because some of these hold a joiner that is no secret.
    String.raw`(?<emoji>\p{RGI_Emoji})`,
    String.raw`(?<lineEnd>\n)`,
    String.raw`(?<tab>\t)`,
    String.raw`(?<unseen>${UNSEEN})\k<unseen>*`,
    `(?<turned>${TURNED})`,
    String.raw`(?<spaces>\x20+)`,
  ].join("|"),
  "gv",
);

/** More spaces in a row than this are drawn as their number. They could fill a page otherwise. */
const LONG_GAP = 40;
/** So many parts are drawn at a time, which is more than fits in a window. */
const PIECE_PARTS = 1_000;
const PIECE_CHARACTERS = 20_000;
/** Characters as a person counts them: a letter with its accents, a flag, a family of four. */
const CHARACTERS = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` is always as it was asked. A mark is only drawn beside it, so it is never copied. */
interface AskedPart {
  readonly text: string;
  readonly kind?: "plain-mark" | "code-mark" | "spaces" | "turned";
  readonly mark?: string;
}

interface ExtensionDockBlock {
  readonly key: string;
  readonly lines: readonly string[];
}

export interface ExtensionDockModel {
  readonly summaryText: string;
  readonly bodyText: string;
  /** The widget lines alone: a hidden dock shows again when these change, not on a status tick. */
  readonly widgetText: string;
}

export function hasExtensionDockContent(uiState?: SessionExtensionUiStateRecord): boolean {
  if (!uiState) {
    return false;
  }

  return uiState.statuses.length > 0 || uiState.widgets.length > 0;
}

export function buildExtensionDockModel(
  uiState?: SessionExtensionUiStateRecord,
): ExtensionDockModel | undefined {
  if (!hasExtensionDockContent(uiState)) {
    return undefined;
  }

  const statuses = (uiState?.statuses ?? [])
    .map((status) => ({
      key: status.key,
      text: sanitizeDockText(status.text),
    }))
    .filter((status) => status.text.trim().length > 0);
  const primaryBlocks = buildWidgetBlocks(uiState?.widgets ?? [], "aboveComposer");
  const secondaryBlocks = buildWidgetBlocks(uiState?.widgets ?? [], "belowComposer");
  const summaryText = resolveDockSummaryText(statuses, primaryBlocks, secondaryBlocks);

  return {
    summaryText,
    bodyText: buildDockBodyText(statuses, primaryBlocks, secondaryBlocks),
    widgetText: JSON.stringify([...primaryBlocks, ...secondaryBlocks]),
  };
}

/**
 * The selected thread's dock unless the user hid it. Hiding remembers the widget text, so the
 * dock comes back when an extension changes its widget. Kept at app level, per thread.
 */
export function useDismissibleExtensionDock(
  sessionKey: string,
  uiState: SessionExtensionUiStateRecord | undefined,
  dock: ExtensionDockModel | undefined,
): { readonly dock: ExtensionDockModel | undefined; readonly dismiss: () => void } {
  const [dismissedWidgetText, setDismissedWidgetText] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  // Unknown until the thread's extension UI has loaded; empty once it has and shows no dock.
  const widgetText = dock?.widgetText ?? (uiState ? "" : undefined);
  const dismiss = useCallback(() => {
    if (!widgetText) return;
    setDismissedWidgetText((current) => new Map(current).set(sessionKey, widgetText));
  }, [sessionKey, widgetText]);
  const dismissed = dismissedWidgetText.get(sessionKey);
  const changed = dismissed !== undefined && widgetText !== undefined && dismissed !== widgetText;
  // Once the widget changes or is cleared, the hide is spent: the same text coming back later
  // shows the dock.
  useEffect(() => {
    if (!changed) return;
    setDismissedWidgetText((current) => {
      const next = new Map(current);
      next.delete(sessionKey);
      return next;
    });
  }, [changed, sessionKey]);
  const hidden = dock !== undefined && dismissed === dock.widgetText;
  return { dock: hidden ? undefined : dock, dismiss };
}

export function ExtensionDock({
  dock,
  expanded,
  onToggle,
  onDismiss,
}: {
  readonly dock: ExtensionDockModel;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onDismiss?: () => void;
}) {
  return (
    <div
      className={`extension-dock ${expanded ? "extension-dock--expanded" : ""}`}
      data-testid="extension-dock"
    >
      <div className="extension-dock__bar">
        <button
          aria-controls="extension-dock-body"
          aria-expanded={expanded}
          className="extension-dock__toggle"
          data-testid="extension-dock-toggle"
          title={dock.summaryText}
          type="button"
          onClick={onToggle}
        >
          <span className="extension-dock__summary" data-testid="extension-dock-summary">
            {dock.summaryText}
          </span>
          <span className="extension-dock__chevron" aria-hidden="true">
            {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
          </span>
        </button>
        {onDismiss ? (
          <button
            aria-label="Hide extension status"
            className="extension-dock__dismiss icon-button"
            data-testid="extension-dock-dismiss"
            title="Hide until the extension changes it"
            type="button"
            onClick={(event) => focusComposerAfter(event.currentTarget, onDismiss)}
          >
            <CloseIcon />
          </button>
        ) : null}
      </div>
      {expanded ? (
        <pre
          className="extension-dock__body"
          data-testid="extension-dock-body"
          id="extension-dock-body"
        >
          {dock.bodyText}
        </pre>
      ) : null}
    </div>
  );
}

/** The parts of a question that need help to be read exactly as they are, and the text between. */
export function askedParts(text: string): readonly AskedPart[] {
  const parts: AskedPart[] = [];
  let shown = 0;
  for (const match of text.matchAll(ASKED_PART)) {
    const { 0: found, index, groups = {} } = match;
    const end = index + found.length;
    let part: Omit<AskedPart, "text"> | undefined;
    if (groups.lineEnd) part = { kind: "plain-mark", mark: "\u21b5" };
    else if (groups.tab) part = { kind: "plain-mark", mark: "\u2192" };
    else if (groups.turned) part = { kind: "turned" };
    else if (groups.unseen) {
      const code = groups.unseen.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
      const times = found.length / groups.unseen.length;
      part = { kind: "code-mark", mark: `U+${code}${times > 1 ? ` \u00d7${times}` : ""}` };
    } else if (groups.spaces) {
      // An indent shows by itself, and so does one space between two words.
      const indents = index === 0 || text[index - 1] === "\n";
      const trails = end === text.length || text[end] === "\n" || text[end] === "\r";
      if (found.length > LONG_GAP) part = { kind: "code-mark", mark: `${found.length} spaces` };
      else if (trails || (found.length > 1 && !indents)) part = { kind: "spaces" };
    }
    if (!part) continue;
    if (index > shown) parts.push({ text: text.slice(shown, index) });
    parts.push({ text: found, ...part });
    shown = end;
  }
  if (shown < text.length) parts.push({ text: text.slice(shown) });
  return parts;
}

/** Where to break a text that is longer than a piece: after a space, or else between characters. */
function placeToBreak(text: string): number {
  const start = text.slice(0, PIECE_CHARACTERS + 2);
  const characters = CHARACTERS.segment(start);
  const space = start.lastIndexOf(" ", PIECE_CHARACTERS - 1);
  const wanted = space >= PIECE_CHARACTERS / 2 ? space + 1 : PIECE_CHARACTERS;
  const place = characters.containing(wanted)?.index;
  // One letter with thousands of accents has no such place. Its code points still stay whole.
  return place || wanted - (/^[\udc00-\udfff]/.test(start.slice(wanted)) ? 1 : 0);
}

/**
 * The parts in pieces, each of them ending with a line where that is possible. None is longer than
 * a window can draw without a pause, even when all of the text is one line.
 */
export function inPieces(parts: readonly AskedPart[]): readonly (readonly AskedPart[])[] {
  const pieces: AskedPart[][] = [];
  let piece: AskedPart[] = [];
  let characters = 0;
  const finish = () => {
    if (piece.length > 0) pieces.push(piece);
    piece = [];
    characters = 0;
  };
  const add = (part: AskedPart) => {
    if (characters + part.text.length > PIECE_CHARACTERS) finish();
    piece.push(part);
    characters += part.text.length;
    const full = Math.max(piece.length / PIECE_PARTS, characters / PIECE_CHARACTERS);
    if (full >= 1 || (full >= 0.5 && part.text === "\n")) finish();
  };
  for (const part of parts) {
    let { text } = part;
    // A mark says what all of its part is, so that one stays whole.
    while (part.mark === undefined && text.length > PIECE_CHARACTERS) {
      const place = placeToBreak(text);
      add({ ...part, text: text.slice(0, place) });
      text = text.slice(place);
    }
    add({ ...part, text });
  }
  finish();
  return pieces.length > 0 ? pieces : [[]];
}

/** About how high a piece is, for the scrollbar, until it comes into view. */
function linesOf(parts: readonly AskedPart[]): CSSProperties {
  const ends = parts.filter(({ text }) => text === "\n").length;
  // The last line has height even when it has no newline after it.
  const lines = parts.at(-1)?.text === "\n" ? ends : ends + 1;
  const characters = parts.reduce((sum, { text }) => sum + text.length, 0);
  return { "--lines": Math.max(lines, Math.ceil(characters / 80)) } as CSSProperties;
}

const drawParts = (parts: readonly AskedPart[]) =>
  parts.map(({ text: exact, kind, mark }, index) => {
    if (kind === undefined) return exact;
    if (kind === "turned") return <bdi key={index}>{exact}</bdi>;
    return (
      <span className={`extension-dialog__${kind}`} data-mark={mark} key={index}>
        {exact}
      </span>
    );
  });

/** Drawn and measured once. The pieces that come after it leave it alone. */
const AskedPiece = memo(function AskedPiece({
  parts,
  last,
}: {
  readonly parts: readonly AskedPart[];
  readonly last: boolean;
}) {
  // Measure the end immediately. Wrapped lines there must not move the bottom after a scroll.
  return (
    <span
      className="extension-dialog__piece"
      style={last ? { contentVisibility: "visible" } : linesOf(parts)}
    >
      {drawParts(parts)}
    </span>
  );
});

/** A question has a title, and a message and its step, or choices, which are numbered from 0. */
type TextName = "title" | number;

/** The texts of one question that are on the page to their end. */
interface DrawnTexts {
  readonly requestId: string;
  readonly names: Set<TextName>;
}

/**
 * A text exactly as it was asked. A very long one is drawn piece by piece, so that the app goes on
 * meanwhile, and only once: news from elsewhere does not draw it again. Give each text its own key.
 */
const AskedText = memo(function AskedText({
  text,
  name,
  onDrawn,
}: {
  readonly text: string;
  readonly name: TextName;
  /** Called with its name once all of it is there. */
  readonly onDrawn: (name: TextName) => void;
}) {
  const pieces = useMemo(() => inPieces(askedParts(text)), [text]);
  const [count, setCount] = useState(1);
  const isDrawn = count >= pieces.length;
  useLayoutEffect(() => {
    if (isDrawn) onDrawn(name);
  }, [isDrawn, name, onDrawn]);
  useEffect(() => {
    if (isDrawn) return undefined;
    const timer = window.setTimeout(() => setCount(count + 1));
    return () => window.clearTimeout(timer);
  }, [count, isDrawn]);
  if (pieces.length === 1) return drawParts(pieces[0] ?? []);
  return pieces
    .slice(0, count)
    .map((parts, index) => (
      <AskedPiece key={index} parts={parts} last={index === pieces.length - 1} />
    ));
});

type Scrolls = "no" | "at-start" | "between" | "at-end";

function scrollsOf(
  { scrollTop, clientHeight, scrollHeight }: HTMLElement,
  isDrawn: boolean,
): Scrolls {
  // Both can be a fraction off when the text is zoomed.
  const above = scrollTop > 1;
  const below = !isDrawn || scrollHeight - clientHeight - scrollTop > 1;
  return below ? (above ? "between" : "at-start") : above ? "at-end" : "no";
}

function MoreSign({
  scrolls,
  words,
  id,
}: {
  readonly scrolls: Scrolls;
  readonly words: string;
  readonly id?: string;
}) {
  if (scrolls === "no") return null;
  return (
    <span
      aria-hidden="true"
      className="extension-dialog__more"
      data-shown={scrolls !== "at-end"}
      id={id}
    >
      <ChevronDownIcon />
      {words}
    </span>
  );
}

/** Whether all of a button can be seen, or as much of it as there is room for. */
function isInView(button: HTMLElement, question: HTMLElement): boolean {
  const { top, bottom, height } = button.getBoundingClientRect();
  let [from, to, room] = [0, window.innerHeight, window.innerHeight];
  for (
    let part = button.parentElement;
    part && question.contains(part);
    part = part.parentElement
  ) {
    const around = part.getBoundingClientRect();
    from = Math.max(from, around.top);
    to = Math.min(to, around.bottom);
    room = Math.min(room, around.height);
  }
  // Nothing, or less than nothing, when it is cut off completely.
  const seen = Math.min(bottom, to) - Math.max(top, from);
  // A part of a pixel can be missing when the window is zoomed.
  return seen > 0 && seen >= Math.min(height, room) - 1;
}

/** Where a key scrolls to; undefined for every other key. */
function scrollTarget(key: string, { scrollTop, clientHeight, scrollHeight }: HTMLElement) {
  const line = 40;
  const page = Math.max(line, clientHeight - line);
  switch (key) {
    case "ArrowUp":
      return scrollTop - line;
    case "ArrowDown":
      return scrollTop + line;
    case "PageUp":
      return scrollTop - page;
    case "PageDown":
      return scrollTop + page;
    case "Home":
      return 0;
    case "End":
      return scrollHeight;
    default:
      return undefined;
  }
}

/** Whether another window of the app, such as the command window, lies over this one. */
const isCovered = (dialog: HTMLElement | null) =>
  Array.from(document.querySelectorAll(COVERING_WINDOW)).some((other) => other !== dialog);

export function useIsInFront(dialogRef: RefObject<HTMLElement | null>): boolean {
  // Known from the start, so that it never takes the keyboard from a window over it.
  const [isInFront, setIsInFront] = useState(() => !isCovered(null));
  useLayoutEffect(() => {
    const look = () => setIsInFront(!isCovered(dialogRef.current));
    const holdsWindow = (node: Node) =>
      node instanceof Element &&
      (node.matches(COVERING_WINDOW) || node.querySelector(COVERING_WINDOW));
    look();
    // The whole page is looked through only when a window comes or goes, or begins or ends to wait.
    // It can be a long one.
    const observer = new MutationObserver((changes) => {
      if (
        changes.some(
          ({ type, addedNodes, removedNodes }) =>
            type === "attributes" || [...addedNodes, ...removedNodes].some(holdsWindow),
        )
      )
        look();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-waits"],
    });
    return () => observer.disconnect();
  }, [dialogRef]);
  return isInFront;
}

/** Whether the question lies over this part of the app, which then cannot be of any use. */
function isBehind(element: Element, dialog: HTMLElement): boolean {
  const { left, top, width, height } = element.getBoundingClientRect();
  const seen = document.elementFromPoint(left + width / 2, top + height / 2);
  return seen === null || dialog.parentElement?.contains(seen) === true;
}

/**
 * How long a question has to be there to read, with nothing being pressed, before it can get a yes.
 * A Mac takes two clicks up to half a second apart as a double-click. The rest is for the picture
 * to reach the person's eye.
 */
const SETTLE_MS = 600;
/** These go along with another key, and are no press of their own. */
const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Fn", "Meta", "Shift"]);

/**
 * Tells an answer to this question from a press that was meant for something else: the second click
 * of a double-click, a word being typed, a key held down, or a click made while the app was too
 * busy to show the question. Every such press starts the wait again.
 */
export function useOwnPresses(
  dialogRef: RefObject<HTMLElement | null>,
  requestId: string,
  /** Whether all of the question is on the page, and a step was seen to its end. */
  isThere: boolean,
  isInFront: boolean,
) {
  /** The question that can get a yes, and since when. */
  const [settled, setSettled] = useState<{ readonly id: string; readonly since: number }>();
  const [round, setRound] = useState(0);
  /** When it began. One that began before its button was in view counts as older than any wait. */
  const mousePress = useRef<{ readonly at: number; readonly isOwn: boolean }>(undefined);
  const keyPressAt = useRef<number>(undefined);
  /** The question that the run of clicks going on belongs to, and the last one it did not. */
  const clicksOf = useRef<string>(undefined);
  const clicksNotOf = useRef<string>(undefined);
  const canBeRead = isThere && isInFront;
  const ready = canBeRead && settled?.id === requestId;
  const since = ready ? settled.since : Infinity;
  const waitAgain = useCallback(() => {
    setSettled(undefined);
    setRound((current) => current + 1);
  }, []);

  useEffect(() => {
    let frame = 0;
    let timer = 0;
    const stop = () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
    const start = () => {
      stop();
      setSettled(undefined);
      // Nobody reads a hidden window, so it starts again when the window is back.
      if (!canBeRead || document.visibilityState !== "visible") return;
      // By the second frame the first one, with the question in it, has been drawn.
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          timer = window.setTimeout(
            () => setSettled({ id: requestId, since: performance.now() }),
            SETTLE_MS,
          );
        });
      });
    };
    start();
    document.addEventListener("visibilitychange", start);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", start);
    };
  }, [requestId, canBeRead, round]);

  useLayoutEffect(() => {
    // The press that answered the question before has nothing to do with this one.
    mousePress.current = undefined;
    keyPressAt.current = undefined;
  }, [requestId]);

  const isSeen = useCallback(
    (button: HTMLElement) => dialogRef.current !== null && isInView(button, dialogRef.current),
    [dialogRef],
  );

  useLayoutEffect(() => {
    /** When a press on this began, which is never for a button that is not in view. */
    const beganAt = ({ target, timeStamp }: Event) => {
      const button = target instanceof Element ? target.closest("button") : null;
      return button && isSeen(button) ? timeStamp : -Infinity;
    };
    const noteMouseDown = (event: globalThis.MouseEvent) => {
      const { detail, timeStamp } = event;
      const inTime = timeStamp >= since;
      // The Mac counts the clicks of a run, by the double-click speed the person has set.
      if (detail <= 1) clicksOf.current = isInFront ? requestId : undefined;
      else if (clicksOf.current !== requestId) {
        // It goes on from somewhere else, and is an answer here only once it has paused here.
        if (inTime && clicksNotOf.current === requestId) clicksOf.current = requestId;
        clicksNotOf.current = requestId;
      }
      const isOwn = clicksOf.current === requestId;
      mousePress.current = { at: beganAt(event), isOwn };
      if (!inTime || !isOwn) waitAgain();
    };
    const noteKeyDown = (event: globalThis.KeyboardEvent) => {
      const { key, repeat, metaKey, ctrlKey, target, timeStamp } = event;
      if (MODIFIER_KEYS.has(key)) return;
      if (timeStamp < since) waitAgain();
      const clicks = (key === "Enter" || key === " ") && !metaKey && !ctrlKey;
      if (clicks && !repeat && target instanceof HTMLButtonElement)
        keyPressAt.current = beganAt(event);
    };
    window.addEventListener("mousedown", noteMouseDown, true);
    window.addEventListener("keydown", noteKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", noteMouseDown, true);
      window.removeEventListener("keydown", noteKeyDown, true);
    };
  }, [requestId, isInFront, since, waitAgain, isSeen]);

  /**
   * Whether this press on a button counts. This alone decides it, for the mouse, Enter, Space,
   * VoiceOver and the shortcut. The button has to be in view, or else the press only brings it
   * there. It has to be a press of its own. And a yes has to have begun after the wait, with the
   * button in view, which a no does not need. The app can hear of a press much later than it was
   * made. A key that is held down presses nothing again, and so never gets here.
   */
  const counts = (
    button: HTMLElement,
    { detail, timeStamp }: Pick<MouseEvent, "detail" | "timeStamp">,
    isYes: boolean,
  ): boolean => {
    // Without a mouse it comes from a key, or from VoiceOver, which clicks without any press.
    const press =
      detail === 0
        ? { at: keyPressAt.current ?? timeStamp, isOwn: true }
        : (mousePress.current ?? { at: 0, isOwn: false });
    keyPressAt.current = undefined;
    const inView = isSeen(button);
    if (inView && press.isOwn && (!isYes || press.at >= since)) return true;
    if (!inView) button.scrollIntoView({ block: "nearest" });
    waitAgain();
    return false;
  };
  return { ready, counts };
}

/** The questions of one thread. What a window has shown of them is its own, so give it a key. */
export function ExtensionQuestions({
  ui,
  onRespond,
  onDone,
}: {
  readonly ui: SessionExtensionUiStateRecord | undefined;
  readonly onRespond: (response: HostUiResponse) => void;
  /** Called once the person has answered or closed the last one, and it is off the page. */
  readonly onDone: () => void;
}) {
  const [before, setShown] = useState(() => nextQuestion(undefined, ui));
  const shown = nextQuestion(before, ui);
  if (shown !== before) setShown(shown);
  const { dialog, hasEnded } = shown;
  const requestId = dialog?.requestId;

  useEffect(() => {
    if (requestId === undefined) return undefined;
    const noteSeen = () => {
      if (document.visibilityState !== "visible") return;
      setShown((now) =>
        now.dialog?.requestId === requestId && !now.wasSeen ? { ...now, wasSeen: true } : now,
      );
    };
    noteSeen();
    document.addEventListener("visibilitychange", noteSeen);
    return () => document.removeEventListener("visibilitychange", noteSeen);
  }, [requestId]);

  const hasResponded = useRef(false);
  useEffect(() => {
    // Until the question is off the page it would take the keyboard back.
    if (requestId !== undefined || !hasResponded.current) return;
    hasResponded.current = false;
    onDone();
  }, [requestId]);

  if (!dialog) return null;
  const respond = (response: HostUiResponse) => {
    hasResponded.current = true;
    if ("cancelled" in response) setShown((now) => ({ ...now, isClosed: true }));
    // Nobody waits for an answer to one that is over.
    if (!hasEnded) onRespond(response);
  };
  return (
    <ExtensionDialog
      dialog={dialog}
      hasEnded={hasEnded}
      isNextWaiting={Boolean(ui?.pendingDialogs.length)}
      onRespond={respond}
    />
  );
}

function ExtensionDialog({
  dialog,
  hasEnded,
  isNextWaiting,
  onRespond,
}: {
  readonly dialog: SessionExtensionDialogRecord;
  /** Its time was up, or nobody waited for its answer any more. It takes none, and is closed. */
  readonly hasEnded: boolean;
  readonly isNextWaiting: boolean;
  readonly onRespond: (response: HostUiResponse) => void;
}) {
  const [typed, setTyped] = useState<{ readonly id: string; readonly text: string }>();
  const titleId = useId();
  const bodyId = useId();
  const stepId = useId();
  const moreId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const yesButtonRef = useRef<HTMLButtonElement | null>(null);
  const buttonsRef = useRef<HTMLDivElement | null>(null);
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [titleScrolls, setTitleScrolls] = useState<Scrolls>("no");
  const [scrolls, setScrolls] = useState<Scrolls>("no");
  const { requestId } = dialog;
  const isText = dialog.kind === "confirm";
  const stepText = isText ? dialog.step : undefined;
  const hasStep = stepText !== undefined;
  /** How many texts it has beside its title. */
  const textCount = isText
    ? 1 + Number(hasStep)
    : dialog.kind === "select"
      ? dialog.options.length
      : 0;
  const drawn = useRef<DrawnTexts>({ requestId, names: new Set() });
  const [there, setThere] = useState({ requestId, count: 0 });
  const noteDrawn = useCallback(
    (name: TextName) => {
      if (drawn.current.requestId !== requestId) drawn.current = { requestId, names: new Set() };
      drawn.current.names.add(name);
      setThere({ requestId, count: drawn.current.names.size });
    },
    [requestId],
  );
  const measure = useCallback(() => {
    const [title, content] = [titleRef.current, contentRef.current];
    if (!title || !content) return;
    const names = drawn.current.requestId === requestId ? drawn.current.names : new Set();
    const hasTitle = names.has("title");
    setTitleScrolls(scrollsOf(title, hasTitle));
    setScrolls(scrollsOf(content, names.size - Number(hasTitle) >= textCount));
  }, [requestId, textCount]);
  /** After a scroll, or when something in the question has another size. */
  const lookAgain = useCallback(() => {
    measure();
    // Enter must never press a button that nobody can see.
    const [question, active] = [dialogRef.current, document.activeElement];
    if (question && active instanceof HTMLButtonElement && question.contains(active))
      if (!isInView(active, question)) question.focus({ preventScroll: true });
  }, [measure]);

  const endFrame = useRef(0);
  /** A piece of a long text gets its real height only once it is in view, which moves the end. */
  const scrollToEnd = (scroller: HTMLElement, frames = 8) => {
    scroller.scrollTo(0, scroller.scrollHeight);
    if (frames === 0) return;
    endFrame.current = requestAnimationFrame(() => scrollToEnd(scroller, frames - 1));
  };

  useLayoutEffect(() => {
    // The next question takes this one's place, and has to be read from its own beginning. The
    // dialog scrolls as well when the text is so large that not even two lines of it fit. A text to
    // edit and the choices are new ones for each question, so nothing of the one before stays.
    cancelAnimationFrame(endFrame.current);
    for (const { current } of [dialogRef, titleRef, contentRef]) current?.scrollTo(0, 0);
  }, [requestId]);

  // Once for all the texts that got there together. A list can have thousands of choices.
  useLayoutEffect(measure, [measure, there]);

  useEffect(() => {
    const [title, content] = [titleRef.current, contentRef.current];
    if (!title || !content) return undefined;
    const observer = new ResizeObserver(lookAgain);
    // The text to edit can be made taller by hand, which leaves the box around it as it is.
    for (const element of [title, content, ...content.children]) observer.observe(element);
    return () => observer.disconnect();
  }, [requestId, lookAgain]);

  // What was typed belongs to one question. The app sends the same one again with all its other
  // news, which must not take it away or move the keyboard.
  const draft =
    typed?.id === dialog.requestId
      ? typed.text
      : dialog.kind === "input" || dialog.kind === "editor"
        ? (dialog.initialValue ?? "")
        : "";
  const setDraft = (text: string) => setTyped({ id: dialog.requestId, text });

  const isInFront = useIsInFront(dialogRef);
  /**
   * The keyboard starts on the question itself, and on no button. A space or Enter that belongs to
   * a word being typed elsewhere would press that one. A text to fill in has no such button.
   */
  const takeKeyboard = () =>
    (fieldRef.current ?? dialogRef.current)?.focus({ preventScroll: true });
  useLayoutEffect(() => {
    if (isInFront) takeKeyboard();
  }, [requestId, isInFront]);
  useLayoutEffect(() => fieldRef.current?.setSelectionRange(0, 0), [requestId]);
  const endedRef = useRef<HTMLParagraphElement | null>(null);
  // At four times the size it can be further down than the window shows.
  useLayoutEffect(() => endedRef.current?.scrollIntoView({ block: "nearest" }), [hasEnded]);

  const blurFrame = useRef(0);
  const handleBlur = () => {
    cancelAnimationFrame(blurFrame.current);
    // Known once the click or the key that moved the keyboard is through.
    blurFrame.current = requestAnimationFrame(() => {
      const [question, active] = [dialogRef.current, document.activeElement];
      if (!question || question.contains(active) || isCovered(question)) return;
      const isLost = active === null || active === document.body || isBehind(active, question);
      if (isLost) takeKeyboard();
    });
  };

  const saysMore = scrolls !== "no";

  // A yes, or a choice, is one to all that was asked. So all of it has to be on the page. And
  // nothing is asked any more once the question has ended.
  const isThere = there.requestId === requestId && there.count > textCount && !hasEnded;
  // A step stands below the words, where a small window does not show it at first. So its end has to
  // stay in view for the pause before a yes, once. Then somebody can go back and read it again.
  const [readTo, setReadTo] = useState<string>();
  const isAtEnd = scrolls === "no" || scrolls === "at-end";
  const isRead = !hasStep || isAtEnd || readTo === requestId;
  const { ready, counts } = useOwnPresses(dialogRef, requestId, isThere && isRead, isInFront);
  useEffect(() => {
    if (ready) setReadTo(requestId);
  }, [ready, requestId]);
  const no: HostUiResponse = { requestId, cancelled: true };
  const yes: HostUiResponse = isText ? { requestId, confirmed: true } : { requestId, value: draft };
  /** The way to every answer but Escape, which presses no button and can only say no. */
  const press = (
    button: HTMLElement,
    event: Pick<MouseEvent, "detail" | "timeStamp">,
    response: HostUiResponse,
  ) => {
    if (counts(button, event, response !== no)) onRespond(response);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Escape and Enter belong to the word that is being put together, as in Chinese or Japanese.
    if (event.nativeEvent.isComposing) return;
    cancelAnimationFrame(endFrame.current);
    const submits = (event.metaKey || event.ctrlKey) && event.key === "Enter";
    /** In a list there is nothing yet that it could say yes to. */
    const isYes = dialog.kind !== "select";
    const answers =
      submits ||
      event.key === "Escape" ||
      (event.key === "Enter" && event.target instanceof HTMLButtonElement);
    if (event.repeat && answers) {
      // A key that is still held down answers only the question it was pressed for.
      event.preventDefault();
      return;
    }
    if (event.key === "Tab") {
      // The question itself, or its text after a click there, comes before all that Tab reaches.
      const active = document.activeElement;
      const isFirst =
        active === dialogRef.current || (active === contentRef.current && titleScrolls === "no");
      if (event.shiftKey && isFirst) {
        event.preventDefault();
        buttonsRef.current?.querySelector<HTMLElement>(":scope > :last-child")?.focus();
        return;
      }
      trapDialogFocus(event, dialogRef.current);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onRespond(no);
      return;
    }
    const title = titleRef.current;
    const modified = event.metaKey || event.ctrlKey || event.altKey || event.shiftKey;
    const isArrow = event.key.startsWith("Arrow");
    // The text is moved from anywhere in the question. A title that is too long is moved once the
    // keyboard is on it. In a list the arrows go from choice to choice.
    const onTitle = titleScrolls !== "no" && title !== null && document.activeElement === title;
    const inText = saysMore && (isText || (dialog.kind === "select" && !isArrow));
    const scroller = onTitle ? title : inText ? contentRef.current : null;
    const top = scroller && !modified ? scrollTarget(event.key, scroller) : undefined;
    if (scroller && top !== undefined) {
      event.preventDefault();
      if (event.key === "End") scrollToEnd(scroller);
      else scroller.scrollTo(0, top);
      return;
    }
    if (isArrow && !modified && !fieldRef.current) {
      event.preventDefault();
      const choices = Array.from(
        event.currentTarget.querySelectorAll<HTMLElement>(".extension-dialog__option"),
      );
      const question = event.currentTarget;
      const at = choices.findIndex((choice) => choice === document.activeElement);
      const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
      if (at >= 0) choices[at + step]?.focus();
      else if (!(document.activeElement instanceof HTMLButtonElement))
        (
          choices.find((choice) => isInView(choice, question)) ??
          choices[0] ??
          cancelButtonRef.current
        )?.focus();
      return;
    }
    if (submits && isYes) {
      event.preventDefault();
      if (yesButtonRef.current) press(yesButtonRef.current, event, yes);
    }
  };

  return (
    <div className="extension-dialog-backdrop">
      <div
        aria-describedby={
          // The box stands for its name here, "The step", and the text in it comes after that.
          hasStep ? `${bodyId} ${stepId} ${stepId}-text` : isText ? bodyId : undefined
        }
        aria-labelledby={titleId}
        aria-modal="true"
        className="extension-dialog extension-dialog--bounded"
        data-ready={ready}
        data-testid="extension-dialog"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
        onScroll={lookAgain}
      >
        <div
          className="extension-dialog__title extension-dialog__asked"
          data-scrolls={titleScrolls}
          id={titleId}
          ref={titleRef}
          tabIndex={titleScrolls === "no" ? undefined : 0}
          onScroll={measure}
        >
          <AskedText key={dialog.requestId} text={dialog.title} name="title" onDrawn={noteDrawn} />
        </div>
        <MoreSign scrolls={titleScrolls} words="The title goes on" />
        <div
          className="extension-dialog__content"
          data-scrolls={scrolls}
          ref={contentRef}
          tabIndex={dialog.kind === "confirm" ? -1 : undefined}
          onScroll={lookAgain}
        >
          {dialog.kind === "confirm" ? (
            <p className="extension-dialog__body extension-dialog__asked" id={bodyId}>
              <AskedText
                key={dialog.requestId}
                text={dialog.message}
                name={0}
                onDrawn={noteDrawn}
              />
            </p>
          ) : null}
          {hasStep ? (
            <div aria-label="The step" className="extension-dialog__step" id={stepId} role="group">
              <code className="extension-dialog__asked" id={`${stepId}-text`}>
                <AskedText key={dialog.requestId} text={stepText} name={1} onDrawn={noteDrawn} />
                {stepText === "" ? (
                  <span className="extension-dialog__code-mark" data-mark="empty" />
                ) : null}
                {/* Or else a line break at the very end would not be copied. This one never is. */}
                <br />
              </code>
            </div>
          ) : null}

          {dialog.kind === "select" ? (
            <div className="extension-dialog__options" key={dialog.requestId}>
              {dialog.options.map((option, index) => (
                <button
                  className="extension-dialog__option extension-dialog__asked"
                  key={index}
                  type="button"
                  aria-disabled={!ready}
                  onClick={(event) =>
                    press(event.currentTarget, event, { requestId, value: option })
                  }
                >
                  <AskedText text={option} name={index} onDrawn={noteDrawn} />
                </button>
              ))}
            </div>
          ) : null}

          {dialog.kind === "input" ? (
            <input
              ref={fieldRef}
              className="skills-search"
              placeholder={dialog.placeholder ?? "Enter a value"}
              readOnly={hasEnded}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          ) : null}

          {dialog.kind === "editor" ? (
            <textarea
              key={dialog.requestId}
              ref={fieldRef}
              className="extension-dialog__editor"
              readOnly={hasEnded}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
          ) : null}
        </div>

        <div className="extension-dialog__actions">
          {hasEnded ? (
            <p className="extension-dialog__ended" ref={endedRef} role="alert">
              This question has ended. No answer was taken.
              {isNextWaiting ? " Another question is waiting." : null}
            </p>
          ) : null}
          <MoreSign id={moreId} scrolls={scrolls} words="More below" />
          <div className="extension-dialog__buttons" ref={buttonsRef}>
            <button
              ref={cancelButtonRef}
              className="button button--secondary"
              data-testid="extension-dialog-cancel"
              type="button"
              onClick={(event) => press(event.currentTarget, event, no)}
            >
              {hasEnded ? "Close" : "Cancel"}
            </button>
            {dialog.kind === "select" ? null : (
              <button
                ref={yesButtonRef}
                className="button button--primary"
                data-testid={isText ? "extension-dialog-confirm" : "extension-dialog-submit"}
                type="button"
                aria-describedby={isRead ? undefined : moreId}
                aria-disabled={!ready}
                onClick={(event) => press(event.currentTarget, event, yes)}
              >
                {isText ? "Confirm" : "Submit"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function buildWidgetBlocks(
  widgets: SessionExtensionUiStateRecord["widgets"],
  placement: "aboveComposer" | "belowComposer",
): ExtensionDockBlock[] {
  return widgets
    .filter((widget) => widget.placement === placement)
    .map((widget) => ({
      key: widget.key,
      lines: widget.lines.map((line) => sanitizeDockText(line)),
    }))
    .filter((widget) => widget.lines.some((line) => line.trim().length > 0));
}

function resolveDockSummaryText(
  statuses: readonly { readonly key: string; readonly text: string }[],
  primaryBlocks: readonly ExtensionDockBlock[],
  secondaryBlocks: readonly ExtensionDockBlock[],
): string {
  for (const status of statuses) {
    if (status.text.trim().length > 0) {
      return status.text;
    }
  }

  for (const block of [...primaryBlocks, ...secondaryBlocks]) {
    const summaryLine = block.lines.find((line) => line.trim().length > 0);
    if (summaryLine) {
      return summaryLine;
    }
  }

  return GENERIC_ACTIVE_LABEL;
}

function buildDockBodyText(
  statuses: readonly { readonly key: string; readonly text: string }[],
  primaryBlocks: readonly ExtensionDockBlock[],
  secondaryBlocks: readonly ExtensionDockBlock[],
): string {
  const totalBlocks = statuses.length + primaryBlocks.length + secondaryBlocks.length;
  const needsLabels = totalBlocks > 1;
  const primaryLines = [
    ...statuses.flatMap((status, index) => renderStatusBlock(status, needsLabels, index > 0)),
    ...primaryBlocks.flatMap((block, index) =>
      renderWidgetBlock(block, needsLabels, statuses.length + index > 0),
    ),
  ];
  const secondaryLines = secondaryBlocks.flatMap((block, index) =>
    renderWidgetBlock(block, needsLabels, index > 0),
  );

  if (secondaryLines.length === 0) {
    return primaryLines.join("\n");
  }

  if (primaryLines.length === 0) {
    return secondaryLines.join("\n");
  }

  return [...primaryLines, "", DOCK_SEGMENT_SEPARATOR, "", ...secondaryLines].join("\n");
}

function renderStatusBlock(
  status: { readonly key: string; readonly text: string },
  needsLabel: boolean,
  addLeadingGap: boolean,
): string[] {
  const lines = [`${needsLabel ? `${status.key}: ` : ""}${status.text}`];
  return addLeadingGap ? ["", ...lines] : lines;
}

function renderWidgetBlock(
  block: ExtensionDockBlock,
  needsLabel: boolean,
  addLeadingGap: boolean,
): string[] {
  const lines = needsLabel ? [`${block.key}:`, ...block.lines] : [...block.lines];
  return addLeadingGap ? ["", ...lines] : lines;
}

function sanitizeDockText(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replace(ANSI_ESCAPE_PATTERN, "");
}
