#!/usr/bin/env python3
"""Run SorTUN's real panel and agent across the test namespaces, then measure WireGuard."""
import http.cookiejar
import json
from pathlib import Path
import re
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request

bin_path, remote_ns, work = sys.argv[1:]
base = Path(work)
cfg, agent = base / "panel.toml", base / "agent.toml"
remote = ["ip", "netns", "exec", remote_ns, bin_path]


def run(args):
    return subprocess.check_output(args, cwd=base, text=True, timeout=15)


def settings(path, **values):
    text = path.read_text()
    for key, value in values.items():
        line = f"{key} = {json.dumps(value)}"
        text, n = re.subn(rf"^{key} = .*$", lambda _: line, text, flags=re.M)
        if not n:
            text = line + "\n" + text
    path.write_text(text)


run([bin_path, "init", "-c", str(cfg), "--data-dir", str(base / "data"), "--port", "28443"])
settings(cfg, listen="127.0.0.1:28443", agent_listen="192.0.2.1:30138",
         sortun_dir=str(base / "panel-tunnels"), services="process")
link = run([bin_path, "login-link", "-c", str(cfg), "--host", "127.0.0.1"]).strip()
address, token = link.split("#t=", 1)
opener = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    urllib.request.HTTPSHandler(context=ssl._create_unverified_context()),  # isolated test only
    urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()),
)
csrf = ""


def request(endpoint, body=None):
    headers = {"X-SorTUN-CSRF": csrf}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    with opener.open(urllib.request.Request(address + endpoint, data=data, headers=headers), timeout=3) as reply:
        return json.load(reply)


def eventually(check, seconds=15):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        try:
            result = check()
            if result:
                return result
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.25)
    raise AssertionError("timed out waiting for the isolated panel/agent")


procs = []
with (base / "stack.log").open("w") as log:
    try:
        def start(args):
            procs.append(subprocess.Popen(args, cwd=base, stdout=log, stderr=log))

        start([bin_path, "serve", "-c", str(cfg)])
        csrf = eventually(lambda: request("api/link", {"token": token})["csrf"])
        code = request("api/servers/join-code", {"name": "WireGuard lab", "host": "192.0.2.1", "transport": "tcpmux"})["code"]
        run([*remote, "agent", "-c", str(agent), "--join", code, "--no-run"])
        settings(agent, sortun_dir=str(base / "agent-tunnels"), services="process")
        start([*remote, "agent", "-c", str(agent)])
        peer = eventually(lambda: next((s["id"] for s in request("api/servers")["servers"]
                                        if not s["local"] and s["online"]), None))
        bench_id = request("api/bench", {"entry": "local", "exit": peer, "modes": ["direct"],
                                      "quick": True, "wireguard": {"entry": "10.77.70.1", "exit": "10.77.70.2"}})["id"]

        def finished():
            result = request("api/bench?id=" + bench_id)
            return result if result["state"] not in ("probe", "speed") else None

        result = eventually(finished, seconds=90)
        candidates = [c for c in result["candidates"] if c["path"] == "wireguard"]
        assert result["state"] == "done" and result["quick"], result["state"]
        assert len(candidates) == 1 and candidates[0]["state"] == "ok", candidates
        row = candidates[0]
        assert row["host"] == "10.77.70.2" and row["latency"]["received"] > 0
        assert row["download_mbps"] > 0 and row["upload_mbps"] > 0
        print("WireGuard benchmark passed: authenticated TCPMux latency, upload and download on the private link")
    finally:
        for proc in reversed(procs):
            if proc.poll() is None:
                proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
