import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

test("benchmark explicitly uses an existing WireGuard pair and fills its private destination", async ({ page }) => {
  const local = {
    id: "local", name: "Primary lab", hostname: "lab", local: true, online: true, version: "3.3.3",
    arch: "x86_64", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [],
  };
  await page.route("**/api/servers", (route) => route.fulfill({ json: {
    servers: [local, { ...local, id: "other", name: "Second lab", local: false, addr: "192.0.2.11" }], agents: true,
  } }));
  await page.route("**/api/bench/last?**", (route) => route.fulfill({ json: { bench: null } }));
  let args: unknown;
  await page.route("**/api/bench", (route) => {
    args = route.request().postDataJSON().wireguard;
    return route.fulfill({ json: { id: "wg-lab" } });
  });
  await page.route("**/api/bench?id=wg-lab", (route) => route.fulfill({ json: {
    id: "wg-lab", entry: "local", exit: "other", profile: "balanced",
    started: Date.now() - 3000, finished: Date.now(), state: "done", error: null, ipv6: null,
    candidates: [{
      key: "direct:wireguard:tcpmux", mode: "direct", network: null, listener: "other", host: "10.20.0.2",
      transport: "tcpmux", path: "wireguard", port: 3080, state: "ok", error: null, connect_ms: 10,
      latency: { p50_ms: 9, p99_ms: 12, jitter_ms: 1, sent: 5, received: 5 }, score: 92, parts: null,
      download_mbps: 150, upload_mbps: 120, loaded: null,
    }],
  } }));
  await signIn(page);
  await goTo(page, "tunnels");
  await page.locator(".page-band .btn-primary").click();
  await page.locator("#wz-name").fill("wg-lab");
  await page.locator(".pick-list").nth(0).locator("button").nth(0).click();
  await page.locator(".pick-list").nth(1).locator("button").nth(1).click();
  await page.locator(".wz-foot .btn-primary").click();
  const wizard = page.getByRole("dialog");
  const run = wizard.locator(".bench-intro .btn-primary");
  await wizard.getByRole("checkbox", { name: "Test an existing WireGuard link" }).check();
  await wizard.getByRole("textbox", { name: /Primary lab/ }).fill("203.0.113.5");
  await wizard.getByRole("textbox", { name: /Second lab/ }).fill("10.20.0.2");
  await expect(run).toBeDisabled();
  await wizard.getByRole("textbox", { name: /Primary lab/ }).fill("10.20.0.1");
  await run.click();
  expect(args).toEqual({ entry: "10.20.0.1", exit: "10.20.0.2" });
  const recommended = wizard.getByRole("region", { name: "Recommended" });
  await expect(recommended.getByText("WireGuard", { exact: true })).toBeVisible();
  await recommended.getByRole("button", { name: "Use this", exact: true }).click();
  await page.locator(".wz-foot .btn-primary").click();
  await expect(wizard.locator("#wz-dial")).toHaveValue("10.20.0.2");
});
