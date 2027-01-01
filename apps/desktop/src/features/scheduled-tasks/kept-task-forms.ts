import { newTaskForm, isChanged, type OpenTaskForm, type TaskForm } from "./scheduled-task-form";

/**
 * What is written in the form of a scheduled task and not saved yet. Like the language it is the
 * renderer's own, in localStorage, so every window has it and it outlasts a restart.
 */
const keyOf = (taskId: string | undefined) => `pi-gui:scheduled-task-form:v1:${taskId ?? "new"}`;

/**
 * What the storage refused to write, or with null to remove, and what it has instead. Only this
 * window knows it, and it counts until another window writes there.
 */
const refused = new Map<string, { value: string | null; instead: string | null }>();

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch (error) {
    console.error("[renderer] reading what was written for a scheduled task failed", error);
    return null;
  }
}

function read(key: string): string | null {
  const stored = readStored(key);
  const own = refused.get(key);
  return own && own.instead === stored ? own.value : stored;
}

/** Never fails: what the storage refuses is kept here. */
function write(key: string, value: string | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    refused.delete(key);
  } catch (error) {
    refused.set(key, { value, instead: readStored(key) });
    console.error("[renderer] keeping what is written for a scheduled task failed", error);
  }
}

function isForm(value: unknown): value is TaskForm {
  if (!value || typeof value !== "object") return false;
  const read = value as Record<string, unknown>;
  return Object.entries(newTaskForm("", 0)).every(([field, example]) =>
    Array.isArray(example) ? Array.isArray(read[field]) : typeof read[field] === typeof example,
  );
}

export function readKeptForm(taskId: string | undefined): OpenTaskForm | undefined {
  try {
    const kept = JSON.parse(read(keyOf(taskId)) ?? "{}") as Partial<OpenTaskForm>;
    const { start, form, tasksBefore } = kept;
    if (!isForm(start) || !isForm(form)) return undefined;
    return { start, form, ...(Array.isArray(tasksBefore) && { tasksBefore }) };
  } catch (error) {
    console.error("[renderer] what was written for a scheduled task cannot be read", error);
    return undefined;
  }
}

/** A form that says again what it was opened with has nothing to keep. */
export function keepForm(taskId: string | undefined, open: OpenTaskForm): void {
  write(keyOf(taskId), isChanged(open) ? JSON.stringify(open) : null);
}

/** Whether what is kept is lost with this window, because the storage refused it. */
export function isKeptOnlyHere(taskId: string | undefined): boolean {
  const key = keyOf(taskId);
  const own = refused.get(key);
  return own !== undefined && own.value !== null && read(key) === own.value;
}

/** Whether nothing else was written since, here or in another window. */
export function isStillKept(taskId: string | undefined, form: TaskForm): boolean {
  return JSON.stringify(readKeptForm(taskId)?.form) === JSON.stringify(form);
}

export function forgetForm(taskId: string | undefined): void {
  write(keyOf(taskId), null);
}
