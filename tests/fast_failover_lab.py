#!/usr/bin/env python3
"""Compare TCPMux recovery on a disposable, loopback-only SorTUN setup."""
import argparse
import asyncio
import json
from pathlib import Path
import secrets
import socket
import sys
import tempfile
import time

HOST = "127.0.0.1"
POLL = 0.1
# A default keepalive can take several ticks, followed by a handshake timeout.
DEADLINE = 135


async def echo(reader, writer):
    try:
        while data := await reader.read(16384):
            writer.write(data)
            await writer.drain()
    except ConnectionError:
        pass
    finally:
        writer.close()


async def round_trip(reader, writer, marker, timeout=0.5):
    writer.write(marker)
    await writer.drain()
    return await asyncio.wait_for(reader.readexactly(len(marker)), timeout) == marker


async def traffic(port):
    writer = None
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(HOST, port), 0.25)
        return await round_trip(reader, writer, secrets.token_bytes(128))
    except (OSError, EOFError, TimeoutError):
        return False
    finally:
        if writer:
            writer.close()


def three_ports():
    # Keep each socket bound until all three distinct ports have been reserved.
    sockets = [socket.socket() for _ in range(3)]
    try:
        for s in sockets:
            s.bind((HOST, 0))
        return [s.getsockname()[1] for s in sockets]
    finally:
        for s in sockets:
            s.close()


async def wait_path(log, expected, user_port, started):
    failures = 0
    traffic_first = None
    while time.monotonic() - started < DEADLINE:
        matched = expected is None or expected in log.read_text(errors="replace")
        okay = await traffic(user_port)
        elapsed = time.monotonic() - started
        if okay and traffic_first is None:
            traffic_first = elapsed
        if not okay:
            failures += 1
        if matched and okay:
            return round(elapsed, 3), round(traffic_first, 3), failures
        await asyncio.sleep(POLL)
    raise RuntimeError(f"traffic and expected path event did not arrive: {expected!r}")



FALLBACK = "failover: the main address is down, using a fallback"
FAILBACK = "failover: back on the main address"


class MutedRoute:
    """Stop forwarding bytes but don't close either legitimate local socket."""
    def __init__(self):
        self.open = asyncio.Event()
        self.open.set()
        self.forwarded = 0
        self.held = 0
        self.active = 0

    async def pump(self, reader, writer):
        while data := await reader.read(16384):
            if not self.open.is_set():
                self.held += len(data)
            await self.open.wait()
            writer.write(data)
            await writer.drain()
            self.forwarded += len(data)

    async def handle(self, inbound_reader, inbound_writer, peer_port):
        outbound_writer = None
        jobs = []
        self.active += 1
        try:
            outbound_reader, outbound_writer = await asyncio.open_connection(HOST, peer_port)
            jobs = [
                asyncio.create_task(self.pump(inbound_reader, outbound_writer)),
                asyncio.create_task(self.pump(outbound_reader, inbound_writer)),
            ]
            await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
        except OSError:
            pass
        finally:
            for job in jobs:
                job.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
            self.active -= 1
            inbound_writer.close()
            if outbound_writer is not None:
                outbound_writer.close()


async def reopen(port):
    return await asyncio.start_server(echo, HOST, port)


async def held_stream_probes(reader, writer, stop):
    count = 0
    while not stop.is_set():
        try:
            if not await round_trip(reader, writer, secrets.token_bytes(64)):
                return count, False
        except (OSError, EOFError, TimeoutError):
            return count, False
        count += 1
        try:
            await asyncio.wait_for(stop.wait(), 0.25)
        except TimeoutError:
            pass
    return count, True


