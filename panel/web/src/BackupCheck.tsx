import { useEffect, useState } from "react";
import { api, ApiError } from "./api";
import type { BackupReport, Spec } from "./api";
import type { Tunnel } from "./derive";
import { useApp } from "./store";
import { Card, Icon } from "./ui";
import { BackupDnsSettings } from "./BackupDnsSettings";

const supported = (spec: Spec) => spec.mode === "direct" &&
  (spec.transport === "tcpmux" || spec.transport === "auto");

export function BackupCheck({ tunnel }: { tunnel: Tunnel }) {
  const { t, lang, num } = useApp();
  const id = tunnel.entry?.server.id;
  const online = tunnel.entry?.server.online;
  const [spec, setSpec] = useState<Spec>();
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [endpoint, setEndpoint] = useState("");
  const [target, setTarget] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<{ report: BackupReport; at: Date }>();

  useEffect(() => {
    let current = true;
    setSpec(undefined);
    setResult(undefined);
    setError("");
    if (!id || !online) {
      setLoading(false);
      return;
    }
    setLoading(true);
    void api.tunnelSpec(id, tunnel.name).then((value) => {
      if (!current) return;
      setSpec(value);
      setEndpoint(value.fallback?.[0] ?? "");
      setTarget(value.forwards.find((f) => f.protocol === "tcp" || f.protocol === "tcp+udp")?.target ?? "");
    }).catch(() => {
      if (current) setError(t("backupCheck.unavailable"));
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [id, online, reload, t, tunnel.name]);

  const check = async () => {
    if (!id || !online || !endpoint || !target || running) return;
    setError("");
    setResult(undefined);
    setRunning(true);
    try {
      const report = await api.tunnelBackupCheck({ name: tunnel.name, server: id, endpoint, target });
      setResult({ report, at: new Date() });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      setError(code === "old_agent_backup_dns"
        ? (lang === "fa" ? "برای DNS خصوصی، agent ورودی را به ۳.۳.۷ یا بالاتر به‌روزرسانی کنید." : "Private DNS requires entry agent 3.3.7 or newer.")
        : t(code === "old_agent_backup_check" ? "backupCheck.upgrade" : "backupCheck.unavailable"));
    } finally {
      setRunning(false);
    }
  };
  const tcpTargets = [...new Set(spec?.forwards.filter((f) => f.protocol === "tcp" || f.protocol === "tcp+udp").map((f) => f.target) ?? [])];
  const errorLine = error && <p className="warn-text small" role="alert">{error}</p>;
  const availability = !online ? "unavailable" : loading ? "reading" : spec && !supported(spec) ? "unsupported"
    : spec && !spec.fallback?.length ? "missing" : spec && !tcpTargets.length ? "noTarget" : null;

  return (
    <Card title={t("backupCheck.title")} sub={t("backupCheck.intro")}>
      {availability && <p className="small muted" role="status">{t(`backupCheck.${availability}`)}</p>}
      {spec && !availability && (
        <>
          <div className="grid-2">
            <label className="field">{t("backupCheck.endpoint")}
              <select className="text mono" dir="ltr" value={endpoint} disabled={running} onChange={(e) => {
                setEndpoint(e.target.value); setResult(undefined); setError("");
              }}>
                {[...new Set(spec.fallback)].map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <label className="field">{t("backupCheck.target")}
              <select className="text mono" dir="ltr" value={target} disabled={running} onChange={(e) => {
                setTarget(e.target.value); setResult(undefined); setError("");
              }}>
                {tcpTargets.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
          </div>
          <div className="command-action">
            <button type="button" className="btn btn-primary btn-sm" disabled={running || !endpoint || !target} onClick={() => void check()}>
              <Icon name="gauge" size={16} />{t(running ? "backupCheck.running" : "backupCheck.run")}
            </button>
            <span className="small muted">{t("backupCheck.method")}</span>
          </div>
        </>
      )}
      {spec && !availability && <BackupDnsSettings disabled={running} />}
      {errorLine}
      {!loading && !running && online && (error || result?.report.outcome === "changed") && (
        <button type="button" className="linklike small" onClick={() => setReload((n) => n + 1)}>{t("backupCheck.refresh")}</button>
      )}
      {result && (
        <div className={`backup-check-result ${result.report.outcome === "ready" ? "is-ready" : ""}`} role="status">
          <strong>{t(`backupCheck.result.${result.report.outcome}`)}</strong>
          <span className="small muted">
            {new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en", { timeStyle: "medium" }).format(result.at)}
            {result.report.endpoint && <> · <bdi>{result.report.endpoint}</bdi></>}
            {result.report.dns_used && <> · DNS <bdi>{result.report.dns_used}</bdi></>}
            {!!result.report.elapsed_ms && <> · <bdi>{num(result.report.elapsed_ms)} ms</bdi></>}
          </span>
          {result.report.outcome === "ready" && <span className="small muted">{t("backupCheck.limit")}</span>}
        </div>
      )}
    </Card>
  );
}
