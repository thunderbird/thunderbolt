# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Offline CLI installer tests. Run with python3 scripts/test-install.py."""

import hashlib
import json
import os
import platform
import subprocess
import tempfile
import unittest
from pathlib import Path

INSTALLER = Path(__file__).resolve().parents[1] / "install.sh"


def release(tag, published, *, draft=False, prerelease=False):
    return dict(
        tag_name=tag, draft=draft, prerelease=prerelease, published_at=published
    )


class InstallerTest(unittest.TestCase):
    def install(self, pages, *, pretty=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for page, data in enumerate(pages, 1):
                (root / f"page-{page}").write_text(
                    json.dumps(data, indent=2 if pretty else None)
                )
            binary = b"offline installer fixture"
            (root / "binary").write_bytes(binary)
            target = "darwin" if platform.system() == "Darwin" else "linux"
            arch = "arm64" if platform.machine() in {"arm64", "aarch64"} else "x64"
            name = f"thunderbolt-cli-{target}-{arch}"
            (root / "sums").write_text(
                f"{hashlib.sha256(binary).hexdigest()}  {name}\n"
            )
            curl = root / "curl"
            curl.write_text("""#!/bin/sh
while [ "$1" != "-o" ]; do url=$1; shift; done
echo "$url" >> "$HOME/requests"
case "$url" in
  *'&page='*) file=page-${url##*=} ;;
  */SHA256SUMS) file=sums ;;
  */thunderbolt-cli-*) file=binary ;;
  *) exit 1 ;;
esac
cp "$HOME/$file" "$2"
""")
            curl.chmod(0o755)
            env = dict(
                os.environ,
                HOME=directory,
                PATH=f"{directory}:{os.environ['PATH']}",
                THUNDERBOLT_VERSION="",
            )
            result = subprocess.run(
                ["sh", str(INSTALLER)], env=env, capture_output=True, text=True
            )
            requests = (root / "requests").read_text().splitlines()
            if result.returncode == 0:
                self.assertEqual((root / ".local/bin/thunderbolt").read_bytes(), binary)
            return result, requests

    def test_selects_latest_published_stable_release(self):
        latest = release("v1.2.0", "2026-02-01")
        records = [
            release("v2.0.0", "2026-01-01"),
            latest,
            release("v3.0.0", "2026-03-01", prerelease=True),
            release("v4.0.0", "2026-04-01", draft=True),
            release("nightly", "2026-05-01"),
        ]
        for pretty in (True, False):
            with self.subTest(pretty=pretty):
                result, requests = self.install([records], pretty=pretty)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(
                    any("/v1.2.0/thunderbolt-cli-" in url for url in requests)
                )

    def test_reads_next_page_and_ignores_nested_fields(self):
        first = release("nightly", "2026-04-01")
        last = dict(reversed(list(release("1.0.0", "2026-02-01").items())))
        last["assets"] = [release("v9.9.9", "2026-08-01")]
        last["body"] = 'Quoted "tag_name", commas, brackets [] and braces {}'
        result, requests = self.install([[first] * 100, [last]])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(any(url.endswith("page=2") for url in requests))
        self.assertTrue(any("/1.0.0/thunderbolt-cli-" in url for url in requests))

    def test_no_stable_release(self):
        result, requests = self.install([[release("v1.0.0", "2026-01-01", draft=True)]])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("no stable semantic-version release", result.stderr)
        self.assertEqual(len(requests), 1)


if __name__ == "__main__":
    unittest.main()
