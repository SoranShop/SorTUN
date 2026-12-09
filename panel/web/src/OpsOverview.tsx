import type { ReactNode } from "react";
import { useApp } from "./store";
import { Icon } from "./ui";

type Props = {
  stale: boolean;
  onPrimary: () => void;
  onServers: () => void;
  children: ReactNode;
};

export function OpsOverview({ stale, onPrimary, onServers, children }: Props) {
  const { lang } = useApp();
  const fa = lang === "fa";

  return (
    <section className="ops-overview" aria-labelledby="ops-overview-title">
      <header className="ops-desk-heading">
        <h2 id="ops-overview-title">{fa ? "راهنمای مسیرها" : "Route inspector"}</h2>
        <span className={`ops-overview-state ${stale ? "is-stale" : ""}`}>
          <i className={`dot ${stale ? "warn" : "up"}`} aria-hidden="true" />
          {stale ? (fa ? "آخرین گزارش" : "Last report") : (fa ? "گزارش تازه" : "Current report")}
        </span>
      </header>
      <div className="ops-overview-actions">
        <button type="button" className="btn btn-primary" onClick={onPrimary}>
          <Icon name="plus" size={16} />{fa ? "نصب آسان" : "Easy setup"}
        </button>
        <button type="button" className="btn btn-ghost" onClick={onServers}>{fa ? "مدیریت سرورها" : "Manage servers"}</button>
      </div>
      <div className="ops-desk-body">{children}</div>
    </section>
  );
}
