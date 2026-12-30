"""An isolated client's one-use check for the nested folder-selection step only."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Target:
    # These must be independently observed, opaque identities. The current
    # controller's title, role, bundle and table number cannot supply them.
    controller: str
    process: int
    document: int
    window: int
    save_panel: int
    path_sheet: int
    path_field: int
    folder: str

    def complete(self):
        ids = (self.process, self.document, self.window, self.save_panel, self.path_sheet, self.path_field)
        return (
            isinstance(self.controller, str) and bool(self.controller.strip())
            and isinstance(self.folder, str) and self.folder.startswith("/")
            and all(type(value) is int and value > 0 for value in ids)
        )


@dataclass(frozen=True)
class Read:
    target: Target | None
    after: str
    started: float
    app: str
    editable: bool
    secure: bool
    stopped: bool
    overwrite: bool


class FolderSelection:
    """Bind one intended action. Never substitute an approval for native evidence."""

    def __init__(self, target, after, finished, command, deadline):
        self.target, self.after, self.finished = target, after, finished
        self.command, self.deadline = command, deadline
        self.used = False
        self.approved = False

    def current(self, read, now):
        return (
            isinstance(read, Read) and isinstance(self.target, Target) and self.target.complete()
            and isinstance(read.target, Target) and read.target.complete() and read.target == self.target
            and read.app == "com.apple.TextEdit" and read.after == self.after
            and read.editable is True and read.secure is False
            and read.stopped is False and read.overwrite is False
            and self.finished <= read.started <= now < self.deadline
        )

    def answer(self, request, answer, before, after, now):
        if self.used:
            return False
        self.used = True
        self.approved = (
            isinstance(self.command, str) and bool(self.command)
            and isinstance(self.after, str) and bool(self.after) and self.command != self.after
            and request.get("cmd_id") == self.command
            and isinstance(request.get("confirm_id"), str) and bool(request["confirm_id"].strip())
            and request["confirm_id"] == answer.get("confirm_id")
            and answer.get("approved") is True and type(answer.get("at")) in (int, float)
            and self.current(before, now)
            and self.current(after, now) and before.started <= answer["at"] < after.started
        )
        self.answered_at = now
        return self.approved

    def deliver(self, command, read, now):
        approved, self.approved = self.approved, False
        return (
            approved and command.get("confirmed") is True
            and command.get("cmd_id") == self.command and command.get("line") == "press return"
            and command.get("mode") == "drive" and self.current(read, now)
            and read.started > self.answered_at
        )
