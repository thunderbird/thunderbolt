#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

"""Auto-scroll a heavy page for 10 s; report frame times, CPU and memory of the app's processes.

Serves 400 cards (gradients, rounded corners, shadows, text) from 127.0.0.1, scrolls them with
requestAnimationFrame, and prints one JSON line. Gecko prefs given as name=value go into the
spike profile's user.js for this run only (Gecko copies user.js into prefs.js, so they are
cleared from both afterwards).

    tools/scroll-test.py gecko-software <gecko-tauri-host> gfx.webrender.software=true
    tools/scroll-test.py webview host-tauri/target/release/gecko-tauri-host
"""
import http.server, json, os, queue, re, signal, statistics, subprocess, sys, threading, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from measure import owned_pids  # noqa: E402

label, binary, *prefs = sys.argv[1:]
PROFILE = os.path.join(os.environ["TMPDIR"], "geckoview-tauri-spike-profile")
PREF_NAMES = [p.split("=", 1)[0] for p in prefs]


def clear_prefs():
    """Drop this run's prefs from prefs.js and remove user.js."""
    prefs_js = os.path.join(PROFILE, "prefs.js")
    if os.path.exists(prefs_js):
        with open(prefs_js) as f:
            lines = f.read().splitlines(True)
        with open(prefs_js, "w") as f:
            f.writelines(l for l in lines if not any(f'"{n}"' in l for n in PREF_NAMES))
    if os.path.exists(os.path.join(PROFILE, "user.js")):
        os.remove(os.path.join(PROFILE, "user.js"))


os.makedirs(PROFILE, exist_ok=True)
clear_prefs()
with open(os.path.join(PROFILE, "user.js"), "w") as f:
    for p in prefs:
        name, value = p.split("=", 1)
        f.write(f'user_pref("{name}", {value});\n')

cards = "".join(
    f'<div class=card style="background:linear-gradient({i*17%360}deg,hsl({i*37%360},70%,60%),hsl({i*53%360},60%,40%))">'
    f'<h2>Card {i}</h2><p>' + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. " * 6 + "</p></div>"
    for i in range(400))
PAGE = ("""<!doctype html><meta charset=utf-8><title>scroll</title><style>
body{font:15px -apple-system,sans-serif;margin:0;padding:20px;display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.card{border-radius:14px;padding:14px;color:white;box-shadow:0 6px 18px rgba(0,0,0,.35);text-shadow:0 1px 2px rgba(0,0,0,.5)}
</style>""" + cards + """<script>
const frames=[];let last=0,start=0;
function step(t){
  if(!start){start=t;fetch('/start');}
  if(last)frames.push(t-last);last=t;
  window.scrollBy(0,12);
  if(window.scrollY+innerHeight>=document.body.scrollHeight-2)window.scrollTo(0,0);
  if(t-start<10000)requestAnimationFrame(step);
  else fetch('/report',{method:'POST',body:JSON.stringify(frames)});
}
setTimeout(()=>requestAnimationFrame(step),3000);
</script>""").encode()

events = queue.Queue()


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/start":
            events.put(("start", None))
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(PAGE)))
        self.end_headers()
        self.wfile.write(PAGE if self.path == "/" else b"")

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        events.put(("report", json.loads(body)))
        self.send_response(200)
        self.end_headers()

    def log_message(self, *a):
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_address[1]}/"


def cpu_seconds(pids):
    out = subprocess.run(["ps", "-o", "pid=,time=", "-p", ",".join(map(str, pids))], capture_output=True, text=True).stdout
    total = 0.0
    for line in out.splitlines():
        t = line.split()[1]
        parts = [float(x) for x in t.replace("-", ":").split(":")]
        total += sum(v * 60 ** i for i, v in enumerate(reversed(parts)))
    return total


launched = time.time()
proc = subprocess.Popen([binary], env=dict(os.environ, GV_START_URL=url),
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
kind, _ = events.get(timeout=60)
assert kind == "start"
pids = owned_pids(proc.pid, launched)
cpu0, t0 = cpu_seconds(pids), time.time()
kind, frames = events.get(timeout=60)
cpu1, t1 = cpu_seconds(pids), time.time()
time.sleep(2)

total = 0
mem = {}
for pid in owned_pids(proc.pid, launched):
    out = subprocess.run(["footprint", "-f", "bytes", "-p", str(pid)], capture_output=True, text=True).stdout
    m = re.search(r"^(.+?) \[\d+\]: .*?Footprint: (\d+) B", out, re.M)
    if m:
        mem[m.group(1).split("/")[-1][:28]] = mem.get(m.group(1).split("/")[-1][:28], 0) + int(m.group(2))
        total += int(m.group(2))

frames = frames[5:]
longest = max(frames)
frames.sort()
print(json.dumps({
    "label": label, "prefs": prefs,
    "frames": len(frames),
    "fps": round(len(frames) / (sum(frames) / 1000), 1),
    "frame_ms_median": round(statistics.median(frames), 1),
    "frame_ms_p95": round(frames[int(len(frames) * .95)], 1),
    "frame_ms_max": round(longest, 1), "frames_over_25ms": sum(f > 25 for f in frames),
    "cpu_percent_during_scroll": round(100 * (cpu1 - cpu0) / (t1 - t0)),
    "memory_mib": {k: round(v / 2**20, 1) for k, v in sorted(mem.items(), key=lambda kv: -kv[1])},
    "memory_total_mib": round(total / 2**20, 1),
}))
proc.send_signal(signal.SIGTERM)
try:
    proc.wait(20)
except subprocess.TimeoutExpired:
    proc.kill()
time.sleep(2)
clear_prefs()
