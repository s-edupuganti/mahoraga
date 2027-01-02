import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { ScheduledTaskRecord, WorkspaceRecord } from "../../../contracts/desktop-state";
import {
  MAX_SCHEDULE_INTERVAL_MS,
  type ScheduledTaskTarget,
  type Weekday,
} from "../../../contracts/scheduled-tasks";
import { useTranslation } from "../../i18n";
import { trapDialogFocus } from "../../ui/dialog-focus";
import { useWaits } from "../../ui/waiting-window";
import { isKeptOnlyHere, isStillKept, keepForm } from "./kept-task-forms";
import {
  formOfTask,
  isChanged,
  openTask,
  problemsOf,
  type OpenTaskForm,
  type TaskForm,
  type TaskFormProblems,
} from "./scheduled-task-form";

export type ScheduledEditorState =
  | { readonly mode: "create"; readonly prefill?: { readonly target: ScheduledTaskTarget } }
  | { readonly mode: "edit"; readonly taskId: string };

interface ScheduledTaskEditorProps {
  readonly editor: ScheduledEditorState;
  readonly opened: OpenTaskForm;
  readonly tasks: readonly ScheduledTaskRecord[];
  readonly workspaces: readonly WorkspaceRecord[];
  /** Nothing can be changed then: the save would not have it. The text can still be copied. */
  readonly submitting?: boolean;
  /** Whether somebody tried to close it when the save could no longer be taken back. */
  readonly hasBegun?: boolean;
  readonly error?: string;
  readonly onClose: () => void;
  readonly onStartOver: (form: TaskForm) => void;
  readonly onSubmit: (draft: OpenTaskForm) => void;
  readonly onOpenChat?: (target: { workspaceId: string; sessionId: string }) => void;
}

const WEEKDAYS: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6];

/** The first of January 2023 was a Sunday, like day 0 here. */
function weekdayNames(locale: string): readonly string[] {
  const format = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  return WEEKDAYS.map((day) => format.format(Date.UTC(2023, 0, 1 + day)));
}

const problemId = (field: keyof TaskForm) => `scheduled-task-problem-${field}`;

