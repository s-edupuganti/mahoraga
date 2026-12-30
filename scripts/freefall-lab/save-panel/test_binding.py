"""Each consent guard of the one-use folder selection on its own, without a controller."""
from dataclasses import replace
import unittest

from binding import FolderSelection, Read, Target

TARGET = Target("instance-A", 7, 11, 19, 23, 31, 37, "/Demo/Folder")
BEFORE = Read(TARGET, "last", 2, "com.apple.TextEdit",
              editable=True, secure=False, stopped=False, overwrite=False)
AFTER = replace(BEFORE, started=3)
ANSWERED = 4
DELIVERY = replace(BEFORE, started=5)
ASK = dict(confirm_id="prompt", cmd_id="action")
YES = dict(confirm_id="prompt", approved=True, at=2.5)
COMMAND = dict(cmd_id="action", confirmed=True, line="press return", mode="drive")


class ConsentGuards(unittest.TestCase):
    def setUp(self):
        self.guard = FolderSelection(TARGET, "last", 1, "action", 6)

    def answer(self, ask=ASK, answer=YES):
        return self.guard.answer(ask, answer, BEFORE, AFTER, ANSWERED)

    def test_a_consumed_approval_cannot_be_used_twice(self):
        self.assertTrue(self.answer())
        self.assertTrue(self.guard.deliver(COMMAND, DELIVERY, 5))
        self.assertFalse(self.answer(), "the same yes was accepted again")
        self.assertFalse(self.guard.deliver(COMMAND, DELIVERY, 5))

    def test_a_yes_after_a_no_is_not_accepted(self):
        self.assertFalse(self.answer(answer=dict(YES, approved=False)))
        self.assertFalse(self.answer(), "a later yes replaced the no")
        self.assertFalse(self.guard.deliver(COMMAND, DELIVERY, 5))

    def test_a_request_for_another_command_is_not_accepted(self):
        self.assertFalse(self.answer(ask=dict(ASK, cmd_id="other")))
        self.assertFalse(self.guard.deliver(COMMAND, DELIVERY, 5))

    def test_delivery_needs_a_look_strictly_newer_than_the_approval(self):
        for started, delivered in ((3.5, False), (ANSWERED, False), (4.001, True)):
            with self.subTest(started=started):
                self.setUp()
                self.assertTrue(self.answer())
                look = replace(DELIVERY, started=started)
                self.assertIs(self.guard.deliver(COMMAND, look, 5), delivered)

    def test_delivery_needs_drive(self):
        for mode in ("background", "guide", "dry-run", "Drive", None):
            with self.subTest(mode=mode):
                self.setUp()
                self.assertTrue(self.answer())
                self.assertFalse(self.guard.deliver(dict(COMMAND, mode=mode), DELIVERY, 5))


if __name__ == "__main__":
    unittest.main()
