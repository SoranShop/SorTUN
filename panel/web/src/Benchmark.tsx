import { useEffect, useId, useRef, useState } from "react";
import { ApiError, api, isPrivatePath, kindLabel } from "./api";
import type { Bench, BenchCandidate, Link, Network, ServerInfo } from "./api";
import { GreBenchmarkStatus } from "./GreChoice";
import { supportsManagedRelay, TRANSPORTS } from "./transport";
import { autoLabel, measuredAutoOrder, supportsAutoOrder } from "./auto-order";
import { useApp } from "./store";
import { Icon, useAgo } from "./ui";

/**
 * What using a benchmark result sets: the core transport, the direction, the network of a GRE or VXLAN path, and for a
 * path over the public addresses the address it dialed (an IPv6 one for the IPv6 path).
 */
export interface BenchChoice {
  transport: string;
  mode: "reverse" | "direct";
  network: string | null;
  path: BenchCandidate["path"];
  host: string | null;
  /** The server name a wss result was measured with. */
  sni: string | null;
  autoOrder?: string[];
}

export const choiceOf = (c: BenchCandidate): BenchChoice => ({
  transport: c.transport,
  mode: c.mode,
  network: isPrivatePath(c.path) ? c.network : null,
  path: c.path,
  host: isPrivatePath(c.path) ? null : c.host,
  sni: c.sni ?? null,
});

/** Whether a host is an IPv6 address (with or without brackets). */
export const isV6 = (host: string) => host.replace(/^\[|\]$/g, "").includes(":");

const LABELS: Record<string, string> = {
  tcpmux: "TCP", kcp: "KCP", ws: "WS", wss: "WSS", quic: "QUIC",
  "gost-v2": "GOST v2", "gost-v3": "GOST v3", haproxy: "HAProxy",
};
const EXTERNAL = new Set(["gost-v2", "gost-v3", "haproxy"]);
const engineResult = (c: BenchCandidate) => EXTERNAL.has(c.transport);
/** A transport as the benchmark shows it. */
const privateV4 = (value: string) => {
  const p = value.trim().split(".");
  if (p.length !== 4 || p.some((n) => !/^(0|[1-9][0-9]{0,2})$/.test(n) || +n > 255)) return false;
  return p[0] === "10" || (p[0] === "172" && +p[1] >= 16 && +p[1] <= 31) || (p[0] === "192" && p[1] === "168");
};
export const benchLabel = (transport: string) => LABELS[transport] ?? transport.toUpperCase();

