// Accessible path overview: structured text instead of painting the live state onto a canvas.
import type { Side, Tunnel } from "./derive";
import { pathEvidence, rateParts } from "./derive";
import type { Live } from "./Shell";
import { useApp } from "./store";
import { transportLabel } from "./transport";
import { Icon } from "./ui";

export function PathBadge({ tunnel, live }: { tunnel: Tunnel; live: Live }) {
  const { t } = useApp();
  const { state } = pathEvidence(tunnel, live.state === "lost");
  const tone = state === "checked" ? "up" : state === "disconnected" || state === "blocked" ? "down" : state === "stopped" ? "off" : "warn";
  return <span className={`pill ${tone}`} data-path-health={state}><i className={`dot ${tone}`} aria-hidden="true" />{t(`command.path.${state}`)}</span>;
}

export function RouteScene({ tunnel, live, kind, active }: {
  tunnel: Tunnel; live: Live; kind?: string; active?: "primary" | "fallback";
}) {
  const { t, num, lang } = useApp();
  const stale = live.state === "lost";
  const r = rateParts(tunnel.rate);
  const evidence = pathEvidence(tunnel, stale);
  const shown = tunnel.state === "up" && evidence.state !== "stale";
  const updated = live.at ? new Intl.DateTimeFormat(lang === "fa" ? "fa-IR" : "en", { timeStyle: "short" }).format(live.at) : null;
  const node = (side: Side | undefined, label: string) => (
    <div className="command-node">
      <span className="command-icon"><Icon name="servers" size={20} /></span>
      <div>
        <span className="command-kicker">{label}</span>
        <strong dir="auto">{side?.server.name ?? "—"}</strong>
        {side && !stale && <span className={side.server.online ? "ok small" : "muted small"}>{t(side.server.online ? "command.online" : "command.offline")}</span>}
      </div>
    </div>
  );

  return (
    <section className="command-route" aria-label={t("command.title")} data-state={stale ? "stale" : tunnel.state} data-evidence={evidence.state}>
      <div className="command-heading">
        <h3>{t("command.title")}</h3>
        <span className="command-fresh">{stale ? t("command.stale") : t("command.live")}{updated && <> · <bdi>{updated}</bdi></>}</span>
      </div>
      {stale && <p className="command-warning">{t("command.staleHint")}</p>}
      <div className="command-path">
        {node(tunnel.entry, t("tun.side.entry"))}
        <div className="command-bridge">
          <span className="command-kicker">{t(active === "fallback" ? "command.fallback" : active === "primary" ? "command.primary" : "command.transport")}</span>
          <strong className="mono" dir="ltr">{transportLabel(tunnel.transport, tunnel.via)}</strong>
          <PathBadge tunnel={tunnel} live={live} />
          {evidence.age !== null && evidence.state !== "stale" && evidence.state !== "unmeasured" && <span className="small muted">{t("command.path.age", { n: num(evidence.age) })}</span>}
          {kind && <span className="tag" dir="ltr">{kind}</span>}
        </div>
        {node(tunnel.exit, t("tun.side.exit"))}
      </div>
      <dl className="command-metrics">
        <div><dt>{t("td.rate")}</dt><dd><bdi>{shown ? `${num(r.value, r.decimals)} ${r.unit}` : "—"}</bdi></dd></div>
        <div><dt>{t("tun.rtt")}</dt><dd><bdi>{shown && tunnel.rtt != null ? `${num(tunnel.rtt)} ms` : "—"}</bdi></dd></div>
        <div><dt>{t("tun.conns")}</dt><dd><bdi>{shown ? num(tunnel.connections) : "—"}</bdi></dd></div>
      </dl>
    </section>
  );
}
