import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

test("Persian UI loads its bundled Vazirmatn without requiring a CDN", async ({ page }) => {
  await signIn(page, { lang: "fa" });
  const result = await page.evaluate(async () => {
    const faces = await document.fonts.load('400 16px "Vazirmatn"', "آزمایش شبکه");
    return { stack: getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim(), loaded: faces.some((face) => face.status === "loaded") };
  });
  expect(result.stack).toMatch(/^"Vazirmatn"/);
  expect(result.loaded).toBe(true);
});

test("one-way or latency-only bench results are not recommended even with an old score", async ({ page }) => {
  const local = { id: "local", name: "Entry lab", local: true, online: true, version: "3.3.3", arch: "x86_64", hostname: "lab", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [] };
  await page.route("**/api/servers", (r) => r.fulfill({ json: { agents: true, servers: [local, { ...local, id: "other", name: "Destination lab", local: false }] } }));
  const report = {
    id: "partial-lab", entry: "local", exit: "other", profile: "balanced", state: "done", error: null,
    started: Date.now()-1200, finished: Date.now(), best: "direct:public:tcpmux",
    candidates: [{
      key: "direct:public:tcpmux", mode: "direct", network: null, listener: "other",
      host: "192.0.2.11", transport: "tcpmux", path: "public", port: 4000, state: "ok", error: null,
      connect_ms: 10, latency: { p50_ms: 9, p99_ms: 12, jitter_ms: 1, sent: 5, received: 5 },
      download_mbps: 200, upload_mbps: null, loaded: null, score: 100, parts: null,
    }],
  };
  await page.route("**/api/bench/last?**", (r) => r.fulfill({ json: { bench: report } }));
  let request: Record<string, unknown> | undefined;
  await page.route("**/api/bench", (r) => {
    request = r.request().postDataJSON();
    return r.fulfill({ json: { id: report.id } });
  });
  await page.route("**/api/bench?id=partial-lab", (r) => r.fulfill({ json: { ...report, full_matrix: true } }));
  await signIn(page);
  await goTo(page, "tunnels");
  await page.locator(".page-band .btn-primary").click();
  await page.locator("#wz-name").fill("proof-lab");
  await page.locator(".pick-list").nth(0).locator("button").nth(0).click();
  await page.locator(".pick-list").nth(1).locator("button").nth(1).click();
  await page.locator(".wz-foot .btn-primary").click();
  const wizard = page.getByRole("dialog");
  await expect(wizard.getByText(/no usable route has verified upload and download/)).toBeVisible();
  await expect(wizard.locator(".bench-best")).toHaveCount(0);
  await expect(wizard.getByRole("button", { name: /Use this/ })).toHaveCount(0);
  await wizard.getByRole("checkbox", { name: "Test upload and download on every reachable candidate" }).check();
  await wizard.locator(".bench-foot .btn-ghost").filter({ hasText: /test again|run again/i }).click();
  await expect.poll(() => request?.full_matrix).toBe(true);
  expect(request).not.toHaveProperty("quick");
});