/** A server name a wss test can send: a domain. */
const SNI = /^(?=.*[a-z])[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;

/** The candidates a run measures for speed (the best few of the probe stage). */
const SPEED_TOP = 3;
/** About how long each stage takes, in seconds, for the time-left estimate. */
const PROBE_SECONDS = 9;
const SPEED_SECONDS = 4.5;

type T = (k: string, v?: Record<string, string | number>) => string;

/** A failure in words: most are "no answer", which is what a filter or a firewall looks like. */
function reason(t: T, error: string | null, names: Map<string, string>): string {
  const e = (error ?? "").toLowerCase();
  if (e === "agent_old" || e.startsWith("unknown transport")) return t("bench.err.old");
  if (e.startsWith("engine_missing:")) return t("bench.engine.missing");
  if (e.startsWith("engine_start:")) return t("bench.engine.failed");
  if (e.startsWith("engine_version:")) return t("bench.engine.version");
  if (e === "wireguard_route") return t("bench.wg.route");
  if (e === "gre_bind") return t("bench.gre.bind");
  if (e.startsWith("no_address:")) return t("bench.err.noAddr", { name: names.get(e.split(":")[1]) ?? e.split(":")[1] });
  if (e === "busy") return t("bench.err.agentBusy");
  if (e.includes("refused")) return t("bench.err.refused");
  if (e.includes("reset") || e.includes("broken pipe") || e.includes("closed")) return t("bench.err.reset");
  if (e.includes("nothing came back")) return t("bench.err.silent");
  if (e.includes("timed out") || e.includes("in time") || e.includes("nobody came") || e.includes("timeout")) return t("bench.err.timeout");
  if (e.includes("not connected")) return t("bench.err.offline");
  return error ?? t("bench.err.unknown");
}

const hasBothRates = (c: BenchCandidate) => [c.download_mbps, c.upload_mbps].every((v) =>
  v !== null && Number.isFinite(v) && v > 0);
const speedOf = (c: BenchCandidate) => hasBothRates(c) ? 0.7 * c.download_mbps! + 0.3 * c.upload_mbps! : null;
// Transport diversity is not network independence. Only compare IP candidates whose
// outer transport we know; GRE, VXLAN and WireGuard have their own carriers.
function publicCarrier(c: BenchCandidate): "TCP" | "UDP" | null {
  if (c.path !== "public" && c.path !== "ipv6") return null;
  switch (c.transport) {
    case "kcp": case "quic": return "UDP";
    case "tcp": case "tcpmux": case "ws": case "wss":
    case "gost-v2": case "gost-v3": case "haproxy": return "TCP";
    default: return null;
  }
}
const tone = (score: number) => (score >= 80 ? "good" : score >= 60 ? "mid" : "low");

function ScoreRing({ score, size = 64 }: { score: number; size?: number }) {
  const { t, num } = useApp();
  const r = 30;
  const c = 2 * Math.PI * r;
  return (
    <div className={`score-ring ${tone(score)}`} style={{ width: size, height: size }} role="img" aria-label={t("bench.scoreOf", { n: num(score) })}>
      <svg viewBox="0 0 72 72" aria-hidden="true">
        <circle cx="36" cy="36" r={r} className="track" />
        <circle cx="36" cy="36" r={r} className="fill" strokeDasharray={`${(score / 100) * c} ${c}`} />
      </svg>
      <b className="num">{num(score)}</b>
    </div>
  );
}

/** The small marks of a candidate's path: IPv6, GRE or VXLAN, a server name. */
function PathTags({ c }: { c: BenchCandidate }) {
  return (
    <>
      {c.path === "ipv6" && <span className="tag via">IPv6</span>}
      {c.path === "wireguard" && <span className="tag via">WireGuard</span>}
      {isPrivatePath(c.path) && <span className="tag via">{kindLabel(c.path === "vxlan" ? "vxlan" : "gre")}</span>}
      {c.sni && (
        <span className="tag via" title={c.sni}>
          SNI
        </span>
      )}
    </>
  );
}

/**
 * The benchmark between two servers: which transport, in which direction, gets through best. Shows the last
 * result of the pair if there is one, runs a new one (about 20 seconds, followed live), and offers each result
 * with `onApply`. `isCurrent` marks the one the tunnel (or the wizard) has now. `sni` is a server name to try
 * wss with too (the tunnel's own); it can be typed before a run.
 */
type BenchProps = {
  entry: string;
  exit: string;
  profile: string;
  /** The port the tunnel would listen on: tried first, so a filter on it shows. 0: any. */
  port: number;
  servers: ServerInfo[];
  applyLabel: string;
  currentLabel: string;
  isCurrent?: (c: BenchCandidate) => boolean;
  /** Where it is: the wizard (the current one is what is picked there) or a tunnel's page (what it runs on). */
  context: "wizard" | "tunnel";
  links?: Link[];
  networks?: Network[];
  sni?: string;
  onApply: (choice: BenchChoice, c: BenchCandidate) => void;
  autoActive?: boolean;
  autoTarget?: { mode: "direct" | "reverse"; host: string };
};

export function BenchPanel(props: BenchProps) {
  // A run never selects for a different pair, profile or port.
  return <BenchRun key={JSON.stringify([props.entry, props.exit, props.profile, props.port])} {...props} />;
}

function BenchRun({
  entry,
  exit,
  profile,
  port,
  servers,
  applyLabel,
  currentLabel,
  isCurrent,
  context,
  links,
  networks,
  sni: sniGiven = "",
  onApply,
  autoActive = true,
  autoTarget,
}: BenchProps) {
  const { t, num, digitsOf } = useApp();
  const ago = useAgo();
  const [bench, setBench] = useState<Bench | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [starting, setStarting] = useState(false);
  const [external, setExternal] = useState(true);
  const [fullMatrix, setFullMatrix] = useState(false);
  const [wgOpen, setWgOpen] = useState(false);
  const [wgEntry, setWgEntry] = useState("");
  const [wgExit, setWgExit] = useState("");
  const wgBad = wgOpen && (!privateV4(wgEntry) || !privateV4(wgExit) || wgEntry.trim() === wgExit.trim());
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now());
  const [showMore, setShowMore] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [sni, setSni] = useState(sniGiven);
  const [sniOpen, setSniOpen] = useState(!!sniGiven);
  const names = new Map(servers.map((s) => [s.id, s.name]));
  const name = (id: string) => names.get(id) ?? id;
  const running = !!bench && (bench.state === "probe" || bench.state === "speed");
  const autoRun = useRef<string | null>(null);
  const mounted = useRef(false);
  const startingRef = useRef(false);
  const [autoNote, setAutoNote] = useState<{ key: string; name?: string } | null>(null);
  const canUse = (c: BenchCandidate) => !engineResult(c) || [entry, exit].every((id) =>
    supportsManagedRelay(servers.find((s) => s.id === id)?.version ?? "")
  );
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!autoActive) autoRun.current = null;
  }, [autoActive]);
  const uid = useId();
  const sniBad = sni.trim() !== "" && !SNI.test(sni.trim());

  useEffect(() => {
    setSni(sniGiven);
    if (sniGiven) setSniOpen(true);
  }, [sniGiven]);

  // The last result of this pair, if there is one.
  useEffect(() => {
    let alive = true;
    setLoaded(false);
    setBench(null);
    api
      .benchLast(entry, exit)
      .then((r) => alive && setBench(r.bench))
      .catch(() => {})
      .finally(() => alive && setLoaded(true));
    return () => {
      alive = false;
    };
  }, [entry, exit]);

  // A run is followed until it ends.
  useEffect(() => {
    if (!running || !bench) return;
    const id = bench.id;
    let alive = true;
    let inFlight = false;
    const poll = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void api
        .benchState(id)
        .then((b) => { if (alive && b.id === id) setBench(b); })
        .catch(() => {})
        .finally(() => { inFlight = false; });
    }, 400);
    const clock = setInterval(() => setNow(Date.now()), 250);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [running, bench?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Only a freshly started, opt-in run can fill the form. It never saves a tunnel.
  useEffect(() => {
    if (!bench || running || autoRun.current !== bench.id) return;
    autoRun.current = null;
    if (!autoActive || bench.state !== "done" || bench.entry !== entry || bench.exit !== exit || bench.profile !== profile) return;
    const fastest = bench.candidates
      .filter((c) => c.state === "ok" && !c.error && canUse(c)
        && TRANSPORTS.some((kind) => kind === (c.transport === "tcpmux" ? "tcp" : c.transport))
        && c.transport !== "auto"
        && hasBothRates(c))
      .sort((a, b) => (speedOf(b)! - speedOf(a)!) || ((b.score ?? -1) - (a.score ?? -1)) || a.key.localeCompare(b.key))[0];
    if (!fastest) {
      setAutoNote({ key: "bench.auto.none" });
      return;
    }
    setAutoNote({ key: "bench.auto.chosen", name: benchLabel(fastest.transport) });
    onApply(choiceOf(fastest), fastest);
  }); // Selection consumes a run once, and uses the latest form and server versions.

  const start = async (auto = false) => {
    if (sniBad || wgBad || startingRef.current || running) return;
    startingRef.current = true;
    autoRun.current = null;
    setAutoNote(null);
    setError("");
    setStarting(true);
    setShowMore(false);
    setShowDetails(false);
    try {
      const { id } = await api.benchStart(entry, exit, profile, port, sni.trim() || undefined, external, auto, wgOpen ? { entry: wgEntry.trim(), exit: wgExit.trim() } : undefined, fullMatrix && !auto);
      const result = await api.benchState(id);
      if (!mounted.current || result.id !== id) return;
      if (auto) autoRun.current = id;
      setNow(Date.now());
      setBench(result);
    } catch (e) {
      if (!mounted.current) return;
      const code = e instanceof ApiError ? e.code : String(e);
      if (code.startsWith("offline:")) setError(t("bench.err.serverOff", { name: name(code.split(":")[1]) }));
      else if (code === "busy") setError(t("bench.err.running"));
      else setError(t("bench.err.start", { why: code }));
    } finally {
      startingRef.current = false;
      if (mounted.current) setStarting(false);
    }
  };

  const stop = () => {
    autoRun.current = null;
    if (bench) void api.benchStop(bench.id).catch(() => {});
  };

  const startButton = (label: string, primary: boolean) => (
    <button className={`btn btn-sm ${primary ? "btn-primary" : "btn-ghost"}`} type="button" disabled={starting || sniBad || wgBad} onClick={() => void start()}>
      {primary && <span className="shine" />}
      <Icon name={primary ? "gauge" : "refresh"} size={18} />
      {starting ? t("bench.starting") : label}
    </button>
  );

  const autoButton = (
    <div className="bench-foot">
      <button className="btn btn-ghost btn-sm" type="button" disabled={starting || sniBad || wgBad}
        onClick={() => void start(true)}>
        <Icon name="gauge" size={18} />
        {t("bench.auto.run")}
      </button>
      <span className="small muted">{t("bench.auto.hint")}</span>
    </div>
  );

  // The server name to try wss with: a quiet link, the field once it is opened.
  const sniField = (
    <div className="bench-sni">
      {sniOpen ? (
        <div className="bench-sni-field">
          <label className="small muted" htmlFor={`${uid}-sni`}>
            {t("bench.sni.label")}
          </label>
          <input
            id={`${uid}-sni`}
            className="text mono"
            dir="ltr"
            value={sni}
            placeholder="cdn.example.com"
            aria-invalid={sniBad || undefined}
            aria-describedby={`${uid}-sni-hint`}
            onChange={(e) => setSni(e.target.value.trim())}
          />
          <span id={`${uid}-sni-hint`} className={`small ${sniBad ? "err" : "muted"}`}>
            {sniBad ? t("bench.sni.bad") : t("bench.sni.hint")}
          </span>
        </div>
      ) : (
        <button className="linklike small" type="button" onClick={() => setSniOpen(true)}>
          <Icon name="plus" size={14} />
          {t("bench.sni.add")}
        </button>
      )}
    </div>
  );

  const wireguardField = (
    <div className="bench-sni">
      <label className="small" htmlFor={`${uid}-wg`}>
        <input id={`${uid}-wg`} type="checkbox" checked={wgOpen} disabled={starting || running}
          onChange={(e) => setWgOpen(e.target.checked)} /> {t("bench.wg.toggle")}
      </label>
      {wgOpen && <>
        <div className="grid-2">
          <label className="field">{t("bench.wg.address", { name: name(entry) })}
            <input className="text mono" dir="ltr" value={wgEntry} onChange={(e) => setWgEntry(e.target.value)} disabled={starting || running} />
          </label>
          <label className="field">{t("bench.wg.address", { name: name(exit) })}
            <input className="text mono" dir="ltr" value={wgExit} onChange={(e) => setWgExit(e.target.value)} disabled={starting || running} />
          </label>
        </div>
        <p className="small muted">{t(wgBad ? "bench.wg.bad" : "bench.wg.hint")}</p>
      </>}
    </div>
  );

  const enginesField = (
    <div className="bench-sni">
      <label className="small">
        <input type="checkbox" checked={external} disabled={starting || running} onChange={(e) => setExternal(e.target.checked)} />
        {" "}{t("bench.engine.enable")}
      </label>
      <label className="small">
        <input type="checkbox" checked={fullMatrix} disabled={starting || running} onChange={(e) => setFullMatrix(e.target.checked)} />
        {" "}{t("bench.fullMatrix")}
      </label>
      {fullMatrix && <p className="small muted">{t("bench.fullMatrixHint")}</p>}
      <GreBenchmarkStatus entry={entry} exit={exit} links={links} networks={networks} />
    </div>
  );

  const errorLine = error && (
    <p className="err small" role="alert">
      {error}
    </p>
  );

  if (!loaded) return <div className="bench-skel" aria-busy="true" />;

  // ---- nothing yet ----
  if (!bench) {
    return (
      <div className="bench">
        <div className="bench-intro">
          <span className="bench-intro-icon" aria-hidden="true">
            <Icon name="gauge" size={20} />
          </span>
          <div className="bench-intro-text">
            <h4>{t("bench.intro")}</h4>
            <p>{t("bench.facts")}</p>
          </div>
          {startButton(t("bench.run"), true)}
        </div>
        {autoButton}
        {sniField}
        {enginesField}
        {wireguardField}
        {errorLine}
      </div>
    );
  }

  const cands = bench.candidates;
  const modes = (["reverse", "direct"] as const).filter((m) => cands.some((c) => c.mode === m));
  const listenerOf = (m: "reverse" | "direct") => (m === "reverse" ? bench.entry : bench.exit);
  const chipTitle = (c: BenchCandidate) =>
    c.state === "fail"
      ? reason(t, c.error, names)
      : c.state === "ok" && c.latency
        ? `${num(c.latency.p50_ms, c.latency.p50_ms < 10 ? 1 : 0)} ms`
        : t(`bench.st.${c.state}`);

  // ---- running ----
  if (running) {
    const elapsed = Math.max(0, (now - bench.started) / 1000);
    const probed = cands.filter((c) => c.state !== "wait" && c.state !== "probe").length;
    const measured = bench.speed_done ?? cands.filter(hasBothRates).length;
    const measuring = cands.some((c) => c.state === "speed");
    const top = bench.speed_total ?? (bench.full_matrix ? cands.length : SPEED_TOP + (bench.ipv6 === "tested" ? 1 : 0));
    const fraction =
      bench.state === "probe"
        ? 0.4 * (probed / Math.max(1, cands.length))
        : 0.4 + 0.6 * Math.min(1, (measured + (measuring ? 0.5 : 0)) / top);
    const left =
      bench.state === "probe"
        ? Math.max(1, PROBE_SECONDS - elapsed) + top * SPEED_SECONDS
        : Math.max(1, (top - measured - (measuring ? 0.5 : 0)) * SPEED_SECONDS);
    return (
      <div className="bench is-running">
        <div className="bench-run-head">
          <b>{t(`bench.stage.${bench.state}`)}</b>
          {bench.state === "probe" && <span className="small muted num">{t("bench.count", { n: num(probed), all: num(cands.length) })}</span>}
          <span className="grow" />
          <span className="bench-left num" aria-hidden="true">
            {bench.quick ? t("bench.quick.running") : t("bench.left", { n: num(Math.ceil(left)) })}
          </span>
          <button className="btn btn-ghost btn-sm" type="button" onClick={stop}>
            <Icon name="pause" size={16} />
            {t("bench.stop")}
          </button>
        </div>
        <div className="bench-bar" role="progressbar" aria-label={t("bench.progress")} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
          <i style={{ width: `${Math.max(4, fraction * 100)}%` }} />
        </div>
        <p className="sr-only" role="status">
          {t(`bench.stage.${bench.state}`)}
        </p>
        <div className="bench-chips-live">
          {modes.map((m) => (
            <div key={m} className="bench-chip-row">
              <span className="bench-chip-mode small muted" title={t("bench.listens", { name: name(listenerOf(m)) })}>
                {t(`bench.mode.${m}`)}
              </span>
              <ul>
                {cands
                  .filter((c) => c.mode === m)
                  .map((c) => (
                    <li key={c.key} className={`bench-chip st-${c.state}`} title={chipTitle(c)} dir="ltr">
                      {c.state === "ok" && <Icon name="check" size={12} />}
                      {c.state === "fail" && <Icon name="x" size={12} />}
                      {(c.state === "probe" || c.state === "speed") && <span className="bench-spin" aria-hidden="true" />}
                      <span className="mono">{benchLabel(c.transport)}</span>
                      {c.path === "ipv6" && <small>v6</small>}
                      {isPrivatePath(c.path) && <small>{kindLabel(c.path === "vxlan" ? "vxlan" : "gre")}</small>}
                      {c.sni && <small>SNI</small>}
                      <span className="sr-only">{chipTitle(c)}</span>
                    </li>
                  ))}
              </ul>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ---- results ----
  const engines = cands.filter(engineResult);
  const gre = cands.filter((c) => c.path === "gre");
  const core = cands;
  const ok = core.filter((c) => c.state === "ok");
  const ranked = ok.filter((c) => c.score != null && hasBothRates(c) && canUse(c)).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const best = ranked[0];
  const runnersUp = ranked.slice(1, 3);
  const finishedAgo = bench.finished ? ago(Math.max(0, (Date.now() - bench.finished) / 1000)) : null;
  const tookSecs = bench.finished ? Math.round((bench.finished - bench.started) / 1000) : null;
  const testedPort = cands.find((c) => c.port != null)?.port ?? null;
  const old = bench.finished != null && Date.now() - bench.finished > 24 * 3600 * 1000;
  const carrier = best && publicCarrier(best);
  const recentComplete = bench.state === "done" && bench.finished != null && !old && bench.profile === profile;
  const backup = carrier && recentComplete ? ranked.flatMap((candidate) => {
    const other = publicCarrier(candidate);
    return other && other !== carrier ? [{ candidate, primary: carrier, carrier: other }] : [];
  })[0] : undefined;
  const autoRanked = autoTarget ? measuredAutoOrder(bench, { ...autoTarget, entry, exit, profile }) : [];
  const autoReady = [entry, exit].every((id) => supportsAutoOrder(servers.find((s) => s.id === id)?.version ?? ""));
  const current = isCurrent ? ranked.find(isCurrent) : undefined;
  const isCurrentTransport = isCurrent ? cands.find(isCurrent)?.transport : undefined;
  // Everything past the top three, in one list: the rest of the ranking, what got through without a speed
  // test, what did not get through, what was not reached.
  const rest = [
    ...ranked.slice(3),
    ...ok.filter((c) => !ranked.includes(c)),
    ...core.filter((c) => c.state === "fail"),
    ...core.filter((c) => c.state === "skip"),
  ];
  const failedCount = core.filter((c) => c.state === "fail").length;

  // Why the best is the best, in a few words.
  const whys: string[] = [];
  if (best) {
    const fastest = Math.max(...ranked.map((c) => speedOf(c) ?? 0));
    const quickest = Math.min(...ok.map((c) => c.latency?.p50_ms ?? Infinity));
    const share = fastest > 0 ? (speedOf(best) ?? 0) / fastest : 0;
    if (share >= 1) whys.push(t("bench.why.fastest"));
    else if (share >= 0.75) whys.push(t("bench.why.nearFastest", { pct: num(Math.round(share * 100)) }));
    if ((best.latency?.p50_ms ?? Infinity) <= quickest) whys.push(t("bench.why.quickest"));
    if ((best.parts?.stability ?? 0) >= 95) whys.push(t("bench.why.steady"));
    const runner = ranked.find((c) => c.transport !== best.transport && speedOf(c));
    const ratio = runner ? (speedOf(best) ?? 0) / (speedOf(runner) ?? 1) : 0;
    if (runner && ratio >= 1.15) whys.push(t("bench.why.times", { x: num(ratio, 1), other: benchLabel(runner.transport) }));
    if (!whys.length) whys.push(t("bench.why.balance"));
  }

  // A direction where nothing got through says which server takes no connections.
  const blockedMode = modes.length === 2 ? modes.find((m) => ok.length > 0 && !ok.some((c) => c.mode === m)) : undefined;
  const better = best && current && current.key !== best.key && (best.score ?? 0) - (current.score ?? 0) >= 8 ? current : undefined;
  const betterThanNone = best && isCurrent && isCurrentTransport && !current && !ok.some(isCurrent);
  const missing6 = bench.ipv6?.startsWith("missing:") ? bench.ipv6.slice("missing:".length) : null;

  // One note at most, the one that matters most.
  type Note = { kind: "" | "good" | "warn" | "err"; icon: string; text: string };
  const notes: Note[] = [];
  if (bench.state === "failed") notes.push({ kind: "err", icon: "alert", text: t("bench.err.run", { why: bench.error ?? "" }) });
  if (bench.state === "stopped") notes.push({ kind: "", icon: "pause", text: t("bench.stopped") });
  if (blockedMode)
    notes.push({
      kind: "warn",
      icon: "alert",
      text: t("bench.blocked", { mode: t(`bench.mode.${blockedMode}`), name: `⁨${name(listenerOf(blockedMode))}⁩`, other: t(`bench.mode.${blockedMode === "reverse" ? "direct" : "reverse"}`) }),
    });
  if (better)
    notes.push({
      kind: "good",
      icon: "bolt",
      text: t(context === "wizard" ? "bench.betterPick" : "bench.better", { best: benchLabel(best!.transport), by: num((best!.score ?? 0) - (better.score ?? 0)), now: benchLabel(better.transport) }),
    });
  if (betterThanNone) notes.push({ kind: "", icon: "info", text: t(context === "wizard" ? "bench.pickFailed" : "bench.currentFailed", { now: benchLabel(isCurrentTransport ?? "") }) });
  if (bench.profile !== profile) notes.push({ kind: "", icon: "info", text: t("bench.otherProfile", { p: t(`wz.pf.${bench.profile}`) }) });
  if (old) notes.push({ kind: "", icon: "info", text: t("bench.old") });
  const note = notes[0];

  const applyButton = (c: BenchCandidate, quiet: boolean) =>
    !hasBothRates(c) ? null : !canUse(c) ? <span className="small muted">{t("bench.engine.upgrade")}</span> : c.path !== "wireguard" && isCurrent?.(c) ? (
      <span className="bench-is-now">
        <Icon name="check" size={16} />
        {currentLabel}
      </span>
    ) : (
      <button
        className={`btn btn-sm ${quiet ? "btn-quiet" : "btn-primary"}`}
        type="button"
        onClick={() => onApply(choiceOf(c), c)}
        aria-label={quiet ? `${applyLabel}: ${benchLabel(c.transport)} ${t(`bench.mode.${c.mode}`)}` : undefined}
      >
        {!quiet && <span className="shine" />}
        {!quiet && <Icon name="check" size={18} />}
        {applyLabel}
      </button>
    );

  const mbps = (v: number | null) => (v != null ? num(v, v < 10 ? 1 : 0) : "—");

  const measured = ranked.filter((c) => c.state === "ok" && canUse(c) && (speedOf(c) ?? 0) > 0);
  const fastest = [...measured].sort((a, b) => speedOf(b)! - speedOf(a)! || (b.score ?? 0) - (a.score ?? 0))[0];
  const steadiest = [...measured].filter((c) => c.parts != null).sort((a, b) => b.parts!.stability - a.parts!.stability || (b.score ?? 0) - (a.score ?? 0))[0];
  const podium = [...new Set([measured[0], fastest, steadiest, ...measured])].filter(Boolean).slice(0, 3);
  const maxRate = Math.max(1, ...measured.flatMap((c) => [c.download_mbps ?? 0, c.upload_mbps ?? 0]));
  const lane = (label: string, value: number | null, type: "down" | "up") => (
    <div className={`compare-lane is-${type}`}>
      <span>{label}</span><bdi className="num">{mbps(value)}</bdi>
      <span className="compare-track" aria-hidden="true"><i style={{ width: `${100 * Math.max(0, value ?? 0) / maxRate}%` }} /></span>
    </div>
  );

  return (
    <div className="bench">
      {bench.quick && <p className="small muted">{t("bench.quick.result")}</p>}
      {autoNote && <p className="bench-note" role="status">{t(autoNote.key, autoNote.name ? { name: autoNote.name } : undefined)}</p>}
      {note && (
        <p className={`bench-note ${note.kind}`} role={note.kind === "err" ? "alert" : undefined}>
          <Icon name={note.icon} size={16} />
          {note.text}
        </p>
      )}

      {bench.state === "done" && podium.length > 0 && (
        <section className="bench-compare" aria-label={t("compare.title")}>
          <header><h3>{t("compare.title")}</h3><span className="muted small">{t("compare.scale")}</span></header>
          <ol>
            {podium.map((c) => (
              <li key={c.key}>
                <div className="compare-name">
                  <strong className="mono" dir="ltr">{benchLabel(c.transport)}</strong>
                  <span className="tag">{t(`bench.mode.${c.mode}`)}</span>
                  <PathTags c={c} />
                  {c === fastest && <span className="compare-award">{t("compare.fastest")}</span>}
                  {c === steadiest && <span className="compare-award steady">{t("compare.steady")}</span>}
                </div>
                {lane(t("bench.m.down"), c.download_mbps, "down")}
                {lane(t("bench.m.up"), c.upload_mbps, "up")}
                <div className="compare-end"><bdi className="small muted">{c.latency ? `${num(c.latency.p50_ms, 0)} ms` : "—"}</bdi>{applyButton(c, true)}</div>
              </li>
            ))}
          </ol>
        </section>
      )}
      {best ? (
        <section className={`bench-best ${tone(best.score ?? 0)}`} aria-label={t("bench.recommended")}>
          <ScoreRing score={best.score ?? 0} />
          <div className="bench-best-main">
            <span className="bench-kicker">{t("bench.recommended")}</span>
            <h4>
              <span className="mono" dir="ltr">
                {benchLabel(best.transport)}
              </span>
              <span className="bench-chips">
                <span className="tag">{t(`bench.mode.${best.mode}`)}</span>
                <PathTags c={best} />
                {isCurrent?.(best) && <span className="tag now">{currentLabel}</span>}
              </span>
            </h4>
            <p className="bench-why">{whys.join(t("bench.and"))}</p>
          </div>
          <div className="bench-best-act">{applyButton(best, false)}</div>
          <dl className="bench-metrics">
            <div>
              <dt>{t("bench.m.down")}</dt>
              <dd className="num">
                {mbps(best.download_mbps)} <small dir="ltr">Mbps</small>
              </dd>
            </div>
            <div>
              <dt>{t("bench.m.up")}</dt>
              <dd className="num">
                {mbps(best.upload_mbps)} <small dir="ltr">Mbps</small>
              </dd>
            </div>
            <div>
              <dt>{t("bench.m.rtt")}</dt>
              <dd className="num">
                {best.latency ? num(best.latency.p50_ms, best.latency.p50_ms < 10 ? 1 : 0) : "—"} <small dir="ltr">ms</small>
              </dd>
            </div>
            <button className="linklike small bench-details-toggle" type="button" aria-expanded={showDetails} onClick={() => setShowDetails(!showDetails)}>
              {t("bench.details")}
              <Icon name="chevron" size={14} />
            </button>
          </dl>
          {showDetails && (
            <div className="bench-details">
              <dl className="bench-metrics small-metrics">
                <div>
                  <dt>{t("bench.m.jitter")}</dt>
                  <dd className="num">
                    {best.latency ? num(best.latency.jitter_ms, 1) : "—"} <small dir="ltr">ms</small>
                  </dd>
                </div>
                <div>
                  <dt>{t("bench.m.loss")}</dt>
                  <dd className="num">{best.latency ? t("bench.pctOf", { n: num(lossOf(best), 0) }) : "—"}</dd>
                </div>
                <div>
                  <dt>{t("bench.m.addr")}</dt>
                  <dd className="mono small" dir="ltr">
                    {best.host}
                    {best.sni ? ` · ${best.sni}` : ""}
                  </dd>
                </div>
              </dl>
              {best.parts && (
                <div className="bench-part-bars">
                  {(["speed", "latency", "stability"] as const).map((k) => (
                    <div key={k}>
                      <span>{t(`bench.part.${k}`)}</span>
                      <span className="bar" aria-hidden="true">
                        <i style={{ width: `${best.parts![k]}%` }} />
                      </span>
                      <b className="num">{num(best.parts![k])}</b>
                    </div>
                  ))}
                </div>
              )}
              <p className="small muted">{t(`bench.weights.${bench.profile}`)}</p>
            </div>
          )}
        </section>
      ) : ok.length > 0 ? (
        <p className="small warn-text" role="status">{t("bench.notVerified")}</p>
      ) : (
        bench.state !== "failed" && (
          <div className="bench-none">
            <Icon name="alert" size={20} />
            <div>
              <h4>{t("bench.none")}</h4>
              <ul>
                <li>{t("bench.none.1", { port: testedPort ? digitsOf(String(testedPort)) : t("bench.thePort") })}</li>
                <li>{t("bench.none.2")}</li>
                <li>{t("bench.none.3")}</li>
              </ul>
            </div>
          </div>
        )
      )}

      {autoTarget && bench.state === "done" && (
        <section className="bench-backup auto-plan" aria-label={t("autoFit.title")}>
          <div className="bench-backup-main">
            <h4>{t("autoFit.title")}</h4>
            {autoRanked.length > 0 && <ol className="auto-lanes">
              {autoRanked.map((c, i) => <li key={c.key} data-route={i === 0 ? "preferred" : "ready"}>
                <span className="auto-lane-index">{num(i + 1)}</span>
                <strong dir="ltr">{autoLabel(c.transport)}</strong>
                <bdi className="small">{mbps(Math.min(c.download_mbps!, c.upload_mbps!))} Mbps · :{c.port}</bdi>
              </li>)}
            </ol>}
            <p className="small">{t(autoRanked.length ? "autoFit.why" : "autoFit.none")}</p>
            {autoRanked.length > 0 && <p className="small muted">{t("autoFit.portNote")}</p>}
          </div>
          {autoRanked.length > 0 && <div className="bench-backup-act">{autoReady ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => onApply({
              ...choiceOf(autoRanked[0]), transport: "auto", autoOrder: autoRanked.map((c) => c.transport),
            }, autoRanked[0])}><Icon name="bolt" size={16} />{t("autoFit.apply")}</button>
          ) : <span className="small muted">{t("autoFit.upgrade")}</span>}</div>}
        </section>
      )}

      {backup && (
        <section className="bench-backup" aria-label={t("bench.backup.title")}>
          <div className="bench-backup-main">
            <h4>{t("bench.backup.title")}</h4>
            <div className="bench-chips">
              <strong className="mono" dir="ltr">{benchLabel(backup.candidate.transport)}</strong>
              <span className="tag">{t(`bench.mode.${backup.candidate.mode}`)}</span>
              <PathTags c={backup.candidate} />
            </div>
            <dl className="bench-metrics small-metrics">
              <div><dt>{t("bench.m.down")}</dt><dd className="num">{mbps(backup.candidate.download_mbps)} <small dir="ltr">Mbps</small></dd></div>
              <div><dt>{t("bench.m.up")}</dt><dd className="num">{mbps(backup.candidate.upload_mbps)} <small dir="ltr">Mbps</small></dd></div>
            </dl>
            <p className="small">{t("bench.backup.why", { primary: backup.primary, backup: backup.carrier })}</p>
            <p className="small muted">{t("bench.backup.limit")}</p>
          </div>
          <div className="bench-backup-act">{applyButton(backup.candidate, true)}</div>
        </section>
      )}

      {runnersUp.length > 0 && (
        <ol className="bench-rank" aria-label={t("bench.ranking")}>
          {runnersUp.map((c, i) => (
            <li key={c.key}>
              <span className="bench-pos num">{num(i + 2)}</span>
              <span className="bench-t mono" dir="ltr">
                {benchLabel(c.transport)}
              </span>
              <span className="bench-chips">
                <span className="tag">{t(`bench.mode.${c.mode}`)}</span>
                <PathTags c={c} />
              </span>
              <span className="grow" />
              <span className="bench-mini small num">
                <b className={`bench-score-n ${tone(c.score ?? 0)}`}>{num(c.score ?? 0)}</b>
                <span>
                  {mbps(c.download_mbps)} <bdi dir="ltr">Mbps</bdi>
                </span>
              </span>
              {applyButton(c, true)}
            </li>
          ))}
        </ol>
      )}

      <div className="bench-foot">
        {rest.length > 0 && (
          <button className="linklike small" type="button" aria-expanded={showMore} onClick={() => setShowMore(!showMore)}>
            <Icon name="chevron" size={14} />
            {t("bench.more", { n: num(rest.length) })}
            {failedCount > 0 && ` ${t("bench.moreFail", { n: num(failedCount) })}`}
          </button>
        )}
        <span className="grow" />
        <span className="small muted">
          {[finishedAgo && t("bench.when", { ago: finishedAgo }), tookSecs != null && t("bench.took", { n: num(tookSecs) }), testedPort != null && digitsOf(t("bench.port", { port: String(testedPort) }))]
            .filter(Boolean)
            .join(" — ")}
        </span>
        {startButton(t("bench.again"), false)}
      </div>
      {autoButton}

      {gre.length > 0 && (
        <section className="bench-rest" aria-label={t("bench.gre.title")}>
          <h4>{t("bench.gre.title")}</h4>
          <ul>
            {gre.map((c) => (
              <li key={c.key} className={`st-${c.state === "ok" && !hasBothRates(c) ? "unverified" : c.state}`}>
                <strong className="bench-t mono" dir="ltr">{benchLabel(c.transport)}</strong>
                <span className="tag">{t(`bench.mode.${c.mode}`)}</span>
                <span className="grow" />
                <span className="small">
                  {c.state === "fail" ? reason(t, c.error, names) : c.state === "ok"
                    ? !hasBothRates(c) ? t("bench.notMeasured", { ms: c.latency ? num(c.latency.p50_ms, 0) : "—" }) : t("bench.engine.result", { ms: c.latency ? num(c.latency.p50_ms, 1) : "—", down: mbps(c.download_mbps), up: mbps(c.upload_mbps) })
                    : t("bench.st.skip")}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {engines.length > 0 && (
        <section className="bench-rest" aria-label={t("bench.engine.title")}>
          <h4>{t("bench.engine.title")}</h4>
          <p className="small muted">{t("bench.engine.how")}</p>
          <ul>
            {engines.map((c) => (
              <li key={c.key} className={`st-${c.state === "ok" && !hasBothRates(c) ? "unverified" : c.state}`}>
                <strong className="bench-t mono" dir="ltr">{benchLabel(c.transport)}</strong>
                <span className="tag">{t(`bench.mode.${c.mode}`)}</span>
                <span className="grow" />
                <span className="small">
                  {c.state === "fail"
                    ? reason(t, c.error, names)
                    : c.state === "ok"
                      ? !hasBothRates(c) ? t("bench.notMeasured", { ms: c.latency ? num(c.latency.p50_ms, 0) : "—" }) : t("bench.engine.result", { ms: c.latency ? num(c.latency.p50_ms, 1) : "—", down: mbps(c.download_mbps), up: mbps(c.upload_mbps) })
                      : t("bench.st.skip")}
                </span>
                {c.state === "ok" && applyButton(c, true)}
              </li>
            ))}
          </ul>
        </section>
      )}

      {showMore && (
        <div className="bench-rest">
          <ul>
            {rest.map((c) => (
              <li key={c.key} className={`st-${c.state === "ok" && !hasBothRates(c) ? "unverified" : c.state}`}>
                {c.state === "ok" && hasBothRates(c) ? <Icon name="check" size={14} /> : c.state === "fail" ? <Icon name="x" size={14} /> : <span className="bench-glyph" aria-hidden="true" />}
                <span className="bench-t mono" dir="ltr">
                  {benchLabel(c.transport)}
                </span>
                <span className="bench-chips">
                  <span className="tag">{t(`bench.mode.${c.mode}`)}</span>
                  <PathTags c={c} />
                </span>
                <span className="grow" />
                {c.score != null && hasBothRates(c) ? (
                  <span className="bench-mini small num">
                    <b className={`bench-score-n ${tone(c.score)}`}>{num(c.score)}</b>
                    <span>
                      {mbps(c.download_mbps)} <bdi dir="ltr">Mbps</bdi>
                    </span>
                  </span>
                ) : (
                  <span className="small">
                    {c.state === "fail" ? reason(t, c.error, names) : c.state === "skip" ? t("bench.st.skip") : t("bench.notMeasured", { ms: c.latency ? num(c.latency.p50_ms, 0) : "—" })}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {missing6 && <p className="small muted">{t("bench.ipv6.missing", { name: `⁨${name(missing6)}⁩` })}</p>}
          {cands.some((c) => isPrivatePath(c.path)) && <p className="small muted">{t("bench.gre.why")}</p>}
          <p className="small muted">{t("bench.snapshot")}</p>
        </div>
      )}
      {!showMore && missing6 && !note && <p className="small muted bench-snapshot">{t("bench.ipv6.missing", { name: `⁨${name(missing6)}⁩` })}</p>}

      {sniField}
      {enginesField}
      {wireguardField}
      {errorLine}
    </div>
  );
}

/** Lost round trips of a candidate's probe, in percent. */
function lossOf(c: BenchCandidate): number {
  const l = c.latency;
  if (!l || l.sent === 0) return 0;
  return (100 * Math.max(0, l.sent - l.received)) / l.sent;
}
