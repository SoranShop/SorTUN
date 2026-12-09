import { isPrivatePath } from "./api";
import type { BenchCandidate, PairRequest } from "./api";

const transports = new Set(["tcpmux", "kcp", "ws", "wss", "quic"]);
const positive = (n: number | null): n is number => n !== null && Number.isFinite(n) && n > 0;
const validPort = (port: number | null): port is number => port !== null && Number.isInteger(port) && port > 0 && port <= 65535;

const lossOf = (c: BenchCandidate) => c.latency && c.latency.sent > 0 ? (c.latency.sent - c.latency.received) / c.latency.sent : 1;
const speedOf = (c: BenchCandidate) => Math.min(c.download_mbps ?? 0, c.upload_mbps ?? 0);

export function easyCandidates(candidates: BenchCandidate[], entry: string, exit: string) {
  return candidates.filter((c) => c.state === "ok" && !c.error && transports.has(c.transport)
    && c.listener === (c.mode === "reverse" ? entry : exit)
    && validPort(c.port) && !!c.host && c.path !== "wireguard"
    && (!isPrivatePath(c.path) || (c.mode === "direct" && !!c.network))
    && !!c.latency && c.latency.sent >= 3 && c.latency.received >= 3
    && positive(c.download_mbps) && positive(c.upload_mbps))
    .sort((a, b) => lossOf(a) - lossOf(b)
      || (b.parts?.stability ?? -1) - (a.parts?.stability ?? -1)
      || speedOf(b) - speedOf(a)
      || (a.latency?.p99_ms ?? Infinity) - (b.latency?.p99_ms ?? Infinity)
      || a.key.localeCompare(b.key));
}

export function easyAlternative(primary: BenchCandidate, candidates: BenchCandidate[]) {
  const identity = (c: BenchCandidate) => JSON.stringify([c.mode, c.path, c.network, c.transport, c.host, c.port]);
  const distinct = candidates.filter((c) => identity(c) !== identity(primary));
  return distinct.find((c) => c.path !== primary.path || c.mode !== primary.mode) ?? distinct[0];
}

export function easyFreePort(used: Set<number>, start: number): number | undefined {
  for (let p = Math.max(1024, start); p <= 65535; p++) {
    if (!used.has(p)) return p;
  }
}

const address = (host: string, port: number) => {
  const plain = host.replace(/^\[|\]$/g, "");
  return `${plain.includes(":") ? `[${plain}]` : plain}:${port}`;
};

export function easyRequest(c: BenchCandidate, entry: string, exit: string, name: string, targetPort: number, publicPort: number, expose: boolean): PairRequest {
  const port = c.port!;
  return {
    entry, exit, name, mode: c.mode, transport: c.transport,
    profile: "balanced",
    listen: address(c.host.includes(":") ? "::" : "0.0.0.0", port),
    dial: address(c.host, port),
    network: isPrivatePath(c.path) ? c.network ?? undefined : undefined,
    tls_sni: c.sni || undefined,
    // Use standard QUIC, matching the benchmark. This is not a camouflage setup.
    ...(c.transport === "quic" ? { quic_obfs: false } : {}),
    forwards: [{ listen: address(expose ? "0.0.0.0" : "127.0.0.1", publicPort), target: address("127.0.0.1", targetPort), protocol: "tcp" }],
  };
}
