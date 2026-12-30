"""One private, single-caller Drive edit. No path here makes a request of its own."""
import math

from freefall.commands import Command, parse_line


class OneEdit:
    def __init__(self, session):
        self.owner = session
        self.session_id = session.id
        self.frame = None
        self.used = self.sent = False
        self.focus = None

    def begin(self, session, op):
        if op in ("stop", "set_mode", "run_task"):
            self.used = True
        if op == "act":
            if self.used:
                raise ValueError("binding: already consumed")
            self.used = True  # even on denial, cancellation or a lost acknowledgement
            if not self.current(session):
                raise ValueError("binding: no current observation")

    def observe(self, session, frame):
        # The exact object from which Session.call returns seq and jpeg. A
        # second look does not silently transfer an earlier edit to a new view.
        if self.used or self.frame is not None:
            self.used = True
            return
        self.frame = frame
        self.meta = frame.meta.copy()
        self.previous = session.sent_cmd_id
        self.bundle = session.state.get("frontmost_bundle")
        self.changed = session.front_changed_t
        self.table = session.elements.latest
        self.used = not self.current(session)

    def current(self, s, *, sending=False):
        f = self.frame
        if (s is not self.owner or s.id != self.session_id or f is None or s.local
                or s.closing or s.stopping or s.mode != "drive" or s.consent is not True
                or s.status != ("Working" if sending else "Listening")
                or s.frame_hold(f) is not None or s.fresh_after is not None
                or f is not s.ring.newest() or f.meta != self.meta
                or not self.previous or s.sent_cmd_id != self.previous
                or not isinstance(self.bundle, str) or not self.bundle.strip()
                or s.front_changed_t != self.changed
                or s.state.get("frontmost_bundle") != self.bundle
                or s.state.get("keys_bundle") != self.bundle
                or self.table is None or s.elements.latest is not self.table
                or self.table.frame_seq != f.seq or not self.table.fits(f.width, f.height)):
            return False
        # Session.receive validates the client times. Only compare deltas
        # within each clock. The lab cap matches the client's 1500 ms default.
        captured = self.meta.get("captured")
        sent = self.meta.get("client_ts")
        if (self.meta.get("meta_received") is not True
                or any(type(t) not in (float, int) or not math.isfinite(t) for t in (sent, captured))
                or not 0 <= captured <= sent):
            return False
        elapsed = s.clock.now() - f.t
        return 0 <= elapsed and elapsed + (sent - captured) < 1.5

    def matches_field(self, expected):
        f = self.focus
        # The pinned client omits secure on regular fields. Restrict this
        # experiment to a named, ordinary text area also on the observed table.
        if (not isinstance(f, dict) or f.get("after_cmd") != self.previous
                or f.get("bundle") != self.bundle or f.get("keys_bundle") != self.bundle
                or f.get("role") != "AXTextArea" or f.get("secure", False) is not False
                or not isinstance(f.get("title"), str) or not f["title"].strip()):
            return False

        def matches(e):
            return e.get("role") == f["role"] and e.get("title") == f["title"]

        rows = [e for e in self.table.elements.values() if matches(e)]
        return (isinstance(expected, dict) and matches(expected)
                and len(rows) == 1 and rows[0].get("enabled", True) is True)

    async def act(self, session, lines):
        if len(lines) != 1 or not isinstance(lines[0], str):
            raise ValueError("binding: one plain type line required")
        command = parse_line(lines[0])
        if not isinstance(command, Command) or command.verb != "type" or not self.current(session):
            raise ValueError("binding: unverified edit")
        brain = session.brain()
        original = brain.executor.before_send

        def before_send(cmd):
            refusal = original(cmd)
            if refusal:
                return refusal
            # No await between this final check and WireSink's command send.
            if (self.sent or cmd.verb != "type" or not self.current(session, sending=True)
                    or not self.matches_field(cmd.args.get("expect_focus"))):
                return "unverified observation"
            self.sent = True
            return None

        brain.executor.before_send = before_send
        try:
            return await brain.raw(lines, frame=self.frame)
        finally:
            brain.executor.before_send = original
            self.focus = self.frame = None
