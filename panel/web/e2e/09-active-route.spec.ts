import { expect, test } from "@playwright/test";
import type { ServerInfo, TunnelInfo, TunnelStatus } from "../src/api";
import { goTo, signIn } from "./helpers";

const primary = "192.0.2.10:3080";
const standby = "192.0.2.20:3080";
const baseTunnel: TunnelInfo = {
  name: "route-lab", role: "entry", mode: "direct", transport: "tcpmux", profile: "balanced",
  listen: null, remote: primary, forwards: [], active: true, status: null, error: null, rate_mbps: null,
};
const server: ServerInfo = {
  id: "local", name: "Test server", local: true, online: true, version: "3.1.5",
  arch: "x86_64", hostname: "localhost", addr: null, seen_secs: null, health: null, tunnels: [],
};
const report = (remote: string | null, connected: boolean): TunnelStatus => ({
  peer: { connected, remote, sessions: connected ? 1 : 0, rtt_ms: null, last_error: null },
  totals: { bytes_up: 0, bytes_down: 0, tcp_open: 0, udp_flows: 0 },
});

for (const [lang, onPrimary, onFallback] of [
  ["en", "Active route (primary)", "Active route (fallback)"],
  ["fa", "مسیر فعال (اصلی)", "مسیر فعال (پشتیبان)"],
] as const) {
  test(`show the connected fallback separately from the configuration (${lang})`, async ({ page }) => {
    let status = report(primary, true);
    let online = true;
    await page.route("**/api/servers", (route) =>
      route.fulfill({ json: { servers: [{ ...server, online, tunnels: [{ ...baseTunnel, status }] }], agents: false } }),
    );
    await signIn(page, { lang });
    await goTo(page, "tunnels");
    await page.getByRole("button", { name: "route-lab", exact: true }).click();
    const card = page.locator(".td-sides .review-card").first();
    const diagram = page.locator(".route-map-card");
    const map = diagram.locator(".route-map");
    const branch = (kind: "primary" | "fallback") => map.locator(`[data-route="${kind}"]`);
    await expect(map).toHaveAttribute("data-active", "primary");
    await expect(branch("primary").getByText(primary, { exact: true })).toBeVisible();
    await expect(card.getByText(onPrimary, { exact: true })).toBeVisible();

    status = report(standby, true);
    await expect(card.getByText(onFallback, { exact: true })).toBeVisible();
    await expect(card.getByText(primary, { exact: true })).toBeVisible();
    await expect(card.getByText(standby, { exact: true })).toBeVisible();
    await expect(map).toHaveAttribute("data-active", "fallback");
    await expect(branch("fallback").getByText(standby, { exact: true })).toBeVisible();
    for (const section of ["route", "health"]) {
      const guide = page.locator(`[data-guide="${section}"]`);
      await expect(guide.getByRole("list", { includeHidden: true })).toBeHidden();
      await guide.locator("summary").press("Enter");
      await expect(guide.getByRole("list")).toBeVisible();
      await guide.locator("summary").press("Enter");
    }

    if (lang === "fa") {
      const screenshot = process.env.SORTUN_ROUTE_SCREENSHOT;
      if (screenshot) {
        await expect(page.locator(".toast")).toHaveCount(0, { timeout: 10_000 });
        await diagram.screenshot({ path: screenshot, animations: "disabled" });
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(branch("fallback").getByText(standby, { exact: true })).toBeVisible();
      const bounds = await diagram.boundingBox();
      expect(bounds).not.toBeNull();
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(391);
    }

    status = report(primary, true);
    await expect(card.getByText(onPrimary, { exact: true })).toBeVisible();
    await expect(card.getByText(standby, { exact: true })).toHaveCount(0);

    online = false;
    await expect(map).toHaveAttribute("data-active", "none");
    await expect(card.getByText(onPrimary, { exact: true })).toHaveCount(0);

    online = true;
    status = report(primary, false);
    await expect(card.getByText(onPrimary, { exact: true })).toHaveCount(0);
    await expect(card.getByText(onFallback, { exact: true })).toHaveCount(0);
    await expect(card.getByText(primary, { exact: true })).toBeVisible();
    await expect(map).toHaveAttribute("data-active", "none");

    status = report(null, true);
    await expect(diagram).toHaveCount(0);
  });
}

test("reverse mode maps the exit server as the dialing side", async ({ page }) => {
  const entry = { ...baseTunnel, mode: "reverse", remote: null, listen: "127.0.0.1:3080" };
  const exit = { ...baseTunnel, role: "exit", mode: "reverse", status: report(standby, true) };
  await page.route("**/api/servers", (route) =>
    route.fulfill({ json: {
      servers: [
        { ...server, name: "Entry listener", tunnels: [entry] },
        { ...server, id: "agent-a", name: "Exit dialer", local: false, tunnels: [exit] },
      ],
      agents: true,
    } }),
  );
  await signIn(page);
  await goTo(page, "tunnels");
  await page.getByRole("button", { name: "route-lab", exact: true }).click();
  const command = page.getByRole("region", { name: "Connection at a glance" });
  await expect(command.getByText("Fallback route", { exact: true })).toBeVisible();
  await expect(command.getByText("Entry listener", { exact: true })).toBeVisible();
  await expect(command.getByText("Exit dialer", { exact: true })).toBeVisible();
  const map = page.locator(".route-map");
  await expect(map).toHaveAttribute("data-active", "fallback");
  await expect(map.getByText("Exit dialer", { exact: true })).toBeVisible();
  await expect(map.getByText("Entry listener", { exact: true })).toHaveCount(0);
});


test("route snapshot flags lost panel data and the shortcut focuses Bench", async ({ page }) => {
  let reachable = true;
  const entry = { ...baseTunnel, status: report(primary, true), rate_mbps: 27 };
  const exit = { ...baseTunnel, role: "exit", listen: primary, remote: null };
  await page.route("**/api/servers", (route) => reachable ? route.fulfill({ json: {
    servers: [{ ...server, name: "Ingress", tunnels: [entry] },
      { ...server, id: "remote", local: false, name: "Egress", tunnels: [exit] }],
    agents: true,
  } }) : route.abort());
  await signIn(page);
  await goTo(page, "tunnels");
  await page.getByRole("button", { name: "route-lab", exact: true }).click();
  const route = page.getByRole("region", { name: "Connection at a glance" });
  await expect(route.getByText("Primary route", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await route.boundingBox();
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(391);
  reachable = false;
  await expect(route).toHaveAttribute("data-state", "stale");
  await expect(route.getByText(/These are the last reported numbers/)).toBeVisible();
  await page.getByRole("button", { name: "Open benchmark" }).click();
  await expect(page.locator(".command-bench-anchor")).toBeFocused();
});

test("do not confuse agent uptime with fresh traffic, and mark recovery", async ({ page }) => {
  let age = 1;
  let statusAvailable = false;
  let probe: TunnelStatus["probe"] = null;
  await page.route("**/api/servers", (route) => route.fulfill({ json: {
    agents: true,
    servers: [
      { ...server, name: "Managed ingress", tunnel_sample_secs: age, tunnels: [{ ...baseTunnel, status: statusAvailable ? { ...report(primary, true), probe } : null }] },
      { ...server, id: "remote", name: "Managed egress", local: false, tunnels: [{ ...baseTunnel, role: "exit", listen: primary, remote: null }] },
    ],
  } }));
  await signIn(page);
  await goTo(page, "tunnels");
  await page.getByRole("button", { name: "route-lab", exact: true }).click();
  const scene = page.getByRole("region", { name: "Connection at a glance" });
  const badge = scene.locator("[data-path-health]");
  await expect(badge).toHaveAttribute("data-path-health", "unmeasured");
  const sample = { outcome: "ok", target: "127.0.0.1:8080", ms: 10, error: null, secs_ago: 6, fails: 0, target_fails: 0, ok_total: 1, failed_total: 0 } as const;

  statusAvailable = true;
  probe = sample;
  await expect(badge).toHaveAttribute("data-path-health", "checked");
  probe = { ...sample, outcome: "target_failed", target_fails: 1 };
  await expect(badge).toHaveAttribute("data-path-health", "retrying");
  probe = { ...probe, target_fails: 2 };
  await expect(badge).toHaveAttribute("data-path-health", "blocked");
  await expect(scene.getByText("New traffic blocked", { exact: true })).toBeVisible();

  probe = sample;
  await expect(badge).toHaveAttribute("data-path-health", "checked");
  age = 35; // API answers, but the cached probe is six seconds older than the tunnel list.
  await expect(badge).toHaveAttribute("data-path-health", "stale");
  age = 1;
  probe = { ...sample, target: "" };
  await expect(badge).toHaveAttribute("data-path-health", "link-only");

  await goTo(page, "map");
  await expect(page.locator("#map-alt")).toContainText("route-lab: Tunnel replied; UDP target unverified");
  probe = sample;
  await expect(page.locator("#map-alt")).toContainText("route-lab: TCP probe passed");
  age = 35;
  await expect(page.locator("#map-alt")).toContainText("route-lab: Traffic unverified: old report");
});
