import { expect, test } from "@playwright/test";
import type { ServerInfo, TunnelInfo } from "../src/api";
import { goTo, signIn } from "./helpers";

const tunnels: TunnelInfo[] = ["alpha", "beta"].map((name) => ({
  name, role: "entry", mode: "reverse", transport: "tcpmux", profile: "balanced",
  listen: null, remote: null, forwards: [], active: false, status: null, error: null, rate_mbps: null,
}));
const server: ServerInfo = {
  id: "local", name: "Test server", local: true, online: true, version: "3.1.5",
  arch: "x86_64", hostname: "localhost", addr: null, seen_secs: null, health: null, tunnels,
};
const row = (message: string) => ({
  lines: [{ server: server.id, role: "entry", text: `2026-09-29T21:17:46+0000 host sortun[12]: INFO ${message}` }],
});

test("logs stay with their tunnel, and a slow or failed refresh is handled", async ({ page }) => {
  await page.route("**/api/servers", (route) => route.fulfill({ json: { servers: [server], agents: false } }));
  let betaReads = 0;
  let releaseBeta!: () => void;
  const betaReady = new Promise<void>((resolve) => { releaseBeta = resolve; });
  await page.route("**/api/logs?*", async (route) => {
    const name = new URL(route.request().url()).searchParams.get("name");
    if (name === "alpha") return route.fulfill({ json: row("alpha-only log") });
    const read = ++betaReads;
    if (read === 1) {
      await betaReady;
      return route.fulfill({ json: row("beta-only log") });
    }
    if (read === 2) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    return route.fulfill({ json: row("beta recovered") });
  });

  await signIn(page);
  await goTo(page, "logs");
  await expect(page.getByText("alpha-only log")).toBeVisible();
  await page.locator(".log-bar select").first().selectOption("beta");
  try {
    await expect(page.getByText("Loading logs…")).toBeVisible();
    await expect(page.getByText("alpha-only log")).toHaveCount(0);
    await expect.poll(() => betaReads).toBe(1);
    // Keep the first response pending through an entire live-refresh interval.
    await page.waitForTimeout(2800);
    expect(betaReads).toBe(1);
  } finally {
    releaseBeta();
  }

  await expect(page.getByText("beta-only log")).toBeVisible();
  await expect(page.getByText("Could not refresh the log. Showing the last loaded lines.")).toBeVisible();
  await expect(page.getByText("beta-only log")).toBeVisible();
  await expect(page.getByText("beta recovered")).toBeVisible();
  await expect(page.getByText("Could not refresh the log.", { exact: false })).toHaveCount(0);

  await page.getByRole("searchbox", { name: "Search" }).fill("no matching message");
  await expect(page.getByText("No log lines match the filters.")).toBeVisible();
});
