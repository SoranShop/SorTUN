import { expect, test } from "@playwright/test";
import type { Bench, BenchCandidate, PairRequest, ServerInfo } from "../src/api";
import { goTo, signIn } from "./helpers";

const server: ServerInfo = {
  id: "local", name: "Entry", local: true, online: true, version: "3.3.3", arch: "x86_64", hostname: "entry",
  addr: "192.0.2.10", seen_secs: 1, health: null, tunnels: [],
};
const sent = 20;
const good: BenchCandidate = {
  key: "reverse:public:tcpmux", transport: "tcpmux", mode: "reverse", listener: "local", host: "192.0.2.10", port: 3081,
  path: "public", network: null, state: "ok", connect_ms: 10,
  latency: { sent, received: sent, p50_ms: 20, p99_ms: 25, jitter_ms: 2 },
  loaded: null, download_mbps: 23, upload_mbps: 19, score: 90,
  parts: { speed: 50, latency: 85, stability: 95 }, error: null,
};
const faster: BenchCandidate = {
  ...good, key: "direct:public:kcp", transport: "kcp", mode: "direct", listener: "edge", host: "198.51.100.20",
  latency: { ...good.latency!, received: 18 }, download_mbps: 400, upload_mbps: 350,
};
const reply = (ok: boolean) => ({ entry: { ok, conflicts: [], warnings: [] }, exit: { ok, conflicts: [], warnings: [] } });

for (const scenario of ["success", "no-route", "late-conflict"] as const) {
  const noRoute = scenario === "no-route";
  const name = noRoute ? "does not build when no measured route passes" : scenario === "late-conflict" ? "does not build when a port becomes occupied during review" : "chooses stability and waits before applying";
  test(`easy setup ${name}`, async ({ page }) => {
    let calls = 0;
    const checks: PairRequest[] = [];
    const saves: PairRequest[] = [];
    await page.route("**/api/servers", (r) => r.fulfill({ json: { agents: true, servers: [server, { ...server, id: "edge", name: "Destination", arch: "aarch64", local: false }] } }));
    await page.route("**/api/ports?server=*", (r) => r.fulfill({ json: { ports: [{ port: 3080 }, { port: 8080 }] } }));
    await page.route("**/api/bench", (r) => {
      calls++;
      expect(r.request().postDataJSON()).toMatchObject({ entry: "local", exit: "edge", port: 3081 });
      return r.fulfill({ json: { id: "easy-lab" } });
    });
    const report: Bench = {
      id: "easy-lab", entry: "local", exit: "edge", profile: "balanced", state: "done", started: 1, finished: 2,
      candidates: noRoute ? [{ ...good, upload_mbps: null }] : [faster, good],
      best: faster.key, error: null,
    };
    await page.route("**/api/bench?id=*", (r) => r.fulfill({ json: report }));
    await page.route("**/api/tunnels/check", (r) => { checks.push(r.request().postDataJSON()); return r.fulfill({ json: reply(scenario !== "late-conflict" || checks.length === 1) }); });
    await page.route("**/api/tunnels", (r) => { saves.push(r.request().postDataJSON()); return r.fulfill({ json: { op: "easy-op" } }); });
    await page.route("**/api/op?id=*", (r) => r.fulfill({ json: { id: "easy-op", kind: "create", state: "done", steps: [], error: null } }));
    await signIn(page);
    await goTo(page, "tunnels");
    await page.getByRole("button", { name: "Easy setup", exact: true }).click();
    const modal = page.getByRole("dialog", { name: "Easy setup" });
    await modal.getByLabel("Entry server").selectOption("local");
    await modal.getByLabel("Destination server").selectOption("edge");
    await modal.getByLabel("Destination service port").fill("۸۰۸۰");
    await modal.getByRole("button", { name: "Find a route" }).click();
    if (noRoute) {
      await expect(modal.getByRole("alert")).toContainText("No route passed");
      expect(checks).toHaveLength(0);
      expect(saves).toHaveLength(0);
    } else {
      await expect(modal.getByText("192.0.2.10:3081", { exact: true })).toBeVisible();
      await expect(modal.getByText(/Tested alternative: KCP/)).toBeVisible();
      expect(checks).toHaveLength(1);
      expect(saves).toHaveLength(0);
      await modal.getByRole("button", { name: "Apply and create tunnel" }).click();
      if (scenario === "late-conflict") {
        await expect(modal.getByRole("alert")).toContainText("did not pass the checks");
        expect(checks).toHaveLength(2);
        expect(saves).toHaveLength(0);
        return;
      }
      await expect(modal.getByRole("button", { name: "Open the tunnel" })).toBeVisible();
      expect(checks).toHaveLength(2);
      expect(saves).toEqual([expect.objectContaining({
        entry: "local", exit: "edge", mode: "reverse", transport: "tcpmux", dial: "192.0.2.10:3081",
        forwards: [{ protocol: "tcp", listen: "127.0.0.1:8081", target: "127.0.0.1:8080" }],
      })]);
      expect(saves[0]).not.toHaveProperty("fallback");
    }
    expect(calls).toBe(1);
  });
}
