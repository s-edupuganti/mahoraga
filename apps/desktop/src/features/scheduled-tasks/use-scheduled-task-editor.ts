import { useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { DesktopAppState } from "../../../contracts/desktop-state";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { updateSnapshot } from "../../app/desktop-app-state";
import { useTranslation } from "../../i18n";
import { takeBackRequest } from "../../ui/waiting-window";
import { forgetForm, isStillKept, keepForm, readKeptForm } from "./kept-task-forms";
import type { ScheduledEditorState } from "./scheduled-task-editor";
import {
  formOfTask,
  inputOf,
  isCreated,
  isSavedAs,
  newTaskForm,
  openNewTask,
  openTask,
  saysTheSame,
  type OpenTaskForm,
  type TaskForm,
} from "./scheduled-task-form";

interface OpenEditor {
  readonly editor: ScheduledEditorState;
  /** Another one for each time it is opened, so that it never goes on with the fields of another. */
  readonly id: number;
  readonly opened: OpenTaskForm;
  /** What was kept then. The form can show it with another time, folder or thread. */
  readonly kept?: OpenTaskForm;
  readonly submitting?: boolean;
  /** Whether it was closed too late to take the save back. */
  readonly hasBegun?: boolean;
  readonly error?: string;
}

const taskIdOf = (editor: ScheduledEditorState) =>
  editor.mode === "edit" ? editor.taskId : undefined;

/**
 * The editor of a scheduled task. It can be closed while its save waits, and takes it back then.
 * What is written in it is kept until its own save is done.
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
    // The form that is being saved stays in front: it takes no changes, and can take the save back.
    if (open?.submitting) return;
    const now = Date.now();
    const taskId = taskIdOf(editor);
    const task = taskOf(editor);
    const saved = task && formOfTask(task, now);
    let kept = readKeptForm(taskId);
    // The window can have been closed before it heard that this was saved.
    if (kept && (saved ? saysTheSame(openTask(saved, kept).form, saved) : isCreated(kept, tasks))) {
      forgetForm(taskId);
      kept = undefined;
    }
    const folder = snapshot?.selectedWorkspaceId || snapshot?.workspaces[0]?.id || "";
    timesOpened.current += 1;
    setOpen({
      editor,
      id: timesOpened.current,
      kept,
      opened: saved
        ? openTask(saved, kept)
        : openNewTask(
            newTaskForm(folder, now),
            editor.mode === "create" ? editor.prefill?.target : undefined,
            kept,
          ),
    });
  };

  /** Whether what is kept is of this editor, or nothing. Another window can have written since. */
  const isOwn = ({ editor, kept }: OpenEditor, form: TaskForm) => {
    const taskId = taskIdOf(editor);
    return (
      !readKeptForm(taskId) ||
      isStillKept(taskId, form) ||
      (kept !== undefined && isStillKept(taskId, kept.form))
    );
  };

  /** What another window wrote since is shown then, and not dropped unseen. */
  const startOver = (form: TaskForm) => {
    if (!open) return;
    if (isOwn(open, form)) forgetForm(taskIdOf(open.editor));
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
    const { start } = open.opened;
    const taskId = taskIdOf(editor);
    const task = taskOf(editor);
    const input = inputOf(form, task);
    // Only a new time chosen in this form asks for another run.
    const runAgain =
      task?.status === "completed" &&
      task.schedule.kind === "once" &&
      form.frequency === "once" &&
      form.onceAt !== start.onceAt;
    const sent = { start, form, tasksBefore: tasks.map(({ id }) => id) };
    if (isOwn(open, form)) keepForm(taskId, sent);
    /** What another window wrote, before or since, stays as it is. */
    const settle = (isSaved: boolean) => {
      if (!isStillKept(taskId, form)) return;
      if (isSaved) forgetForm(taskId);
      else keepForm(taskId, { start, form });
    };
    update(editor, { submitting: true, hasBegun: false, error: undefined });
    updateSnapshot(setSnapshot, () =>
      editor.mode === "edit"
        ? api.updateScheduledTask(editor.taskId, runAgain ? { ...input, status: "active" } : input)
        : api.createScheduledTask(input),
    ).then(
      (state) => {
        // A save that was taken back is answered as well, so only the tasks tell.
        settle(
          taskId
            ? state.scheduledTasks.some((task) => task.id === taskId && isSavedAs(input, task))
            : isCreated(sent, state.scheduledTasks),
        );
        update(editor, state.lastError ? { submitting: false, error: state.lastError } : null);
      },
      (error: unknown) => {
        settle(false);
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
