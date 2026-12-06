#!/usr/bin/env python3
"""Exercise the actual packaged x86_64 programs without AVX, BMI or AVX2."""
import argparse
import http.cookiejar
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import tempfile
import time
import urllib.request


def two_ports():
    for _ in range(50):
        with socket.socket() as a, socket.socket() as b:
            a.bind(("127.0.0.1", 0))
            p = a.getsockname()[1]
            if p < 65535:
                try:
                    b.bind(("127.0.0.1", p + 1))
                    return p
                except OSError:
                    pass
    raise RuntimeError("no consecutive free ports")


def wait_for(check, processes):
    for _ in range(240):
        for proc in processes:
            if proc.poll() is not None:
                raise RuntimeError(f"release program exited with {proc.returncode}")
        try:
            if check():
                return
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(0.125)
    raise RuntimeError("timed out waiting for packaged release")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--qemu", default="qemu-x86_64")
    parser.add_argument("--cpu", default="qemu64")
    parser.add_argument("directory", type=Path)
    opt = parser.parse_args()
    version = [opt.qemu, "-cpu", opt.cpu]
    panel = [*version, str((opt.directory / "sortun-panel").resolve())]
    core = [*version, str((opt.directory / "sortun").resolve())]
    env = dict(os.environ, TOKIO_WORKER_THREADS="2")
    for cmd in (core, panel):
        subprocess.run([*cmd, "--version"], env=env, check=True, timeout=15)

    with tempfile.TemporaryDirectory(prefix="sortun-release-check-") as tmp:
        base = Path(tmp)
        port, link = two_ports(), two_ports()
        while abs(port - link) <= 1:
            link = two_ports()
        cfg, agent = base / "panel.toml", base / "agent.toml"
        common = dict(env=env, cwd=base, check=True, timeout=20)
        subprocess.run([*panel, "init", "-c", str(cfg), "--data-dir", str(base / "data"),
                        "--port", str(port)], stdout=subprocess.DEVNULL, **common)
        text = cfg.read_text()
        settings = {"listen": f"127.0.0.1:{port}", "agent_listen": f"127.0.0.1:{link}",
                    "sortun_dir": str(base / "tunnels"), "services": "process"}
        for k, v in settings.items():
            text, count = re.subn(rf"^{k} = .*$", f"{k} = {json.dumps(v)}", text, flags=re.M)
            assert count == 1, k
        cfg.write_text(text)
        login = subprocess.check_output([*panel, "login-link", "-c", str(cfg), "--host", "127.0.0.1"],
                                        text=True, env=env, cwd=base, timeout=20).strip()
        address, secret = login.split("#t=", 1)
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            urllib.request.HTTPSHandler(context=ssl._create_unverified_context()),  # local test only
            urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        csrf = None

        def request(endpoint="", body=None):
            headers = {}
            if body is not None:
                headers["Content-Type"] = "application/json"
                if csrf:
                    headers["X-SorTUN-CSRF"] = csrf
            req = urllib.request.Request(address + endpoint, headers=headers,
                                         data=None if body is None else json.dumps(body).encode())
            with opener.open(req, timeout=3) as response:
                return response.read()

        procs = []
        # The test logs can contain throwaway login details: don't output them in CI.
        with (base / "test.log").open("w") as log:
            try:
                def start(args):
                    procs.append(subprocess.Popen(args, env=env, cwd=base, stdout=log, stderr=log))

                start([*panel, "serve", "-c", str(cfg)])
                wait_for(lambda: bool(request()), procs)
                html = request().decode()
                asset = re.search(r'src="(\./assets/[^"]+\.js)"', html)
                assert asset and b"HAProxy" in request(asset[1].removeprefix("./")), "web bundle missing"
                csrf = json.loads(request("api/link", {"token": secret}))["csrf"]
                code = json.loads(request("api/servers/join-code",
                                          {"name": "Baseline", "host": "127.0.0.1",
                                           "transport": "tcpmux"}))["code"]
                subprocess.run([*panel, "agent", "-c", str(agent), "--join", code, "--no-run"],
                               stdout=log, stderr=log, **common)
                data = agent.read_text()
                for key in ("services", "sortun_dir"):
                    data, count = re.subn(rf"^{key} = .*$", f"{key} = {json.dumps(settings[key])}",
                                          data, flags=re.M)
                    assert count == 1, key
                agent.write_text(data)
                start([*panel, "agent", "-c", str(agent)])
                wait_for(lambda: any(not s["local"] and s["online"]
                                     for s in json.loads(request("api/servers"))["servers"]), procs)
                print(f"{opt.cpu}: both executables start, web assets load, and the real agent joins")
            finally:
                for proc in reversed(procs):
                    if proc.poll() is None:
                        proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait()


if __name__ == "__main__":
    main()
