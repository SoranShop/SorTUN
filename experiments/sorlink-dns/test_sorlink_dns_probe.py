"""Exercise the probe through real loopback UDP and malformed DNS replies."""
import json
from pathlib import Path
import socket
import struct
import subprocess
import sys
import threading
import unittest

from sorlink_dns_probe import classify, HEADER, make_query, QUESTION, TXT


def response(tx, *, flags=0x8400, data=TXT, name=b"\xc0\x0c"):
    answer = bytes([len(data)]) + data
    return HEADER.pack(tx, flags, 1, 1, 0, 0) + QUESTION + name + struct.pack(
        "!HHIH", 16, 1, 60, len(answer)
    ) + answer


class ProbeTests(unittest.TestCase):
    def test_checks_question_id_authority_and_data(self):
        self.assertEqual(classify(response(4), 4), "verified")
        self.assertEqual(classify(response(3), 4), "wrong_transaction")
        self.assertEqual(classify(response(4, data=b"other"), 4), "unexpected_answer")
        self.assertEqual(classify(response(4, flags=0x8000), 4), "not_authoritative")
        self.assertEqual(classify(response(4, flags=0x8600), 4), "truncated")
        self.assertEqual(classify(response(4, flags=0x8403), 4), "dns_rcode_3")
        wrong = response(4).replace(b"sorlink-probe", b"sorlink-check", 1)
        self.assertEqual(classify(wrong, 4), "wrong_question")

    def test_rejects_malformed_answers(self):
        self.assertEqual(classify(b"\x00", 0), "invalid_response")
        self.assertEqual(classify(response(4)[:-1], 4), "invalid_response")
        offset = HEADER.size + len(QUESTION)
        self.assertEqual(classify(response(4, name=bytes([0xC0, offset])), 4), "invalid_response")

    def run_wire(self, behavior, *, family=socket.AF_INET):
        host = "::1" if family == socket.AF_INET6 else "127.0.0.1"
        server = socket.socket(family, socket.SOCK_DGRAM)
        with server:
            try:
                server.bind((host, 0))
            except OSError:
                if family == socket.AF_INET6:
                    self.skipTest("IPv6 loopback not available")
                raise
            server.settimeout(2)
            seen = []
            def serve():
                wire, peer = server.recvfrom(512)
                seen.append(wire)
                tx = struct.unpack_from("!H", wire)[0]
                if behavior != "timeout":
                    server.sendto(response(tx, data=TXT if behavior == "verified" else b"bad"), peer)
            t = threading.Thread(target=serve, daemon=True)
            t.start()
            p = subprocess.run([sys.executable, str(Path(__file__).with_name("sorlink_dns_probe.py")),
                                "--server", host, "--port", str(server.getsockname()[1]),
                                "--count", "1", "--timeout", "0.2"],
                               capture_output=True, text=True, timeout=3)
            t.join(2)
            self.assertEqual(len(seen), 1)
            self.assertEqual(seen[0], make_query(struct.unpack_from("!H", seen[0])[0]))
            self.assertEqual(p.returncode, 0 if behavior == "verified" else 1, p.stderr)
            result = json.loads(p.stdout)
            self.assertEqual(result["samples"][0]["status"], behavior)
            self.assertEqual(result["verified"], int(behavior == "verified"))

    def test_verified_loopback_cli(self):
        self.run_wire("verified")

    def test_wrong_record_loopback_cli(self):
        self.run_wire("unexpected_answer")

    def test_timeout_loopback_cli(self):
        self.run_wire("timeout")

    def test_ipv6_loopback_cli(self):
        self.run_wire("verified", family=socket.AF_INET6)

    def test_rejects_public_targets(self):
        for host in ("8.8.8.8", "example.org", "ff02::1", "100.64.0.1"):
            p = subprocess.run(
                [sys.executable, str(Path(__file__).with_name("sorlink_dns_probe.py")), "--server", host],
                capture_output=True, timeout=3,
            )
            self.assertEqual(p.returncode, 2, host)


if __name__ == "__main__":
    unittest.main()
