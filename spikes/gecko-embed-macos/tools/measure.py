#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Measure startup time and memory of the host-tauri app.

Launches the app several times against a page served from 127.0.0.1 (so the
network doesn't skew results), reads the `[timing]` marks the app prints, and
after the last run sums the memory footprint of every process the app owns:
its own process tree (Gecko's children) plus any WebKit XPC processes started
after launch (WKWebView's, which launchd parents).

    tools/measure.py --label gecko   <path to .app/Contents/MacOS/gecko-tauri-host>
    tools/measure.py --label webview <path to target/release/gecko-tauri-host>
"""

import argparse
import http.server
import json
import os
import re
import signal
import statistics
import subprocess
import sys
import threading
import time

PAGE = b"""<!doctype html><html><head><meta charset=utf-8><title>Measure</title>
<style>body{font:16px -apple-system,sans-serif;margin:40px;max-width:720px}</style>
</head><body><h1>Startup and memory probe</h1>
""" + b"<p>" + b"A short paragraph of plain text to lay out and paint. " * 40 + b"</p>" * 20 + b"""
</body></html>"""

MARKS = ["main", "gecko_ready", "tauri_ready", "browser_open", "page_loaded"]


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(PAGE)))
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, *args):
        pass


def serve():
    """Serve PAGE on an ephemeral port; return its URL."""
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return f"http://127.0.0.1:{server.server_address[1]}/"


def processes():
    """(pid, ppid, start epoch seconds, command) for every process."""
    out = subprocess.run(
        ["ps", "-axo", "pid=,ppid=,lstart=,comm="], capture_output=True, text=True
    ).stdout
    rows = []
    for line in out.splitlines():
        parts = line.split(None, 7)
        if len(parts) < 8:
            continue
        pid, ppid = int(parts[0]), int(parts[1])
        start = time.mktime(time.strptime(" ".join(parts[2:7]), "%a %b %d %H:%M:%S %Y"))
        rows.append((pid, ppid, start, parts[7]))
    return rows


def owned_pids(root, launched_at):
    """The app's process tree plus WebKit XPC processes started since launch."""
    rows = processes()
    tree, changed = {root}, True
    while changed:
        changed = False
        for pid, ppid, _, _ in rows:
            if ppid in tree and pid not in tree:
                tree.add(pid)
                changed = True
    webkit = {
        pid
        for pid, ppid, start, comm in rows
        if ppid == 1 and "com.apple.WebKit" in comm and start >= int(launched_at) - 1
    }
    return tree | webkit


def footprint(pids):
    """{pid: (name, bytes)} from `footprint`."""
    args = ["footprint", "--noCategories", "-f", "bytes"]
    for pid in sorted(pids):
        args += ["-p", str(pid)]
    out = subprocess.run(args, capture_output=True, text=True).stdout
    result = {}
    for m in re.finditer(r"^(.+?) \[(\d+)\]: .*?Footprint: (\d+) B", out, re.M):
        result[int(m.group(2))] = (m.group(1).strip(), int(m.group(3)))
    return result


def run_once(binary, url, settle, measure_memory):
    """Launch, wait for page_loaded, optionally measure memory, then stop."""
    marks, loaded = {}, threading.Event()
    launched_at = time.time()
    proc = subprocess.Popen(
        [binary],
        env=dict(os.environ, GV_START_URL=url),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )

    def read():
        for line in proc.stderr:
            m = re.match(r"\[timing\] (\w+) (\d+)", line)
            if m:
                marks[m.group(1)] = int(m.group(2))
                if m.group(1) == "page_loaded":
                    loaded.set()

    threading.Thread(target=read, daemon=True).start()
    if not loaded.wait(90):
        proc.kill()
        raise SystemExit(f"no page_loaded mark within 90 s; marks so far: {marks}")

    memory = None
    if measure_memory:
        time.sleep(settle)
        memory = footprint(owned_pids(proc.pid, launched_at))

    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(15)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait()
    time.sleep(2)  # let helper processes exit before the next launch
    launch_ms = launched_at * 1000
    return {k: v - launch_ms for k, v in marks.items()}, memory


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("binary")
    parser.add_argument("--label", required=True)
    parser.add_argument("--runs", type=int, default=6)
    parser.add_argument("--settle", type=float, default=10.0,
                        help="seconds after page load before measuring memory")
    parser.add_argument("--url", help="page to load instead of the local probe page")
    args = parser.parse_args()

    url = args.url or serve()
    runs = []
    for i in range(args.runs):
        timings, memory = run_once(args.binary, url, args.settle, i == args.runs - 1)
        runs.append(timings)
        print(f"run {i + 1}: " + ", ".join(f"{k} {v:.0f} ms" for k, v in timings.items()),
              file=sys.stderr)

    warm = runs[1:] or runs
    summary = {
        "label": args.label,
        "url": url,
        "first_run_ms": {k: round(v) for k, v in runs[0].items()},
        "median_later_runs_ms": {
            k: round(statistics.median(r[k] for r in warm if k in r))
            for k in MARKS if any(k in r for r in warm)
        },
        "memory_mib": {
            f"{name} [{pid}]": round(size / 2**20, 1)
            for pid, (name, size) in sorted(memory.items(), key=lambda kv: -kv[1][1])
        },
        "memory_total_mib": round(sum(size for _, size in memory.values()) / 2**20, 1),
    }
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
