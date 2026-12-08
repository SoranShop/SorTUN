import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

test("the web benchmark includes relay results, shows GRE, and applies a working relay", async ({ page }) => {
  const local = {
    id: "local", name: "Primary lab", hostname: "lab", local: true, online: true, version: "3.3.0",
    arch: "x86_64", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [],
  };
  await page.route("**/api/servers", (route) => route.fulfill({ json: {
    servers: [local, { ...local, id: "other", name: "Second lab", local: false, addr: "192.0.2.11" }], agents: true,
  } }));
  await page.route("**/api/bench/last?**", (route) => route.fulfill({ json: { bench: null } }));
  let external: boolean | undefined;
  const row = (transport: string, path: "public" | "gre", error: string | null = null) => ({
    key: `direct:${path}:${transport}`, mode: "direct", network: path === "gre" ? "private" : null,
    listener: "other", host: path === "gre" ? "10.0.0.2" : "192.0.2.11", transport, path, port: 4000,
    state: error ? "fail" : "ok", error, connect_ms: 10, latency: { p50_ms: 9, p99_ms: 12, jitter_ms: 1, sent: 5, received: 5 },
    download_mbps: error ? null : 150, upload_mbps: error ? null : 120, loaded: null, score: path === "gre" ? 92 : null, parts: null,
  });
  await page.route("**/api/bench", (route) => {
    external = route.request().postDataJSON().external_engines;
    return route.fulfill({ json: { id: "bench-lab" } });
  });
  await page.route("**/api/bench?id=bench-lab", (route) => route.fulfill({ json: {
    id: "bench-lab", entry: "local", exit: "other", profile: "balanced",
    started: Date.now() - 3000, finished: Date.now(), state: "done", error: null, ipv6: null,
    candidates: [row("kcp", "gre"), row("gost-v2", "public"), row("gost-v3", "public", "engine_missing:gost-v3"), row("haproxy", "public")],
  } }));

  await signIn(page);
  await goTo(page, "tunnels");
  await page.locator(".page-band .btn-primary").click();
  await page.locator("#wz-name").fill("bench-lab");
  await page.locator(".pick-list").nth(0).locator("button").nth(0).click();
  await page.locator(".pick-list").nth(1).locator("button").nth(1).click();
  await page.locator(".wz-foot .btn-primary").click();
  const wizard = page.getByRole("dialog");
  const engines = wizard.getByRole("checkbox", { name: /Also test GOST/ });
  await expect(engines).toBeChecked();
  await wizard.locator(".bench-intro .btn-primary").click();
  const results = wizard.getByRole("region", { name: "External forwarding engines" });
  await expect(results.getByText("GOST v2", { exact: true })).toBeVisible();
  expect(external).toBe(true);
  await expect(results.getByText("GOST v3", { exact: true })).toBeVisible();
  await expect(results.getByText("HAProxy", { exact: true })).toBeVisible();
  await expect(results.getByText("Engine unavailable on the listening server. Update that server from Updates.")).toBeVisible();
  await expect(results.getByRole("button")).toHaveCount(2);
  await results.getByRole("button", { name: /Use this: HAProxy/ }).click();
  await expect(wizard.getByRole("group", { name: "Transport" }).getByRole("button", { name: "HAProxy", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(wizard.getByRole("region", { name: "GRE link" })).toContainText("KCP");
});
