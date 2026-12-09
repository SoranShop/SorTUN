import { expect, test } from "@playwright/test";
import type { Bench, BenchCandidate, ServerInfo, TunnelInfo } from "../src/api";
import { measuredAutoOrder } from "../src/auto-order";
import { goTo, signIn } from "./helpers";

const host = "192.0.2.10";
const args = { entry: "local", exit: "other", profile: "balanced", mode: "reverse", host };
const latency = { p50_ms: 9, p99_ms: 12, jitter_ms: 1, sent: 10, received: 10 };
const base: BenchCandidate = {
  key: "tcp", transport: "tcpmux", mode: "reverse", network: null, listener: "local",
  host, path: "public", port: 3080, state: "ok", error: null, connect_ms: 10, latency,
  download_mbps: 105, upload_mbps: 42, loaded: latency, score: 97, parts: null,
};
const kcp: BenchCandidate = { ...base, key: "udp", transport: "kcp", upload_mbps: 84 };
const report = (): Bench => {
  const now = Date.now();
  return {
    ...args, id: "auto-lab", state: "done", error: null, started: now - 1200, finished: now, best: "tcp",
    candidates: [
      base, kcp,
      { ...base, key: "ws", transport: "ws", upload_mbps: 180, loaded: { ...latency, received: 8 } },
      { ...base, key: "quic", transport: "quic", upload_mbps: 180 },
    ],
  };
};
const server: ServerInfo = {
  id: "local", name: "Entry lab", local: true, online: true, version: "3.3.5",
  arch: "x86_64", hostname: "lab", addr: host, seen_secs: null, health: null, tunnels: [],
};

test("Auto ordering ignores loss, unsupported modes, stale and partial reports", () => {
  const bench = report();
  expect(measuredAutoOrder(bench, args).map((c) => c.transport)).toEqual(["kcp", "tcpmux"]);
  expect(measuredAutoOrder({ ...bench, quick: true }, args)).toEqual([]);
  expect(measuredAutoOrder({ ...bench, error: "timeout" }, args)).toEqual([]);
  expect(measuredAutoOrder({ ...bench, state: "stopped" }, args)).toEqual([]);
  expect(measuredAutoOrder(bench, { ...args, host: "backup.example" })).toEqual([]);
  expect(measuredAutoOrder(bench, { ...args, mode: "direct" })).toEqual([]);
  expect(measuredAutoOrder(bench, args, bench.finished! + 25 * 60 * 60 * 1000)).toEqual([]);
});

test("benchmark gives Auto a draft without saving anything", async ({ page }) => {
  await page.route("**/api/servers", (r) => r.fulfill({ json: {
    agents: true, servers: [server, { ...server, id: "other", name: "Destination lab", local: false }],
  } }));
  await page.route("**/api/bench/last?**", (r) => r.fulfill({ json: { bench: report() } }));
  const writes: string[] = [];
  let checked: { transport: string; auto_order?: string[] } | undefined;
  await page.route("**/api/tunnels/check", (r) => {
    checked = r.request().postDataJSON();
    return r.fulfill({ json: { entry: { ok: true, conflicts: [] }, exit: { ok: true, conflicts: [] } } });
  });
  page.on("request", (req) => { if (req.method() === "POST" && /\/api\/.*tunnel/.test(req.url())) writes.push(req.url()); });
  await signIn(page);
  await goTo(page, "tunnels");
  await page.locator(".page-band .btn-primary").click();
  await page.locator("#wz-name").fill("bench-auto-lab");
  await page.locator(".pick-list").nth(0).locator("button").nth(0).click();
  await page.locator(".pick-list").nth(1).locator("button").nth(1).click();
  await page.locator(".wz-foot .btn-primary").click();
  const wizard = page.getByRole("dialog");
  const plan = wizard.getByRole("region", { name: "Auto order from benchmark" });
  await expect(plan.locator("li").nth(0)).toContainText("KCP");
  await expect(plan.locator("li").nth(1)).toContainText("TCPMux");
  await expect(plan.locator("li")).toHaveCount(2);
  await plan.getByRole("button", { name: "Use this order in Auto" }).click();
  await expect(wizard.locator(".auto-selection")).toContainText("KCP → TCPMux");
  await wizard.getByRole("button", { name: "Use default order" }).click();
  await expect(wizard.locator(".auto-selection")).toHaveCount(0);
  await plan.getByRole("button", { name: "Use this order in Auto" }).click();
  await page.locator(".wz-foot .btn-primary").click();
  await page.locator(".wz-foot .btn-primary").click();
  await page.locator("#wz-ports").fill("4080");
  await page.locator(".wz-foot .btn-primary").click();
  await expect.poll(() => checked?.auto_order).toEqual(["kcp", "tcpmux"]);
  expect(checked?.transport).toBe("auto");
  expect(writes.every((u) => u.endsWith("/tunnels/check"))).toBeTruthy();
});

test("Persian mobile diagram separates transports and destination failover", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const primary = "primary.example:3080";
  const tunnel: TunnelInfo = {
    name: "auto-lab", role: "entry", mode: "direct", transport: "auto", profile: "balanced",
    auto_order: ["kcp", "tcpmux"], listen: null, remote: primary, forwards: [], active: true,
    status: {
      peer: { connected: true, remote: primary, transport: "kcp", sessions: 1, rtt_ms: 12, last_error: null },
      totals: { bytes_up: 2000, bytes_down: 5000, tcp_open: 2, udp_flows: 0 },
    },
    error: null, rate_mbps: 2,
  };
  await page.route("**/api/servers", (r) => r.fulfill({ json: { agents: false, servers: [{ ...server, tunnels: [tunnel] }] } }));
  await signIn(page, { lang: "fa" });
  await goTo(page, "tunnels");
  await page.getByRole("button", { name: "auto-lab", exact: true }).click();
  const scene = page.locator(".command-route");
  await expect(scene.locator('.auto-lanes [data-route="active"]')).toContainText("KCP");
  await expect(scene).toContainText("روش‌های جایگزین روی همین مقصد");
  await expect(page.locator(".route-map-card")).toContainText("دو نام روی یک IP");
  const rect = (await scene.boundingBox())!;
  expect(rect.x + rect.width).toBeLessThanOrEqual(391);
  if (process.env.SORTUN_AUTO_SCREENSHOT) {
    await scene.screenshot({ path: process.env.SORTUN_AUTO_SCREENSHOT, animations: "disabled" });
  }
});
