import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

for (const scenario of ["diverse", "unverified", "stale", "stopped"] as const) {
  test(`benchmark alternative: ${scenario}`, async ({ page }) => {
    const local = { id: "local", name: "Entry lab", local: true, online: true, version: "3.3.3", arch: "x86_64", hostname: "lab", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [] };
    await page.route("**/api/servers", (r) => r.fulfill({ json: { agents: true, servers: [local, { ...local, id: "other", name: "Destination lab", local: false }] } }));
    const candidate = {
      mode: "direct", network: null, listener: "other",
      host: "192.0.2.11", path: "public", port: 4000, state: "ok", error: null,
      connect_ms: 10, latency: { p50_ms: 9, p99_ms: 12, jitter_ms: 1, sent: 5, received: 5 },
      download_mbps: 105, upload_mbps: 42, loaded: null, parts: null,
    };
    const finished = Date.now() - (scenario === "stale" ? 25 * 60 * 60 * 1000 : 0);
    const report = {
      id: "alternative-lab", entry: "local", exit: "other", profile: "balanced",
      state: scenario === "stopped" ? "stopped" : "done", error: null,
      started: finished - 1200, finished, best: "tcp",
      candidates: [
        { ...candidate, key: "tcp", transport: "tcpmux", score: 97 },
        { ...candidate, key: "wss", transport: "wss", score: 96 },
        { ...candidate, key: "partial", transport: "quic", score: 95, upload_mbps: 0 },
        { ...candidate, key: "private", transport: "quic", score: 94, path: "gre" },
        { ...candidate, key: "udp", transport: "kcp", score: 90, upload_mbps: scenario === "unverified" ? null : 42 },
      ],
    };
    await page.route("**/api/bench/last?**", (r) => r.fulfill({ json: { bench: report } }));
    await signIn(page);
    await goTo(page, "tunnels");
    await page.locator(".page-band .btn-primary").click();
    await page.locator("#wz-name").fill(`alternate-${scenario}`);
    await page.locator(".pick-list").nth(0).locator("button").nth(0).click();
    await page.locator(".pick-list").nth(1).locator("button").nth(1).click();
    await page.locator(".wz-foot .btn-primary").click();
    const wizard = page.getByRole("dialog");
    await expect(wizard.getByRole("region", { name: "Recommended", exact: true })).toContainText("TCP");
    const backup = wizard.getByRole("region", { name: "Tested alternative" });
    if (scenario !== "diverse") {
      await expect(backup).toHaveCount(0);
    } else {
      await expect(backup).toContainText("KCP");
      await expect(backup).toContainText("This one uses UDP");
      await expect(backup).toContainText("42");
      await backup.getByRole("button", { name: /Use this.*KCP/ }).click();
      await expect(backup.locator(".bench-is-now")).toBeVisible();
    }
  });
}
