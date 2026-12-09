#!/usr/bin/env python3
"""Measure a fixed TXT record on an explicitly selected private DNS server."""
import argparse
import ipaddress
import json
import secrets
import socket
import statistics
import struct
import time

NAME = (b"sorlink-probe", b"test")
TXT = b"sorlink-ok-v1"
HEADER = struct.Struct("!6H")
QUESTION = b"\x0dsorlink-probe\x04test\x00\x00\x10\x00\x01"
LOCAL_NETS = tuple(map(ipaddress.ip_network, (
    "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
    "::1/128", "fc00::/7",
)))


def make_query(transaction):
    # Standard TXT query; RD is clear. No payload supplied by the caller.
    return HEADER.pack(transaction, 0, 1, 0, 0, 0) + QUESTION


def read_name(message, offset):
    labels, end = [], None
    ceiling = offset
    for _ in range(128):
        if offset >= len(message):
            raise ValueError("short name")
        length = message[offset]
        if length & 0xC0 == 0xC0:
            if offset + 1 >= len(message):
                raise ValueError("short pointer")
            pointer = ((length & 0x3F) << 8) | message[offset + 1]
            if pointer < HEADER.size or pointer >= min(offset, ceiling):
                raise ValueError("invalid pointer")
            if end is None:
                end = offset + 2
            offset = ceiling = pointer
        elif length == 0:
            return tuple(labels), offset + 1 if end is None else end
        elif length <= 63 and offset + 1 + length <= len(message):
            labels.append(message[offset + 1:offset + 1 + length].lower())
            offset += 1 + length
        else:
            raise ValueError("invalid label")
    raise ValueError("name too long")


def classify(message, transaction):
    try:
        ident, flags, qd, an, _, _ = HEADER.unpack_from(message)
        if ident != transaction:
            return "wrong_transaction"
        if not flags & 0x8000 or flags & 0x7800 or qd != 1:
            return "invalid_response"
        name, pos = read_name(message, HEADER.size)
        if name != NAME or message[pos:pos + 4] != QUESTION[-4:]:
            return "wrong_question"
        if flags & 0x0200:
            return "truncated"
        if flags & 15:
            return f"dns_rcode_{flags & 15}"
        if not flags & 0x0400:
            return "not_authoritative"
        pos += 4
        matched = False
        for _ in range(an):
            owner, pos = read_name(message, pos)
            kind, klass, _, size = struct.unpack_from("!HHIH", message, pos)
            pos += 10
            if pos + size > len(message):
                raise ValueError("short answer")
            if owner == NAME and (kind, klass) == (16, 1):
                matched |= message[pos:pos + size] == bytes([len(TXT)]) + TXT
            pos += size
        return "verified" if matched else "unexpected_answer"
    except (ValueError, struct.error):
        return "invalid_response"


def private_address(value):
    try:
        address = ipaddress.ip_address(value)
    except ValueError as e:
        raise argparse.ArgumentTypeError("use a literal IP address") from e
    if getattr(address, "scope_id", None) or not any(address in net for net in LOCAL_NETS):
        raise argparse.ArgumentTypeError("server must be a private or loopback address")
    return address


def probe(address, port, count, timeout):
    samples = []
    for _ in range(count):
        transaction = secrets.randbits(16)
        started = time.monotonic()
        family = socket.AF_INET6 if address.version == 6 else socket.AF_INET
        try:
            with socket.socket(family, socket.SOCK_DGRAM) as sock:
                sock.settimeout(timeout)
                sock.connect((str(address), port))
                sock.sendall(make_query(transaction))
                verdict = classify(sock.recv(4096), transaction)
        except TimeoutError:
            verdict = "timeout"
        except ConnectionRefusedError:
            verdict = "refused"
        except OSError:
            verdict = "socket_error"
        samples.append({
            "status": verdict,
            "rtt_ms": round((time.monotonic() - started) * 1000, 3) if verdict == "verified" else None,
        })
        if len(samples) < count:
            time.sleep(0.1)
    rtts = [s["rtt_ms"] for s in samples if s["status"] == "verified"]
    return {
        "sent": count,
        "verified": len(rtts),
        "unverified": count - len(rtts),
        "median_rtt_ms": statistics.median(rtts) if rtts else None,
        "samples": samples,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", type=private_address, required=True)
    parser.add_argument("--port", type=int, default=53)
    parser.add_argument("--count", type=int, choices=range(1, 11), default=3)
    parser.add_argument("--timeout", type=float, default=1.0)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535 or not 0.1 <= args.timeout <= 3.0:
        parser.error("expected port 1–65535 and timeout 0.1–3 seconds")
    result = probe(args.server, args.port, args.count, args.timeout)
    print(json.dumps(result, indent=2))
    return 0 if result["verified"] == result["sent"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
