#!/usr/bin/env python3
"""Exercise the pathcheck CLI against real peers on loopback only."""
import argparse
import concurrent.futures
import json
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import time

HOST = "127.0.0.1"
TRANSPORTS = ("tcpmux", "ws", "wss", "kcp", "quic")


def ports(kind):
    family = socket.SOCK_DGRAM if kind in ("kcp", "quic") else socket.SOCK_STREAM
    with socket.socket(socket.AF_INET, family) as a, socket.socket(socket.AF_INET, family) as b:
        a.bind((HOST, 0))
        b.bind((HOST, 0))
        return a.getsockname()[1], b.getsockname()[1]


def trial(binary, kind):
    with tempfile.TemporaryDirectory(prefix=f"sortun-{kind}-") as folder:
        root = Path(folder)
        primary, backup = ports(kind)
        token = secrets.token_hex(24)
        tls_entry = tls_exit = ""
        if kind == "wss":
            cert, key = root / "test.crt", root / "test.key"
            subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                 "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
                 "-out", str(cert), "-keyout", str(key)],
                check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            pin = subprocess.check_output([binary, "pin", str(cert)], text=True).strip()
            tls_entry = f'[tunnel.tls]\npin_sha256 = "{pin}"\n'
            tls_exit = f'[tunnel.tls]\ncert = {json.dumps(str(cert))}\nkey = {json.dumps(str(key))}\n'

        entry = root / "entry.toml"
        exit_config = root / "exit.toml"
        entry.write_text(f"""
role = "entry"
mode = "direct"
[tunnel]
transport = "{kind}"
remote = "{HOST}:{primary}"
fallback = ["{HOST}:{backup}"]
token = "{token}"
{tls_entry}
[[forward]]
listen = "{HOST}:0"
target = "{HOST}:9"
""")
        exit_config.write_text(f"""
role = "exit"
mode = "direct"
[tunnel]
transport = "{kind}"
listen = "{HOST}:{backup}"
token = "{token}"
{tls_exit}
""")
        log = root / "exit.log"
        with log.open("wb") as out:
            proc = subprocess.Popen([binary, "run", "-c", str(exit_config)], stdout=out, stderr=subprocess.STDOUT)
        try:
            # The core logs after it has bound the transport; don't count server
            # startup as an unavailable route.
            for _ in range(60):
                if proc.poll() is not None:
                    raise RuntimeError(log.read_text().replace(token, "[test token]"))
                if "waiting for the entry side" in log.read_text(errors="replace"):
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("local exit did not start listening")
            def check(config):
                raw = subprocess.check_output(
                    [binary, "pathcheck", "-c", str(config), "--samples", "3", "--json"], text=True, timeout=15,
                )
                return json.loads(raw)
            result = check(entry)
            assert result["transport"] == kind, result
            assert result["paths"][0]["replies"] == 0, result
            assert result["paths"][1]["replies"] == 3, result
            assert result["recommended"] == f"{HOST}:{backup}", result
            if kind == "wss":
                incorrect = root / "wrong-pin.toml"
                incorrect.write_text(entry.read_text().replace(pin, "0" * 64))
                denied = check(incorrect)
                assert not denied["paths"][1]["connected"] and denied["recommended"] is None, denied
            return {"transport": kind, "primary_replies": 0, "backup_replies": 3,
                    "wrong_pin_rejected": kind == "wss"}
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--transport", action="append", choices=TRANSPORTS)
    args = parser.parse_args()
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        for report in pool.map(lambda kind: trial(str(args.binary.resolve()), kind), args.transport or TRANSPORTS):
            print(json.dumps(report), flush=True)


if __name__ == "__main__":
    main()
