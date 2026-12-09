import { SectionGuide } from "./SectionGuide";
import type { Tunnel } from "./derive";
import { useApp } from "./store";
import { Card, Icon } from "./ui";

// "Connected through" is what the dialing daemon reports, not a per-address health check.
// In particular an unselected address is not proof that the route lost traffic.
export function RouteRecovery({ dialer }: { dialer: Tunnel["entry"] }) {
  const { t } = useApp();
  const configured = dialer?.tunnel.remote;
  const peer = dialer?.tunnel.status?.peer;
  if (!dialer || !configured || !peer?.remote) return null;
  const connected = dialer.server.online && dialer.tunnel.active !== false && peer.connected;
  const active = connected ? peer.remote === configured ? "primary" : "fallback" : null;

  return (
    <Card title={t("routeMap.title")} sub={t("routeMap.sub")} className="route-map-card">
      <SectionGuide section="route" />
      <p className="small muted">{t("autoFit.addressHint")}</p>
      <div className="route-map" data-active={active ?? "none"}>
        <div className="route-map-node route-map-origin">
          <Icon name="servers" size={23} />
          <div>
            <strong>{t("routeMap.origin")}</strong>
            <span className="route-map-value" dir="auto">{dialer.server.name}</span>
          </div>
        </div>

        <svg className="route-map-lines" viewBox="0 0 160 160" preserveAspectRatio="none" aria-hidden="true">
          <path className="route-map-primary-line" d="M 0 80 C 50 80 46 36 100 36 H 152 M 151 36 L 143 28 M 151 36 L 143 44" />
          <path className="route-map-fallback-line" d="M 0 80 C 50 80 46 124 100 124 H 152 M 151 124 L 143 116 M 151 124 L 143 132" />
        </svg>

        {(["primary", "fallback"] as const).map((branch) => {
          const selected = active === branch;
          const address = branch === "primary" ? configured : selected ? peer.remote : null;
          return (
            <div className={`route-map-node route-map-${branch}${selected ? " is-active" : ""}`} data-route={branch} key={branch}>
              <Icon name="servers" size={21} />
              <div>
                <strong>{t(`routeMap.${branch}`)}</strong>
                {address && <span className="route-map-value mono" dir="ltr">{address}</span>}
                <span className="route-map-status">{t(selected ? "routeMap.active" : active ? "routeMap.inactive" : "routeMap.unconfirmed")}</span>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