export function ScheduledTaskEditor({
  editor,
  opened,
  tasks,
  workspaces,
  submitting = false,
  hasBegun = false,
  error,
  onClose,
  onStartOver,
  onSubmit,
  onOpenChat,
}: ScheduledTaskEditorProps) {
  const { t, locale } = useTranslation();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const waits = useWaits(submitting, dialogRef);
  const [draft, setDraft] = useState(opened);
  const { start, form } = draft;
  const [problems, setProblems] = useState<TaskFormProblems>({});
  const taskId = editor.mode === "edit" ? editor.taskId : undefined;
  const [isOnlyHere, setIsOnlyHere] = useState(() => isKeptOnlyHere(taskId));
  const task = tasks.find(({ id }) => id === taskId);
  const isFromLastTime = isChanged(opened) && isChanged(draft);
  const workspace = workspaces.find(({ id }) => id === form.workspaceId);
  const threads = (workspace?.sessions ?? []).filter((session) => !session.archivedAt);
  const lastRun = task?.runs.at(-1);
  const chat = task?.target.kind === "existing-thread" ? task.target : lastRun;

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, []);

  const change = (fields: Partial<TaskForm>) => {
    const next = { start, form: { ...form, ...fields } };
    setDraft(next);
    setProblems((current) =>
      Object.fromEntries(Object.entries(current).filter(([field]) => !(field in fields))),
    );
    keepForm(taskId, next);
    setIsOnlyHere(isKeptOnlyHere(taskId));
  };

  const submit = () => {
    const now = Date.now();
    // Validate the edits on today's task. A time or thread left untouched can be out of date.
    const proposed = task ? openTask(formOfTask(task, now), draft) : draft;
    const found = problemsOf(proposed.form, { task, tasks, workspaces, now });
    const [first] = Object.keys(found);
    if (!first) {
      setProblems(found);
      onSubmit(draft);
      return;
    }
    // The destination may have changed elsewhere. Show it before focusing a newly visible field,
    // and count a choice to go back to the old destination as an edit.
    flushSync(() => {
      if (task && (found.workspaceId || found.sessionId)) {
        setDraft(proposed);
        if (isStillKept(taskId, form)) keepForm(taskId, proposed);
        setIsOnlyHere(isKeptOnlyHere(taskId));
      }
      setProblems(found);
    });
    dialogRef.current?.querySelector<HTMLElement>(`[data-field="${first}"]`)?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") {
      trapDialogFocus(event, dialogRef.current);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    }
  };

  const describedBy = (field: keyof TaskForm) => problems[field] && problemId(field);
  const control = (field: keyof TaskForm) => ({
    "data-field": field,
    "aria-invalid": problems[field] !== undefined,
    "aria-describedby": describedBy(field),
  });
  const problem = (field: keyof TaskForm) =>
    problems[field] ? (
      <p className="scheduled-editor__problem" id={problemId(field)}>
        {t(problems[field], { max: MAX_SCHEDULE_INTERVAL_MS / 60_000 })}
      </p>
    ) : null;
  const labelled = (label: string, field: keyof TaskForm, children: ReactNode) => (
    <div className="scheduled-editor__field">
      <label>
        <span>{label}</span>
        {children}
      </label>
      {problem(field)}
    </div>
  );
  const choice = (kind: TaskForm["targetKind"], label: string) => (
    <label className="scheduled-editor__choice">
      <input
        type="radio"
        name="scheduled-target"
        disabled={submitting}
        checked={form.targetKind === kind}
        onChange={() => change({ targetKind: kind })}
      />
      {label}
    </label>
  );

  return (
    <div className="scheduled-editor-backdrop" onClick={onClose}>
      <div
        className="scheduled-editor"
        data-waits={waits}
        data-testid="scheduled-task-editor"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="scheduled-editor-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <header className="scheduled-editor__header">
          <h2 id="scheduled-editor-title">
            {editor.mode === "edit" ? t("taskEditor.edit") : t("taskEditor.create")}
          </h2>
          <button
            className="icon-button"
            type="button"
            aria-label={t("taskEditor.close")}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        {isFromLastTime ? (
          <div className="scheduled-editor__kept">
            <p>{task ? t("taskEditor.keptChanges") : t("taskEditor.kept")}</p>
            <button
              className="button button--secondary"
              type="button"
              disabled={submitting}
              onClick={() => onStartOver(form)}
            >
              {task ? t("taskEditor.undoChanges") : t("taskEditor.startOver")}
            </button>
          </div>
        ) : null}

        {isOnlyHere ? (
          <p className="scheduled-editor__error" role="alert">
            {t("taskEditor.notStored")}
          </p>
        ) : null}

        {labelled(
          t("taskEditor.title"),
          "title",
          <input
            {...control("title")}
            readOnly={submitting}
            data-testid="scheduled-task-title"
            value={form.title}
            onChange={(event) => change({ title: event.target.value })}
            placeholder={t("taskEditor.titleExample")}
          />,
        )}
        {labelled(
          t("taskEditor.instruction"),
          "instruction",
          <textarea
            {...control("instruction")}
            readOnly={submitting}
            data-testid="scheduled-task-instruction"
            value={form.instruction}
            onChange={(event) => change({ instruction: event.target.value })}
            placeholder={t("taskEditor.instructionExample")}
            rows={5}
          />,
        )}
        {labelled(
          t("taskEditor.workspace"),
          "workspaceId",
          <select
            disabled={submitting}
            {...control("workspaceId")}
            data-testid="scheduled-task-workspace"
            value={workspace?.id ?? ""}
            onChange={(event) => change({ workspaceId: event.target.value, sessionId: "" })}
          >
            {workspace ? null : <option value="">{t("taskEditor.selectWorkspace")}</option>}
            {workspaces.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>,
        )}

        <fieldset className="scheduled-editor__field">
          <legend>{t("taskEditor.runsIn")}</legend>
          {choice("new-thread", t("taskEditor.newThread"))}
          {choice("existing-thread", t("taskEditor.existingThread"))}
          {form.targetKind === "existing-thread" ? (
            <select
              disabled={submitting}
              {...control("sessionId")}
              aria-label={t("taskEditor.existingThread")}
              data-testid="scheduled-task-session"
              value={threads.some(({ id }) => id === form.sessionId) ? form.sessionId : ""}
              onChange={(event) => change({ sessionId: event.target.value })}
            >
              <option value="">{t("taskEditor.selectThread")}</option>
              {threads.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.title}
                </option>
              ))}
            </select>
          ) : null}
          {form.targetKind === "existing-thread" ? problem("sessionId") : null}
        </fieldset>

        {labelled(
          t("taskEditor.frequency"),
          "frequency",
          <select
            disabled={submitting}
            data-testid="scheduled-task-frequency"
            value={form.frequency}
            onChange={(event) => change({ frequency: event.target.value as TaskForm["frequency"] })}
          >
            <option value="daily">{t("taskEditor.daily")}</option>
            <option value="weekly">{t("taskEditor.weekly")}</option>
            <option value="interval">{t("taskEditor.interval")}</option>
            <option value="once">{t("taskEditor.once")}</option>
          </select>,
        )}

        {form.frequency === "once"
          ? labelled(
              t("taskEditor.onceAt"),
              "onceAt",
              <input
                {...control("onceAt")}
                readOnly={submitting}
                data-testid="scheduled-task-once-at"
                type="datetime-local"
                value={form.onceAt}
                onChange={(event) => change({ onceAt: event.target.value })}
              />,
            )
          : null}
        {form.frequency === "daily" || form.frequency === "weekly"
          ? labelled(
              t("taskEditor.time"),
              "clock",
              <input
                {...control("clock")}
                readOnly={submitting}
                data-testid="scheduled-task-time"
                type="time"
                value={form.clock}
                onChange={(event) => change({ clock: event.target.value })}
              />,
            )
          : null}
        {form.frequency === "weekly" ? (
          <fieldset className="scheduled-editor__field" aria-describedby={describedBy("days")}>
            <legend>{t("taskEditor.days")}</legend>
            <div className="scheduled-editor__days">
              {weekdayNames(locale).map((name, index) => {
                const day = WEEKDAYS[index]!;
                const selected = form.days.includes(day);
                return (
                  <button
                    className={`scheduled-editor__day${selected ? " scheduled-editor__day--active" : ""}`}
                    data-field={index === 0 ? "days" : undefined}
                    key={day}
                    type="button"
                    aria-pressed={selected}
                    disabled={submitting}
                    onClick={() =>
                      change({
                        days: WEEKDAYS.filter((other) =>
                          other === day ? !selected : form.days.includes(other),
                        ),
                      })
                    }
                  >
                    {name}
                  </button>
                );
              })}
            </div>
            {problem("days")}
          </fieldset>
        ) : null}
        {form.frequency === "interval"
          ? labelled(
              t("taskEditor.minutes"),
              "minutes",
              <input
                {...control("minutes")}
                readOnly={submitting}
                data-testid="scheduled-task-interval"
                type="number"
                min={1}
                max={MAX_SCHEDULE_INTERVAL_MS / 60_000}
                value={form.minutes}
                onChange={(event) => change({ minutes: event.target.value })}
              />,
            )
          : null}

        <p className="scheduled-editor__hint">{t("scheduledTasks.whenTheyRun")}</p>

        {error ? <p className="scheduled-editor__error">{error}</p> : null}

        <div className="scheduled-editor__actions">
          <span role="status">{submitting && hasBegun ? t("taskEditor.begun") : null}</span>
          {chat && onOpenChat ? (
            <button
              className="button button--secondary"
              type="button"
              onClick={() =>
                onOpenChat({ workspaceId: chat.workspaceId, sessionId: chat.sessionId })
              }
            >
              {t("taskEditor.openChat")}
            </button>
          ) : null}
          <button className="button button--secondary" type="button" onClick={onClose}>
            {t("taskEditor.cancel")}
          </button>
          <button
            className="button button--primary"
            data-testid="scheduled-task-save"
            type="button"
            disabled={submitting}
            onClick={submit}
          >
            {editor.mode === "edit" ? t("taskEditor.save") : t("taskEditor.createIt")}
          </button>
        </div>
      </div>
    </div>
  );
}
