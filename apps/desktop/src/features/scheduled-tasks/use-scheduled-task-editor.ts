import { useState, type Dispatch, type SetStateAction } from "react";
import type { CreateScheduledTaskInput, DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { updateSnapshot } from "../../app/desktop-app-state";
import { useTranslation } from "../../i18n";
import { takeBackRequest } from "../../ui/waiting-window";
import type { ScheduledEditorState } from "./scheduled-task-editor";

interface OpenEditor {
  readonly editor: ScheduledEditorState;
  readonly submitting?: boolean;
  /** Whether it was closed too late to take the save back. */
  readonly hasBegun?: boolean;
}

/** The editor of a scheduled task. It can be closed while its save waits, and takes it back then. */
export function useScheduledTaskEditor({
  api,
  setSnapshot,
  sayNotDone,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly sayNotDone: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<OpenEditor | null>(null);
  /** What comes late is not for an editor that was opened since. */
  const update = (editor: ScheduledEditorState, next: Partial<OpenEditor> | null) =>
    setOpen((current) => (current?.editor === editor ? next && { ...current, ...next } : current));

  const close = () => {
    if (!open?.submitting) {
      setOpen(null);
      return;
    }
    const { editor } = open;
    takeBackRequest(
      api,
      () => update(editor, { hasBegun: true }),
      () => {
        update(editor, null);
        sayNotDone(t("taskEditor.notDone"));
      },
    );
  };

  const submit = (input: CreateScheduledTaskInput) => {
    if (!api || !open) return;
    const { editor } = open;
    update(editor, { submitting: true, hasBegun: false });
    updateSnapshot(setSnapshot, () =>
      editor.mode === "edit"
        ? api.updateScheduledTask(editor.taskId, input)
        : api.createScheduledTask(input),
    ).then(
      (state) => update(editor, state.lastError ? { submitting: false } : null),
      (error: unknown) => {
        update(editor, { submitting: false });
        console.error("[renderer] save scheduled task failed", error);
      },
    );
  };

  return {
    open,
    openEditor: (editor: ScheduledEditorState) => setOpen({ editor }),
    close,
    submit,
  };
}
