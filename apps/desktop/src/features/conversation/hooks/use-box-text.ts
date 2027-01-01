import { useLayoutEffect, useRef, type RefObject } from "react";

/**
 * Shows `text` in a message box, which keeps its own history for undo.
 *
 * With `value`, React also writes the text into the box as its default after each key. That ends
 * the step that undo takes back, so it went letter by letter. Here only what the app puts in is
 * written, such as the draft of another thread, or nothing once a message is sent. The history ends
 * with it: redo would put what was typed before into the new text. It also ends when the box holds
 * another `message`, which can read the same as the one before.
 */
export function useBoxText(
  boxRef: RefObject<HTMLTextAreaElement | null>,
  text: string,
  message: unknown,
): void {
  const messageRef = useRef(message);
  const stepsRef = useRef<UndoSteps | undefined>(undefined);
  useLayoutEffect(() => {
    if (!boxRef.current) return undefined;
    const steps = joinUndoSteps(boxRef.current);
    stepsRef.current = steps;
    return steps.end;
  }, [boxRef]);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const isSameMessage = messageRef.current === message;
    messageRef.current = message;
    // The box gives back every line end as "\n".
    if (!box || (isSameMessage && box.value === text.replace(/\r\n?/g, "\n"))) return;
    const hadKeyboard = document.activeElement === box;
    box.value = text;
    // Chromium forgets the history of a box that is taken out of the page, if only for this moment.
    box.parentNode?.insertBefore(box, box.nextSibling);
    if (hadKeyboard) box.focus();
    stepsRef.current?.forget();
  });
}

interface UndoSteps {
  readonly forget: () => void;
  readonly end: () => void;
}

type Edit = "typed" | "deleted" | "deleted ahead" | "other";
/** Also what the app inserts for the person: `execCommand` sends no `beforeinput`. */
const OWN_STEP = { edit: "other", goesOn: false } as const;
const EDITS: Readonly<Record<string, Edit>> = {
  insertText: "typed",
  insertCompositionText: "typed",
  insertLineBreak: "typed",
  deleteContentBackward: "deleted",
  deleteContentForward: "deleted ahead",
};

/**
 * Chromium also ends the step whenever something is removed anywhere in the page, such as a row of
 * the menu over the box or a part of an answer that is being written. So an undo goes on here until
 * it is where that typing began, and a redo until where it ended. What belongs together is what
 * Chromium takes as one step in a page that stands still: it goes on at the same place, and does
 * not turn from typing to deleting.
 */
function joinUndoSteps(box: HTMLTextAreaElement): UndoSteps {
  /** The text at each place where an undo or a redo ends. The box shows `texts[at]`. */
  let texts = [box.value];
  let at = 0;
  let last: { readonly edit: Edit; readonly caret: number } | undefined;
  let next: { readonly edit: Edit; readonly goesOn: boolean } = OWN_STEP;
  let isJoining = false;

  const caret = () => (box.selectionStart === box.selectionEnd ? box.selectionStart : -1);
  const forget = () => {
    texts = [box.value];
    at = 0;
    last = undefined;
  };
  const join = (command: "undo" | "redo") => {
    const find = () =>
      command === "undo"
        ? texts.slice(0, at).lastIndexOf(box.value)
        : texts.indexOf(box.value, at + 1);
    isJoining = true;
    let found = find();
    while (found < 0 && document.execCommand(command)) found = find();
    isJoining = false;
    if (found < 0) forget();
    else at = found;
    last = undefined;
  };

  const beforeInput = ({ inputType, isComposing }: InputEvent) => {
    const edit = EDITS[inputType] ?? "other";
    const isSamePlace = last?.caret === caret() || (isComposing && last?.edit === "typed");
    const isSameKind = edit === last?.edit || edit === "typed";
    const goesOn = isSamePlace && isSameKind && edit !== "other" && last?.edit !== "other";
    next = { edit, goesOn };
  };
  const input = (event: Event) => {
    if (isJoining) return;
    const { inputType } = event as InputEvent;
    if (inputType === "historyUndo") return join("undo");
    if (inputType === "historyRedo") return join("redo");
    if (!next.goesOn) at += 1;
    texts = [...texts.slice(0, at), box.value];
    last = { edit: next.edit, caret: caret() };
    next = OWN_STEP;
  };
  box.addEventListener("beforeinput", beforeInput);
  box.addEventListener("input", input);
  return {
    forget,
    end: () => {
      box.removeEventListener("beforeinput", beforeInput);
      box.removeEventListener("input", input);
    },
  };
}
