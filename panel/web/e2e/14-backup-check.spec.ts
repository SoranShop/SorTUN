import { expect, test } from "@playwright/test";
import type { BackupReport, ServerInfo, Spec, TunnelInfo } from "../src/api";
import { goTo, signIn } from "./helpers";

const primary = "primary.example:3080";
const standby = "standby.example:3080";
const tunnel: TunnelInfo = {
  name: "standby-lab", role: "entry", mode: "direct", transport: "tcpmux", profile: "balanced",
  listen: null, remote: primary, forwards: [], active: true, status: null, error: null, rate_mbps: null,
};
const entry: ServerInfo = {
  id: "local", name: "Entry lab", local: true, online: true, version: "3.3.6", arch: "x86_64",
  hostname: "lab", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [tunnel],
};
const spec: Spec = {
  name: tunnel.name, role: tunnel.role, mode: tunnel.mode, transport: tunnel.transport,
  remote: primary, fallback: [standby],
  forwards: [
    { listen: "127.0.0.1:8081", target: "127.0.0.1:443", protocol: "tcp" },
    { listen: "127.0.0.1:8082", target: "127.0.0.1:80", protocol: "tcp+udp" },
    { listen: "127.0.0.1:8083", target: "127.0.0.1:53", protocol: "udp" },
  ],
};

test("a shared IP cannot show as ready; a second check only probes the authorized service", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/servers", (r) => r.fulfill({ json: { agents: false, servers: [entry] } }));
  await page.route("**/api/tunnel?**", (r) => r.fulfill({ json: spec }));
  let outcome: BackupReport["outcome"] = "shared_ip";
  const bodies: unknown[] = [];
  const mutations: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && /\/api\/tunnels(?:\/|$)/.test(req.url()) &&
      !req.url().endsWith("/backup-check")) mutations.push(req.url());
  });
  await page.route("**/api/tunnels/backup-check", (r) => {
    bodies.push(r.request().postDataJSON());
    return r.fulfill({ json: { outcome, endpoint: outcome === "ready" ? "192.0.2.20:3080" : null, elapsed_ms: 12 } });
  });
  await signIn(page, { lang: "fa" });
  await goTo(page, "tunnels");
  await page.getByRole("button", { name: tunnel.name, exact: true }).click();
  await page.locator("#td-tab-tools").click();
  const check = page.getByRole("button", { name: "تست پشتیبان", exact: true });
  await expect(check).toBeEnabled();
  expect(bodies).toHaveLength(0);
  await expect(page.getByLabel("سرویس TCP برای آزمون").locator("option")).toHaveCount(2);
  await check.click();
  const result = page.locator(".backup-check-result");
  await expect(result).toContainText("این دو آدرس IP مشترک دارند");
  await expect(result).not.toHaveClass(/is-ready/);

  await page.getByLabel("سرویس TCP برای آزمون").selectOption("127.0.0.1:80");
  await expect(result).toHaveCount(0);
  outcome = "ready";
  await check.click();
  await expect(result).toHaveClass(/is-ready/);
  await expect(result).toContainText("192.0.2.20:3080");
  expect(bodies).toEqual([
    { name: tunnel.name, server: "local", endpoint: standby, target: "127.0.0.1:443" },
    { name: tunnel.name, server: "local", endpoint: standby, target: "127.0.0.1:80" },
  ]);
  const box = (await result.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(391);
  expect(mutations).toEqual([]);
});
