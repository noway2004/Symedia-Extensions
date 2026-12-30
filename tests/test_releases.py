import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import publish_releases as pub


class Releases(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "dist").mkdir()
        (self.root / "releases").mkdir()
        self.tag = "demo-v1.2.3"
        self.name = "org.symedia.demo-1.2.3.smpkg"
        self.note = self.root / "releases" / (self.tag + ".md")
        self.note.write_text("Update notes", encoding="utf8")
        data = b"test"
        digest = hashlib.sha256(data).hexdigest()
        (self.root / "dist" / self.name).write_bytes(data)
        entry = dict(name="Demo", id="org.symedia.demo", version="1.2.3", sha256=digest,
                     size=len(data), download_url=f"https://github.com/test/repo/releases/download/{self.tag}/{self.name}")
        (self.root / "index.json").write_text(json.dumps(dict(entries=[entry])), encoding="utf8")
        self.release = dict(tag_name=self.tag, assets=[dict(name=self.name, digest="sha256:" + digest)])

    @patch.object(pub, "gh")
    def test_new_version(self, gh):
        gh.side_effect = ["[[]]", "", json.dumps(self.release)]
        pub.publish("test/repo", "abc123", self.root)
        call = gh.call_args_list[1].args
        self.assertEqual(call[:3], ("release", "create", self.tag))
        self.assertIn(str(self.note), call)
        self.assertEqual([x for x in call if x.endswith(".smpkg")], [str(self.root / "dist" / self.name)])

    @patch.object(pub, "gh")
    def test_existing_version(self, gh):
        gh.return_value = json.dumps([[self.release]])
        pub.publish("test/repo", "abc123", self.root)
        self.assertEqual(gh.call_count, 1)

    @patch.object(pub, "gh")
    def test_never_replace_changed_asset(self, gh):
        self.release["assets"][0]["digest"] = "different"
        gh.return_value = json.dumps([[self.release]])
        with self.assertRaises(ValueError):
            pub.publish("test/repo", "abc123", self.root)
        self.assertEqual(gh.call_count, 1)

    @patch.object(pub, "gh")
    def test_empty_notes(self, gh):
        self.note.write_text("", encoding="utf8")
        gh.return_value = "[[]]"
        with self.assertRaises(ValueError):
            pub.publish("test/repo", "abc123", self.root)
        self.assertEqual(gh.call_count, 1)
