"""Regression cases for the main-push classifier, using isolated Git history."""

import os
from pathlib import Path
import tempfile
import unittest

from docs_only import allowed, docs_only, git


class DocsOnly(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        git("init", "-q", "-b", "main")
        git("config", "user.name", "CI")
        git("config", "user.email", "ci@example.invalid")
        git("config", "commit.gpgsign", "false")
        git("config", "core.hooksPath", os.devnull)
        self.base = self.commit("README.md", "start")

    def commit(self, name, text="new"):
        path = Path(name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        git("add", "-A")
        git("commit", "-qm", "test")
        return git("rev-parse", "HEAD").decode().strip()

    def test_allowlist(self):
        for name in (b"README.md", b"docs/architecture/design.md", b"docs/development/setup.md",
                     b"docs/security/access.md", b"docs/images/tour.gif"):
            self.assertTrue(allowed(name), name)
        for name in (b"src/ui.ts", b"docs/architecture/metrics-contract.md",
                     b"contracts/presentation/v0alpha1/README.md",
                     b"deploy/helm/openkubes-console/README.md", b"package.json",
                     b"pnpm-lock.yaml", b".github/workflows/verify.yaml", b"docs/evidence/test.md",
                     b"docs/images/x.js", b"docs/development/sub/test.md", b"docs/new.md"):
            self.assertFalse(allowed(name), name)

    def test_single_and_multiple_commits(self):
        self.assertTrue(docs_only(self.base, self.commit("README.md")))
        self.assertTrue(docs_only(self.base, self.commit("docs/images/a b.gif")))

    def test_mixed_single_commit(self):
        Path("package.json").write_text("{}")
        self.assertFalse(docs_only(self.base, self.commit("README.md")))

    def test_merge_against_base(self):
        git("switch", "-qc", "feature")
        self.commit("docs/security/notice.md")
        git("switch", "-q", "main")
        git("merge", "-q", "--no-ff", "-m", "merge", "feature")
        self.assertTrue(docs_only(self.base, git("rev-parse", "HEAD").decode().strip()))

    def test_reverted_code_on_merged_branch(self):
        git("switch", "-qc", "feature")
        self.commit("app.ts")
        Path("app.ts").unlink()
        self.commit("README.md")
        git("switch", "-q", "main")
        git("merge", "-q", "--no-ff", "-m", "merge", "feature")
        self.assertFalse(docs_only(self.base, git("rev-parse", "HEAD").decode().strip()))

    def test_code_before_last_docs_commit_and_reverted_code(self):
        self.commit("src/app.ts")
        self.assertFalse(docs_only(self.base, self.commit("README.md")))
        Path("src/app.ts").unlink()
        self.assertFalse(docs_only(self.base, self.commit("README.md", "final")))

    def test_rename_from_code(self):
        before = self.commit("src/app.ts")
        Path("src/app.ts").rename("README.md")
        self.assertFalse(docs_only(before, self.commit("README.md")))

    def test_no_net_change(self):
        self.commit("README.md")
        self.assertFalse(docs_only(self.base, self.commit("README.md", "start")))

    def test_non_regular_files(self):
        Path("README.md").chmod(0o755)
        self.assertFalse(docs_only(self.base, self.commit("README.md")))
        Path("README.md").unlink()
        Path("README.md").symlink_to("another.md")
        self.assertFalse(docs_only(self.base, self.commit("docs/security/notice.md")))

    def test_empty_unknown_mismatched_and_divergent_ranges(self):
        tip = self.commit("README.md")
        for before in ("", "0" * 40, "invalid", "f" * 40, tip):
            self.assertFalse(docs_only(before, tip))
        self.assertFalse(docs_only(self.base, self.base))
        git("switch", "-qc", "other", self.base)
        self.assertFalse(docs_only(tip, self.commit("README.md", "other")))


if __name__ == "__main__":
    unittest.main()
