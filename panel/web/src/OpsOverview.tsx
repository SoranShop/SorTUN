import { useApp } from "./store";
import { Icon } from "./ui";

type Props = {
  online: number;
  servers: number;
  verified: number;
  tunnels: number;
  issues: number;
  stale: boolean;
  onPrimary: () => void;
  onServers: () => void;
};

const copy = {
  fa: {
    kicker: "مرکز کنترل شبکه",
    title: "مسیرها در یک نگاه",
    summary: "سلامت انتقال را جدا از وضعیت سرورها ببینید و برای راه‌اندازی یک مسیر تازه مستقیم سراغ نصب آسان بروید.",
    primary: "نصب آسان",
    servers: "مدیریت سرورها",
    ready: "داده‌ها به‌روزند",
    stale: "آخرین گزارش ثبت‌شده",
    online: "سرور آنلاین",
    verified: "تانل با تست TCP موفق",
    issues: "مورد نیازمند بررسی",
  },
  en: {
    kicker: "Network operations",
    title: "Your routes, at a glance",
    summary: "See traffic health separately from server reachability, and jump straight into guided setup for a new route.",
    primary: "Easy setup",
    servers: "Manage servers",
    ready: "Reports current",
    stale: "Last recorded report",
    online: "Servers online",
    verified: "Passing TCP probes",
    issues: "Need attention",
  },
} as const;

export function OpsOverview({ online, servers, verified, tunnels, issues, stale, onPrimary, onServers }: Props) {
  const { lang, num } = useApp();
  const c = copy[lang];
  return (
    <section className="ops-overview" aria-labelledby="ops-overview-title">
      <div className="ops-overview-main">
        <p className="ops-eyebrow"><Icon name="pulse" size={16} />{c.kicker}</p>
        <h2 id="ops-overview-title">{c.title}</h2>
        <p className="ops-overview-summary">{c.summary}</p>
        <div className="ops-overview-actions">
          <button type="button" className="btn btn-primary" onClick={onPrimary}>
            <Icon name="plus" size={18} />{c.primary}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onServers}>{c.servers}</button>
        </div>
      </div>
      <div className="ops-overview-board">
        <span className={`ops-overview-state ${stale ? "is-stale" : ""}`}>
          <i className={`dot ${stale ? "warn" : "up"}`} aria-hidden="true" />{stale ? c.stale : c.ready}
        </span>
        <dl>
          <div><dt><Icon name="servers" size={17} />{c.online}</dt><dd><bdi>{num(online)} / {num(servers)}</bdi></dd></div>
          <div><dt><Icon name="tunnels" size={17} />{c.verified}</dt><dd><bdi>{stale ? "—" : `${num(verified)} / ${num(tunnels)}`}</bdi></dd></div>
          <div><dt><Icon name="alert" size={17} />{c.issues}</dt><dd><bdi>{stale ? "—" : num(issues)}</bdi></dd></div>
        </dl>
      </div>
    </section>
  );
}
