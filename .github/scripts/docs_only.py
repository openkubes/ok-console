"""Only a verified, nonempty documentation push to main may skip full CI."""

import os
from pathlib import Path
import re
import subprocess


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.PIPE, timeout=30)


def allowed(path):
    # Contracts and evidence can be executable test inputs, even as Markdown.
    if b"contract" in path.lower():
        return False
    return (
        path == b"README.md"
        or re.fullmatch(rb"docs/(architecture|development|security)/[^/]+\.md", path)
        or re.fullmatch(rb"docs/images/[^/]+\.(png|jpe?g|webp|gif|svg|avif)", path)
    )


def docs_only(before, after):
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) and sha != "0" * 40
               for sha in (before, after)):
        return False
    try:
        if git("rev-parse", "HEAD").strip() != after.encode():
            return False
        git("merge-base", "--is-ancestor", before, after)
        # Compare both endpoints, including both sides of any rename. Also
        # reject mixed pushes that reverted a code edit before the final commit.
        flags = ["--raw", "--no-renames", "-z"]
        net = git("diff", *flags, before, after, "--")
        # Walk all newly reachable commits, comparing each merge to its base.
        history = git("log", "--diff-merges=first-parent",
                      "--format=", *flags, before + ".." + after, "--")
    except (OSError, subprocess.SubprocessError):
        return False

    for raw in (net, history):
        if not raw.endswith(b"\0"):
            return False
        fields = raw[:-1].split(b"\0")
        if len(fields) % 2:
            return False
        for metadata, path in zip(fields[::2], fields[1::2]):
            if not re.fullmatch(rb":(000000|100644) (000000|100644) [0-9a-f]+ [0-9a-f]+ [AMD]", metadata):
                return False
            if not allowed(path):
                return False
    return True


if __name__ == "__main__":
    if docs_only(os.environ.get("BEFORE", ""), os.environ.get("AFTER", "")):
        with Path(os.environ["GITHUB_OUTPUT"]).open("a", encoding="utf-8") as output:
            output.write("docs_only=true\n")
    else:
        print("Full CI required")
