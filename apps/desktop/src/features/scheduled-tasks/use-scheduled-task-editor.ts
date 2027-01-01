import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { DesktopAppState, ScheduledTaskRecord } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { updateSnapshot } from "../../app/desktop-app-state";
import { useTranslation } from "../../i18n";
import { takeBackRequest } from "../../ui/waiting-window";
import { forgetForm, readKeptForm } from "./kept-task-forms";
import type { ScheduledEditorState } from "./scheduled-task-editor";
import {
  formOfTask,
  inputOf,
  isSavedAs,
  newTaskForm,
  openNewTask,
  openTask,
  type OpenTaskForm,
  type TaskForm,
} from "./scheduled-task-form";

interface OpenEditor {
  readonly editor: ScheduledEditorState;
  /** Another one for each time it is opened, so that it never goes on with the fields of another. */
  readonly id: number;
  readonly opened: OpenTaskForm;
  readonly submitting?: boolean;
  /** Whether it was closed too late to take the save back. */
  readonly hasBegun?: boolean;
  readonly error?: string;
}

const taskIdOf = (editor: ScheduledEditorState) =>
  editor.mode === "edit" ? editor.taskId : undefined;

/** Whether the task of the form, or for a new one any task, has all that is written in it. */
function isSaved(
  editor: ScheduledEditorState,
  form: TaskForm,
  tasks: readonly ScheduledTaskRecord[],
): boolean {
  const taskId = taskIdOf(editor);
  return tasks.some((task) => (!taskId || task.id === taskId) && isSavedAs(form, task));
}

/**
 * The editor of a scheduled task. It can be closed while its save waits, and takes it back then.
 * What is written in it is kept until a task has it.
 */
export function useScheduledTaskEditor({
  api,
  snapshot,
  setSnapshot,
  sayNotDone,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly snapshot: DesktopAppState | null;
  readonly setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>;
  readonly sayNotDone: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<OpenEditor | null>(null);
  const timesOpened = useRef(0);
  const tasks = snapshot?.scheduledTasks ?? [];
  const taskOf = (editor: ScheduledEditorState) => tasks.find(({ id }) => id === taskIdOf(editor));
  /** What comes late is not for an editor that was opened since. */
  const update = (editor: ScheduledEditorState, next: Partial<OpenEditor> | null) =>
    setOpen((current) => (current?.editor === editor ? next && { ...current, ...next } : current));

  const openEditor = (editor: ScheduledEditorState) => {
    const now = Date.now();
    const taskId = taskIdOf(editor);
    const task = taskOf(editor);
    let kept = readKeptForm(taskId);
    // The window can have been closed before it heard that this was saved.
    if (kept && isSaved(editor, kept.form, tasks)) {
      forgetForm(taskId);
      kept = undefined;
    }
    const folder = snapshot?.selectedWorkspaceId || snapshot?.workspaces[0]?.id || "";
    timesOpened.current += 1;
    setOpen({
      editor,
      id: timesOpened.current,
      opened: task
        ? openTask(formOfTask(task, now), kept)
        : openNewTask(
            newTaskForm(folder, now),
            editor.mode === "create" ? editor.prefill?.target : undefined,
            kept,
          ),
    });
  };

  const startOver = () => {
    if (!open) return;
    forgetForm(taskIdOf(open.editor));
    openEditor({ ...open.editor });
  };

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

  const submit = (form: TaskForm) => {
    if (!api || !open) return;
    const { editor } = open;
    const input = inputOf(form, taskOf(editor));
    update(editor, { submitting: true, hasBegun: false, error: undefined });
    updateSnapshot(setSnapshot, () =>
      editor.mode === "edit"
        ? api.updateScheduledTask(editor.taskId, input)
        : api.createScheduledTask(input),
    ).then(
      (state) => {
        // A save that was taken back is answered as well, so only the tasks tell.
        if (isSaved(editor, form, state.scheduledTasks)) forgetForm(taskIdOf(editor), form);
        update(editor, state.lastError ? { submitting: false, error: state.lastError } : null);
      },
      (error: unknown) => {
        update(editor, {
          submitting: false,
          error: error instanceof Error ? error.message : String(error),
        });
        console.error("[renderer] save scheduled task failed", error);
      },
    );
  };

  return { open, openEditor, startOver, close, submit };
}
