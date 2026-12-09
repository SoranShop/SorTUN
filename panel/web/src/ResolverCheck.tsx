import { useEffect, useRef, useState } from "react";
import { ApiError, api } from "./api";
import type { ResolverReport, ServerInfo } from "./api";
import { useApp } from "./store";
import { Dialog } from "./ui";

type Result = {
  status: ResolverReport["outcome"] | "offline" | "upgrade" | "unavailable";
  ms?: number;
};

export function ResolverCheck({ servers, onClose }: { servers: ServerInfo[]; onClose: () => void }) {
  const { t, num } = useApp();
  const active = useRef<AbortController | null>(null);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<Record<string, Result>>({});
  useEffect(() => () => active.current?.abort(), []);

  const run = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setResults({});
    setRunning(true);
    const queue = servers.slice();
    const worker = async () => {
      while (!controller.signal.aborted && queue.length) {
        const server = queue.shift()!;
        let result: Result;
        if (!server.online) {
          result = { status: "offline" };
        } else {
          try {
            const check = await api.resolverCheck(server.id, controller.signal);
            result = { status: check.outcome, ms: check.elapsed_ms };
          } catch (e) {
            const code = e instanceof ApiError ? e.code : "";
            result = {
              status: code === "server_offline" ? "offline"
                : code === "old_agent_resolver_check" ? "upgrade" : "unavailable",
            };
          }
        }
        if (!controller.signal.aborted) setResults((previous) => ({ ...previous, [server.id]: result }));
      }
    };
    try {
      await Promise.all([worker(), worker(), worker()]);
    } finally {
      if (!controller.signal.aborted) {
        active.current = null;
        setRunning(false);
      }
    }
  };

  return (
    <Dialog title={t("resolver.title")} onClose={onClose}>
      <p className="small muted">{t("resolver.help")}</p>
      <button className="btn btn-primary btn-sm" type="button" disabled={running || !servers.length} onClick={() => void run()}>
        {t(running ? "resolver.running" : "resolver.run")}
      </button>
      <ul aria-live="polite">
        {servers.map((server) => {
          const r = results[server.id];
          return (
            <li key={server.id}>
              <b>{server.name}</b>{" · "}
              {t(`resolver.${r?.status ?? (running ? "pending" : "notChecked")}`)}
              {r?.ms !== undefined && r.status !== "busy" && <> · {t("resolver.elapsed", { value: num(r.ms) })}</>}
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
