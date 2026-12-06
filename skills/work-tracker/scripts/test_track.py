import subprocess
import tempfile
import unittest
from pathlib import Path

import track


class TrackerTest(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.root = Path(self.folder.name)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        self.tracker, _, _ = track.init(self.root, "demo")

    def tearDown(self):
        self.folder.cleanup()

    def test_init_is_ignored_once_and_keeps_history(self):
        track.add(self.tracker, "a", "First")
        _, fresh, ignored = track.init(self.root)
        exclude = (self.root / ".git/info/exclude").read_text()
        self.assertTrue(ignored)
        self.assertFalse(fresh)
        self.assertEqual(exclude.split().count(".tracker/"), 1)
        self.assertIn("a", track.fold(track.read(self.tracker)))

    def test_history_only_grows_and_state_is_the_replay(self):
        track.add(self.tracker, "a", "First", status="working")
        track.add(self.tracker, "b", "Branch", parent="a")
        track.change(self.tracker, "b", status="dropped", note="dead end", agent="helper", tokens=track.tokens("1.5k"))
        track.change(self.tracker, "b", tokens=500)
        events = track.read(self.tracker)
        tasks = track.fold(events)
        self.assertEqual(len(events), 5)
        self.assertEqual(tasks["b"]["tokens"], 2000)
        self.assertEqual(tasks["b"]["status"], "dropped")
        self.assertEqual(tasks["b"]["parent"], "a")
        self.assertEqual(tasks["b"]["title"], "Branch")
        self.assertEqual(tasks["b"]["agent"], "helper")
        self.assertIn('"dead end"', (self.tracker / "events.js").read_text())

    def test_bad_ids_are_refused(self):
        track.add(self.tracker, "a", "First")
        for call in (
            lambda: track.add(self.tracker, "a", "Again"),
            lambda: track.add(self.tracker, "c", "Orphan", parent="missing"),
            lambda: track.change(self.tracker, "missing", status="done"),
        ):
            with self.assertRaises(SystemExit):
                call()
        self.assertEqual(len(track.read(self.tracker)), 2)


if __name__ == "__main__":
    unittest.main()
