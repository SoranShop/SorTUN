import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import type { Bench, BenchCandidate, PairRequest, ServerInfo } from "./api";
import { benchLabel } from "./Benchmark";
import { easyAlternative, easyCandidates, easyFreePort, easyRequest } from "./easy-setup";
import { Checklist, opError, useOp } from "./ops";
import { portsInUse } from "./ports";
import { useApp } from "./store";
import { Dialog } from "./ui";
import "./easy-setup.css";
import { suggestName } from "./Wizard";

type Plan = { request: PairRequest; main: BenchCandidate; alternative?: BenchCandidate; warnings: string[] };
type Stage = "choose" | "measuring" | "review" | "building";
const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
const firstPort = 3080;
const asciiNumber = (s: string) => s.replace(/[۰-۹٠-٩]/g, (c) => String("۰۱۲۳۴۵۶۷۸۹٠١٢٣٤٥٦٧٨٩".indexOf(c) % 10));
const formatPort = (s: string) => /^\d{1,5}$/.test(s) && +s > 0 && +s <= 65535;

export function EasySetup({ servers, onClose, onCreated }: {
  servers: ServerInfo[]; onClose: () => void; onCreated: (name: string) => void;
}) {
  const { t, num } = useApp();
  const liveServers = servers.filter((s) => s.online);
  const [entry, setEntry] = useState("");
  const [exit, setExit] = useState("");
  const [target, setTarget] = useState("");
  const [expose, setExpose] = useState(false);
  const [stage, setStage] = useState<Stage>("choose");
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [opId, setOpId] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState(0);
  const op = useOp(opId);
  const transaction = useRef(0);
  const lock = useRef(false);
  const benchId = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const serversNow = useRef(servers);
  serversNow.current = servers;
  const entryServer = servers.find((s) => s.id === entry);
  const exitServer = servers.find((s) => s.id === exit);
  const ready = !!entryServer?.online && !!exitServer?.online && entry !== exit && formatPort(target);
  const names = new Map(servers.map((s) => [s.id, s.name]));
  const serverName = (id: string) => names.get(id) ?? id;
  const errorOf = (e: unknown) => e instanceof ApiError ? opError(t, e.code, names) : e instanceof Error ? e.message : t("easy.failed");

  const cancel = () => {
    transaction.current++;
    request.current?.abort();
    request.current = null;
    const active = benchId.current;
    benchId.current = null;
    lock.current = false;
    if (active) void api.benchStop(active).catch(() => {});
  };
  useEffect(() => cancel, []);
  const close = () => {
    if (stage === "building" && (!op || op.state === "running")) return;
    if (op?.state === "done" && plan) onCreated(plan.request.name);
    else onClose();
  };

  const start = async () => {
    if (!ready || !entryServer || !exitServer || lock.current) return;
    const run = ++transaction.current;
    const controller = new AbortController();
    request.current = controller;
    const signal = () => AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    const active = () => transaction.current === run;
    lock.current = true;
    setError("");
    setPlan(null);
    setStage("measuring");
    setProgress(t("easy.inspect"));
    try {
      const [a, b] = await Promise.all([api.ports(entry, signal()), api.ports(exit, signal())]);
      if (!active()) return;
      // This is an inventory hint, not an application health check.
      const targetSeen = b.ports.some((p) => p.port === +target && p.proto === "tcp"
        && ["127.0.0.1", "0.0.0.0", "127.0.0.1:" + target, "0.0.0.0:" + target].includes(p.addr));
      const usedEntry = portsInUse(entryServer);
      a.ports.forEach((p) => usedEntry.add(p.port));
      const usedBoth = new Set([...usedEntry, ...portsInUse(exitServer), ...b.ports.map((p) => p.port)]);
      const forward = easyFreePort(usedBoth, +target >= 1024 ? +target : 8080) ?? easyFreePort(usedBoth, 1024);
      if (!forward) throw Error(t("easy.noPort"));
      usedBoth.add(forward);
      const port = easyFreePort(usedBoth, firstPort) ?? easyFreePort(usedBoth, 1024);
      if (!port) throw Error(t("easy.noPort"));
      setProgress(t("easy.measure"));
      const { id } = await api.benchStart(entry, exit, "balanced", port);
      if (!active()) { void api.benchStop(id).catch(() => {}); return; }
      benchId.current = id;
      let bench: Bench | null = null;
      const deadline = Date.now() + 180_000;
      while (active() && Date.now() < deadline) {
        bench = await api.benchState(id, signal());
        if (!active()) return;
        if (bench.state === "done" || bench.state === "stopped" || bench.state === "failed") break;
        setProgress(t(bench.state === "speed" ? "easy.payload" : "easy.measure"));
        await sleep(600);
      }
      if (!active()) return;
      if (!bench || bench.id !== id || bench.entry !== entry || bench.exit !== exit || bench.profile !== "balanced" || bench.state !== "done") {
        throw Error(bench?.error ? opError(t, bench.error, names) : t("easy.failed"));
      }
      benchId.current = null;
      setProgress(t("easy.check"));
      const candidates = easyCandidates(bench.candidates, entry, exit);
      if (!candidates.length) throw Error(t("easy.noRoute"));
      const taken = new Set(serversNow.current.flatMap((s) => s.tunnels.map((v) => v.name)));
      const base = (suggestName(entryServer.name, exitServer.name) || "easy-tunnel").slice(0, 27).replace(/-+$/, "");
      const stem = /^[a-z]/.test(base) ? base : `easy-${base}`.slice(0, 27);
      let name = stem;
      for (let i = 2; taken.has(name); i++) {
        const suffix = `-${i}`;
        name = stem.slice(0, 32 - suffix.length) + suffix;
      }
      for (const main of candidates) {
        if (main.port === forward) continue;
        const request = easyRequest(main, entry, exit, name, +target, forward, expose);
        const checked = await api.tunnelCheck(request, signal());
        if (!active()) return;
        if (!checked.entry.ok || !checked.exit.ok) continue;
        setPlan({ request, main, alternative: easyAlternative(main, candidates), warnings: [...(!targetSeen ? [t("easy.destinationUnseen")] : []), ...checked.entry.warnings, ...checked.exit.warnings] });
        setCheckedAt(Date.now());
        setStage("review");
        return;
      }
      throw Error(t("easy.conflict"));
    } catch (e) {
      if (!active()) return;
      setError(errorOf(e));
      const running = benchId.current;
      benchId.current = null;
      if (running) void api.benchStop(running).catch(() => {});
      setStage("choose");
    } finally {
      if (active()) { lock.current = false; request.current = null; }
    }
  };

  const apply = async () => {
    if (!plan || !ready || lock.current || stage !== "review") return;
    if (Date.now() - checkedAt > 5 * 60_000) {
      setError(t("easy.expired"));
      setStage("choose");
      return;
    }
    lock.current = true;
    setError("");
    setStage("building");
    try {
      const checked = await api.tunnelCheck(plan.request, AbortSignal.timeout(15_000));
      if (!checked.entry.ok || !checked.exit.ok) throw Error(t("easy.conflict"));
      const { op } = await api.createTunnel(plan.request);
      setOpId(op);
    } catch (e) {
      setError(errorOf(e));
      setStage("review");
    } finally {
      lock.current = false;
    }
  };

  return (
    <Dialog wide title={t("easy.title")} onClose={close} footer={
      <>
        {stage === "choose" && <button className="btn btn-primary" type="button" disabled={!ready} onClick={() => void start()}>{t("easy.start")}</button>}
        {stage === "measuring" && <button className="btn btn-ghost" type="button" onClick={() => { cancel(); setStage("choose"); }}>{t("cancel")}</button>}
        {stage === "review" && <>
          <button className="btn btn-ghost" type="button" onClick={() => { setError(""); setStage("choose"); }}>{t("wz.back")}</button>
          <button className="btn btn-primary" type="button" disabled={!ready} onClick={() => void apply()}>{t("easy.apply")}</button>
        </>}
        {stage === "building" && op && op.state !== "running" && <button className="btn btn-primary" type="button" onClick={close}>{t(op.state === "done" ? "easy.open" : "close")}</button>}
      </>
    }>
      <div className="easy-setup">
      {stage === "choose" && <>
        <p>{t("easy.intro")}</p>
        {liveServers.length < 2 && <p className="warn-text" role="status">{t("tun.needTwo")}</p>}
        <div className="grid-2">
          {([{ value: entry, set: setEntry, other: exit, key: "entry" }, { value: exit, set: setExit, other: entry, key: "exit" }] as const).map(({ key, value, set, other }) => (
            <div className="field" key={key}>
              <label htmlFor={`easy-${key}`}>{t(`easy.${key}`)}</label>
              <select id={`easy-${key}`} className="text" value={value} onChange={(e) => set(e.target.value)}>
                <option value="">{t("easy.pick")}</option>
                {liveServers.map((s) => <option key={s.id} value={s.id} disabled={s.id === other}>{s.name} ({s.arch || "—"} · {s.version || "—"})</option>)}
              </select>
            </div>
          ))}
        </div>
        <div className="field">
          <label htmlFor="easy-target">{t("easy.target")}</label>
          <input id="easy-target" className="text mono" dir="ltr" inputMode="numeric" placeholder="8080" value={target} onChange={(e) => setTarget(asciiNumber(e.target.value).trim())} />
          <span className="help">{t("easy.targetHint")}</span>
        </div>
        <label><input type="checkbox" checked={expose} onChange={(e) => setExpose(e.target.checked)} /> {t("easy.public")}</label>
        <p className="help">{t(expose ? "easy.publicHint" : "easy.localHint")}</p>
      </>}
      {stage === "measuring" && <p role="status">{progress}</p>}
      {stage === "review" && plan && <>
        <p>{t("easy.review")}</p>
        <dl className="command-metrics">
          <div><dt>{t("easy.primary")}</dt><dd>{benchLabel(plan.main.transport)} · {t(`bench.mode.${plan.main.mode}`)}<br /><bdi>{plan.request.dial}</bdi></dd></div>
          <div><dt>{t("easy.forward")}</dt><dd><bdi>{plan.request.forwards[0].listen}</bdi><br /><bdi>{plan.request.forwards[0].target}</bdi></dd></div>
          <div><dt>{t("easy.loss")}</dt><dd>{num(100 * (1 - plan.main.latency!.received / plan.main.latency!.sent), 1)}%<br />{num(plan.main.download_mbps!, 1)} ↓ / {num(plan.main.upload_mbps!, 1)} ↑ Mbps</dd></div>
        </dl>
        <p className="small">{t("easy.pairLine", { entry: serverName(entry), exit: serverName(exit) })}</p>
        <p className="small">{plan.alternative ? t("easy.alt", { route: benchLabel(plan.alternative.transport), path: plan.alternative.path, mode: t(`bench.mode.${plan.alternative.mode}`) }) : t("easy.noAlt")}</p>
        {plan.warnings.map((w, i) => <p key={i} className="warn-text small">{w}</p>)}
      </>}
      {stage === "building" && <>
        {!op && <p role="status">{t("easy.applying")}</p>}
        <Checklist op={op} />
        {op?.state === "done" && <p className="ok">{t("tun.done")}</p>}
        {op?.state === "failed" && <>
          <p className="err" role="alert">{t("tun.failed", { why: opError(t, op.error, names) })}</p>
          <p>{t(op.undone ? "tun.undone" : "tun.notUndone")}</p>
        </>}
      </>}
      {error && <p className="err" role="alert">{error}</p>}
      </div>
    </Dialog>
  );
}
