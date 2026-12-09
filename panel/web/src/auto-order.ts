import type { Bench, BenchCandidate, Latency } from "./api";

export const AUTO_KINDS = ["tcpmux", "kcp", "ws"] as const;
export type AutoKind = typeof AUTO_KINDS[number];
export const autoLabel = (k: string) => k === "tcpmux" ? "TCPMux" : k.toUpperCase();
export const autoHost = (s: string) => s.trim().replace(/^\[|\]$/g, "").toLowerCase();
export const autoScope = (entry: string, exit: string, mode: string, profile: string, host: string, network: string, port: string) =>
  JSON.stringify([entry, exit, mode, profile, autoHost(host), network, port]);

export function supportsAutoOrder(version: string): boolean {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:[+-]|$)/);
  return !!match && (+match[1] > 3 || (+match[1] === 3 && (+match[2] > 3 || (+match[2] === 3 && +match[3] >= 5))));
}

export function shownAutoOrder(preferred: readonly string[]) {
  return [...new Set([...preferred, ...AUTO_KINDS])].filter((k) => AUTO_KINDS.includes(k as AutoKind));
}

const loss = (s: Latency | null) =>
  s && s.sent >= 3 && s.received >= 0 && s.received <= s.sent ? (s.sent - s.received) / s.sent : Infinity;
const slowerRate = (c: BenchCandidate) => Math.min(c.download_mbps ?? 0, c.upload_mbps ?? 0);

export function measuredAutoOrder(bench: Bench, args: {
  entry: string; exit: string; mode: string; profile: string; host: string;
}, now = Date.now()) {
  if (bench.state !== "done" || bench.error || bench.quick || !bench.finished || bench.finished > now ||
    now - bench.finished > 24 * 60 * 60 * 1000 || bench.profile !== args.profile ||
    bench.entry !== args.entry || bench.exit !== args.exit || !autoHost(args.host)) return [];
  const listener = args.mode === "reverse" ? args.entry : args.exit;
  const routes = bench.candidates.filter((c) => (c.path === "public" || c.path === "ipv6") &&
    !c.network && c.mode === args.mode && c.listener === listener && autoHost(c.host) === autoHost(args.host) &&
    AUTO_KINDS.includes(c.transport as AutoKind) && c.state === "ok" && !c.error &&
    c.port !== null && c.port > 0 && c.port <= 65535 &&
    slowerRate(c) > 0 && Number.isFinite(c.download_mbps) && Number.isFinite(c.upload_mbps) &&
    loss(c.latency) === 0 && loss(c.loaded) <= 0.1)
    .sort((a, b) => loss(a.loaded) - loss(b.loaded) || slowerRate(b) - slowerRate(a) ||
      (a.latency?.p99_ms ?? Infinity) - (b.latency?.p99_ms ?? Infinity) || a.key.localeCompare(b.key));
  return routes.filter((c, i) => routes.findIndex((other) => c.transport === other.transport) === i);
}
