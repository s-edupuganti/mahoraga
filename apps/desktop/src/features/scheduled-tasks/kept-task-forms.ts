import { newTaskForm, isChanged, type OpenTaskForm, type TaskForm } from "./scheduled-task-form";

/**
 * What is written in the form of a scheduled task and not saved yet. Like the language it is the
 * renderer's own, in localStorage, so every window has it and it outlasts a restart.
 */
const keyOf = (taskId: string | undefined) => `pi-gui:scheduled-task-form:v1:${taskId ?? "new"}`;

function isForm(value: unknown): value is TaskForm {
  if (!value || typeof value !== "object") return false;
  const read = value as Record<string, unknown>;
  return Object.entries(newTaskForm("", 0)).every(([field, example]) =>
    Array.isArray(example) ? Array.isArray(read[field]) : typeof read[field] === typeof example,
  );
}

export function readKeptForm(taskId: string | undefined): OpenTaskForm | undefined {
  try {
    const kept = JSON.parse(localStorage.getItem(keyOf(taskId)) ?? "{}") as Partial<OpenTaskForm>;
    return isForm(kept.start) && isForm(kept.form)
      ? { start: kept.start, form: kept.form }
      : undefined;
  } catch (error) {
    console.error("[renderer] reading what was written for a scheduled task failed", error);
    return undefined;
  }
}

/** A form that says again what it was opened with has nothing to keep. */
export function keepForm(taskId: string | undefined, open: OpenTaskForm): void {
  try {
    if (isChanged(open)) localStorage.setItem(keyOf(taskId), JSON.stringify(open));
    else localStorage.removeItem(keyOf(taskId));
  } catch (error) {
    console.error("[renderer] keeping what is written for a scheduled task failed", error);
  }
}

/** With `form` only if nothing else was written since, here or in another window. */
export function forgetForm(taskId: string | undefined, form?: TaskForm): void {
  const kept = form && readKeptForm(taskId);
  if (kept && JSON.stringify(kept.form) !== JSON.stringify(form)) return;
  localStorage.removeItem(keyOf(taskId));
}