async def run(binary, profile_seconds, trial, mode, fast):
    token = secrets.token_hex(24)
    prox = MutedRoute()
    servers = []
    processes = []
    held_writer = None
    hold_task = None
    hold_stop = asyncio.Event()

    async def server(fn, port=0):
        s = await asyncio.start_server(fn, HOST, port)
        servers.append(s)
        return s, s.sockets[0].getsockname()[1]

    with tempfile.TemporaryDirectory(prefix="sor-mute-") as work:
        root = Path(work)

        async def launch(name, text):
            path = root / (name + ".toml")
            path.write_text(text, encoding="utf-8")
            with path.with_suffix(".log").open("a") as out:
                p = await asyncio.create_subprocess_exec(
                    str(binary), "run", "--config", str(path),
                    stdout=out, stderr=asyncio.subprocess.STDOUT,
                )
            processes.append(p)
            return p

        def exit_text(port):
            return f"""
role = "exit"
mode = "direct"
[tunnel]
transport = "tcpmux"
listen = "{HOST}:{port}"
token = "{token}"
[tuning]
threads = 2
"""

        try:
            app_service, target = await server(echo)
            _, control_target = await server(echo)
            backend, backup, user = three_ports()
            # This socket reservation is independent; sockets for the other ports are
            # bound by their real processes before traffic is released.
            with socket.socket() as reserved:
                reserved.bind((HOST, 0))
                user_control = reserved.getsockname()[1]
            _, proxy_port = await server(lambda r, w: prox.handle(r, w, backend))
            primary = await launch("primary", exit_text(backend))
            mux_rows = [f"ping_interval_secs = {profile_seconds}"] if profile_seconds else []
            if fast:
                mux_rows.append("fast_failover = true")
            mux = "\n[tunnel.mux]\n" + "\n".join(mux_rows) + "\n" if mux_rows else ""
            await launch("entry", f"""
role = "entry"
mode = "direct"
[[forward]]
listen = "{HOST}:{user}"
target = "{HOST}:{target}"
[[forward]]
listen = "{HOST}:{user_control}"
target = "{HOST}:{control_target}"
[tunnel]
transport = "tcpmux"
remote = "{HOST}:{proxy_port}"
fallback = ["{HOST}:{backup}"]
token = "{token}"
{mux}
[tuning]
threads = 2
""")
            entry_log = root / "entry.log"
            await wait_path(entry_log, None, user, time.monotonic())
            standby = await launch("backup", exit_text(backup))

            if mode == "application":
                app_service.close()
                await app_service.wait_closed()
                until = time.monotonic() + 20
                app_probes = app_ok = control_probes = control_ok = 0
                while time.monotonic() < until:
                    a, b = await asyncio.gather(traffic(user), traffic(user_control))
                    app_probes += 1
                    app_ok += a
                    control_probes += 1
                    control_ok += b
                    await asyncio.sleep(0.25)
                log = entry_log.read_text()
                restored = await reopen(target)
                servers.append(restored)
                restored_s, _, _ = await wait_path(entry_log, None, user, time.monotonic())
                result = dict(mode=mode, trial=trial, app_replies=app_ok,
                              app_probes=app_probes, control_replies=control_ok,
                              control_probes=control_probes, after_app_restart_s=restored_s,
                              saw_route_switch=FALLBACK in log)
            else:
                active_at_pause = prox.active
                assert active_at_pause > 0 and prox.forwarded > 0
                t0 = time.monotonic()
                prox.open.clear()
                switched, first, failures = await wait_path(entry_log, FALLBACK, user, t0)
                assert primary.returncode is None and standby.returncode is None and prox.held > 0
                reader, held_writer = await asyncio.open_connection(HOST, user)
                assert await round_trip(reader, held_writer, b"on-backup")
                hold_task = asyncio.create_task(held_stream_probes(reader, held_writer, hold_stop))

                t1 = time.monotonic()
                prox.open.set()
                back, _, failures_back = await wait_path(entry_log, FAILBACK, user, t1)
                await asyncio.sleep(0.5)
                hold_stop.set()
                held_count, survived = await hold_task
                result = dict(mode=mode, trial=trial, requested_entry_ping_s=profile_seconds or "default",
                              fast_failover=fast, active_proxy_connections_at_pause=active_at_pause,
                              first_new_reply_s=first, fallback_seen_s=switched,
                              failed_new_probes_until_fallback=failures, primary_seen_after_unmute_s=back,
                              failed_new_probes_until_failback=failures_back,
                              backup_stream_survived_failback=survived,
                              successful_echoes_on_same_backup_stream=held_count)
            print(json.dumps(result), flush=True)
        except Exception:
            for p in root.glob("*.log"):
                print(p.name, p.read_text(errors="replace").replace(token, "[test token]")[-2500:], file=sys.stderr)
            raise
        finally:
            prox.open.set()
            hold_stop.set()
            if held_writer:
                held_writer.close()
            if hold_task:
                await asyncio.gather(hold_task, return_exceptions=True)
            for p in processes:
                if p.returncode is None:
                    try:
                        p.terminate()
                    except ProcessLookupError:
                        pass
            for p in processes:
                try:
                    await asyncio.wait_for(p.wait(), 2)
                except TimeoutError:
                    p.kill()
                    await p.wait()
            for s in servers:
                s.close()
                await s.wait_closed()


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--trials", default=3, type=int, choices=range(1, 4))
    parser.add_argument("--ping", type=int, choices=(5, 30))
    parser.add_argument("--fast", action="store_true")
    parser.add_argument("--mode", choices=("silent", "application"), default="silent")
    args = parser.parse_args()
    binary = args.binary.resolve()
    print(json.dumps(dict(mode=args.mode, host=HOST, transport="tcpmux", topology="direct/local")), flush=True)
    await asyncio.gather(*(run(binary, args.ping, n+1, args.mode, args.fast) for n in range(args.trials)))


if __name__ == "__main__":
    asyncio.run(main())
