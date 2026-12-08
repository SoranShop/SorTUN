import { kindLabel } from "./api";
import type { Link, Network } from "./api";
import { useApp } from "./store";

/** The link between two servers in a network, if there is one. */
export const linkBetween = (links: Link[], network: string, a: string, b: string): Link | undefined =>
  links.find((l) => l.network === network && ((l.a === a && l.b === b) || (l.a === b && l.b === a)));

/** Reuse a link between the two selected servers before offering to provision a new one. */
export function preferredNetwork(networks: Network[], links: Link[], entry: string, exit: string): string {
  const existing = networks.filter((n) => linkBetween(links, n.id, entry, exit));
  return (existing.find((n) => n.kind !== "vxlan") ?? existing[0] ?? networks.find((n) => n.kind !== "vxlan") ?? networks[0])?.id ?? "";
}

/** Benchmark never provisions a network: say which GRE route is available for this pair. */
export function GreBenchmarkStatus({ entry, exit, links, networks }: { entry: string; exit: string; links?: Link[]; networks?: Network[] }) {
  const { t } = useApp();
  const link = links?.find((l) => l.kind !== "vxlan" && ((l.a === entry && l.b === exit) || (l.a === exit && l.b === entry)));
  if (!links) return <p className="small muted">{t("bench.gre.available")}</p>;
  const network = link && networks?.find((n) => n.id === link.network)?.name;
  return <p className="small muted">{link ? network ? t("bench.gre.readyNamed", { name: network }) : t("bench.gre.ready") : t("bench.gre.missing")}</p>;
}

/** The link that has `host` as the address of one of its ends: what a tunnel over a private network listens on. */
export const linkWithAddress = (links: Link[], host: string): Link | undefined => (host ? links.find((l) => l.addr_a === host || l.addr_b === host) : undefined);

/**
 * Run the tunnel over a private (GRE or VXLAN) network: it listens on and dials the private address of the
 * server that accepts its connections, in either mode, so it never uses the public ones. Used by the
 * wizard and by the edit page (where unticking it puts the tunnel back on the public addresses).
 */
export function GreChoice({
  value,
  onChange,
  networks,
  links,
  entry,
  exit,
  acceptor,
  port,
  serverName,
}: {
  value: string;
  onChange: (network: string) => void;
  networks: Network[];
  links: Link[];
  entry: string;
  exit: string;
  /** The server that listens for the tunnel's connections (the entry when reverse, the exit when direct). */
  acceptor: string;
  port: string;
  serverName: (id: string) => string;
}) {
  const { t } = useApp();
  const link = value ? linkBetween(links, value, entry, exit) : undefined;
  const addr = link ? (link.a === acceptor ? link.addr_a : link.addr_b) : "";
  return (
    <div className="field gre-choice">
      <label className="check">
        <input type="checkbox" checked={!!value} disabled={networks.length === 0 && !value} onChange={(e) => onChange(e.target.checked ? preferredNetwork(networks, links, entry, exit) : "")} /> {t("wz.gre")}
      </label>
      {networks.length === 0 && !value && <span className="help">{t("wz.greNone")}</span>}
      {value && (
        <>
          <select className="select" aria-label={t("wz.greNet")} value={value} onChange={(e) => onChange(e.target.value)} style={{ maxWidth: 360 }}>
            {networks.map((n) => (
              <option key={n.id} value={n.id}>
                {n.name} ({n.cidr}, {kindLabel(n.kind)}
                {n.ipv6 ? " · IPv6" : ""})
              </option>
            ))}
          </select>
          <span className="help">{t("wz.greText")}</span>
          {/* The address is isolated left to right, so a Persian sentence around it keeps its order. */}
          {link?.ipv6 && (
            <span className="help">
              <span className="tag">IPv6</span> {t("wz.greOver6")}
            </span>
          )}
          <span className="help">{link ? t("wz.greAddrs", { addr: `⁦${addr}:${port}⁩`, server: `⁨${serverName(acceptor)}⁩` }) : t("wz.greNew")}</span>
        </>
      )}
    </div>
  );
}
