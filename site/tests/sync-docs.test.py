# SPDX-License-Identifier: LicenseRef-PanCode-1.0
# SPDX-FileCopyrightText: 2026 Anthony Kougkas
"""Regression checks for tree snapshots and immutable release sources."""
import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "sync-docs.py"


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="pancode-docs-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.site = self.root / "site"
        self.site.mkdir()
        self.guide = self.root / "docs/guide/start.md"
        self.guide.parent.mkdir(parents=True)
        self.guide.write_text("# Start\n\n## Run PanCode\n\nRun `pancode`.\n\n## Internals\n\nPrivate development detail.\n")
        (self.root / "package.json").write_text('{"version":"1.0.0"}')
        (self.site / "product.json").write_text('{"version":"1.0.0"}')
        (self.site / "public-docs.json").write_text(json.dumps([{
            "source": "docs/guide/start.md", "path": "README.md", "title": "Start", "excerpt": "Open PanCode.",
            "group": "Start", "sections": ["Run PanCode"],
        }]))
        self.git("init", "--initial-branch=main")
        self.git("config", "user.name", "PanCode snapshot test")
        self.git("config", "user.email", "snapshot-test@example.invalid")
        self.git("add", ".")
        self.git("commit", "-m", "source")
        spec = importlib.util.spec_from_file_location("pancode_sync_docs", SCRIPT)
        self.module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.module)
        self.module.SITE = self.site
        self.module.ROOT = self.root
        self.module.CONTENT = self.site / "content"
        self.module.DEST = self.site / "content/docs"
        self.module.INDEX = self.site / "content/index.json"
        self.module.MANIFEST = self.site / "content/docs-manifest.json"

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.root, stderr=subprocess.PIPE).decode().strip()

    def test_tree_snapshot_names_no_commit_and_tracks_current_files(self):
        self.module.sync("tree")
        source = json.loads(self.module.MANIFEST.read_text())["source"]
        self.assertEqual(source, {"version": "1.0.0", "ref": "main", "mode": "tree"})
        self.git("add", ".")
        self.git("commit", "-m", "generated public docs")
        self.module.check()
        self.assertNotIn("Private development detail", (self.module.DEST / "README.md").read_text())
        self.guide.write_text(self.guide.read_text().replace("Run `pancode`.", "Run `pancode gui --open`."))
        with self.assertRaisesRegex(ValueError, "documentation drift"):
            self.module.check()

    def test_tree_snapshot_ends_at_the_first_release(self):
        self.module.sync("tree")
        (self.site / "product.json").write_text('{"version":"1.0.0","publishedVersion":"1.0.0"}')
        with self.assertRaisesRegex(ValueError, "only before the first release"):
            self.module.check()

    def test_generated_bytes_and_search_index_are_validated(self):
        self.module.sync("tree")
        (self.module.DEST / "README.md").write_text("tampered content")
        with self.assertRaisesRegex(ValueError, "documentation drift"):
            self.module.check()
        self.module.sync("tree")
        self.module.INDEX.write_text("[]")
        with self.assertRaisesRegex(ValueError, "search index"):
            self.module.check()

    def test_repository_snapshot_is_immutable_without_a_release_tag(self):
        commit = self.git("rev-parse", "HEAD")
        self.module.sync("repository", commit)
        source = json.loads(self.module.MANIFEST.read_text())["source"]
        self.assertEqual(source["mode"], "repository")
        self.assertEqual(source["ref"], commit)
        self.guide.write_text("# Later working content\n")
        self.module.check()
        manifest = json.loads(self.module.MANIFEST.read_text())
        manifest["files"][0]["sourceSha256"] = "0" * 64
        self.module.MANIFEST.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "source manifest"):
            self.module.check()

    def test_repository_snapshot_accepts_same_line_rc_and_rejects_other_lines(self):
        (self.root / "package.json").write_text('{"version":"1.0.0-rc.2"}')
        self.git("add", "package.json")
        self.git("commit", "-m", "rc2")
        rc_commit = self.git("rev-parse", "HEAD")
        self.module.sync("repository", rc_commit)
        source = json.loads(self.module.MANIFEST.read_text())["source"]
        self.assertEqual(source["version"], "1.0.0")
        self.module.check()
        (self.root / "package.json").write_text('{"version":"1.0.1-rc.1"}')
        self.git("add", "package.json")
        self.git("commit", "-m", "next rc")
        next_commit = self.git("rev-parse", "HEAD")
        with self.assertRaisesRegex(ValueError, "differs from site version"):
            self.module.sync("repository", next_commit)

    def test_release_snapshot_ignores_later_working_tree_changes(self):
        self.git("tag", "v1.0.0")
        self.module.sync("release", "v1.0.0")
        self.guide.write_text("# Different content\n")
        self.module.check()
        with self.assertRaisesRegex(ValueError, "require --source-ref"):
            self.module.sync("release", "main")

    def test_public_summary_retains_pinned_source_and_detects_edits(self):
        commit = self.git("rev-parse", "HEAD")
        catalog_path = self.site / "public-docs.json"
        catalog = json.loads(catalog_path.read_text())
        catalog[0].pop("sections")
        catalog[0]["summary"] = "start.md"
        catalog_path.write_text(json.dumps(catalog))
        summary = self.site / "content/doc-summaries/start.md"
        summary.parent.mkdir(parents=True)
        summary.write_text("## Your first task\n\nAsk PanCode to inspect the tests.\n")
        self.module.sync("repository", commit)
        generated = (self.module.DEST / "README.md").read_text()
        self.assertIn("Your first task", generated)
        self.assertNotIn("Private development detail", generated)
        self.guide.write_text("# Later source changes\n")
        self.module.check()
        summary.write_text("## Different public advice\n")
        with self.assertRaisesRegex(ValueError, "documentation drift"):
            self.module.check()

    def test_summary_and_upstream_sources_cannot_escape_public_boundary(self):
        catalog_path = self.site / "public-docs.json"
        catalog = json.loads(catalog_path.read_text())
        catalog[0]["summary"] = "../private.md"
        catalog_path.write_text(json.dumps(catalog))
        with self.assertRaisesRegex(ValueError, "invalid public summary"):
            self.module.sync("tree")
        catalog[0].pop("summary")
        catalog[0]["source"] = "docs/guide/private/notes.md"
        catalog_path.write_text(json.dumps(catalog))
        with self.assertRaisesRegex(ValueError, "not a public user guide"):
            self.module.sync("tree")


if __name__ == "__main__":
    unittest.main()
