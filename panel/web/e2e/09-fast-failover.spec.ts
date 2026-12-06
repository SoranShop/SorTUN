import { expect, test } from "@playwright/test";
import type { PairRequest, ServerInfo } from "../src/api";
import { goTo, signIn } from "./helpers";

test("the web wizard sends fast failover only as an opt-in TCPMux option", async ({ page }) => {
  const local: ServerInfo = {
    id: "local", name: "Primary lab", hostname: "lab", local: true, online: true, version: "3.2.0-dev",
    arch: "x86_64", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [],
  };
  await page.route("**/api/servers", (route) => route.fulfill({ json: {
    servers: [local, { ...local, id: "other", name: "Second lab", local: false, addr: "192.0.2.11" }], agents: true,
  } }));
  let checked: PairRequest | undefined;
  const okay = { ok: true, warnings: [], conflicts: [] };
  await page.route("**/api/tunnels/check", async (route) => {
    checked = route.request().postDataJSON() as PairRequest;
    await route.fulfill({ json: { entry: okay, exit: okay } });
  });
  await signIn(page);
  await goTo(page, "tunnels");
  await page.locator(".page-band .btn-primary").click();
  await page.locator("#wz-name").fill("fast-lab");
  await page.locator(".pick-list").nth(0).locator("button").nth(0).click();
  await page.locator(".pick-list").nth(1).locator("button").nth(1).click();
  const next = () => page.locator(".wz-foot .btn-primary").click();
  await next();
  const wizard = page.getByRole("dialog");
  await wizard.getByRole("button", { name: "tcp", exact: true }).click();
  await wizard.locator(".more > summary").first().click();
  await wizard.getByText("Mux settings", { exact: true }).click();
  const fast = wizard.getByRole("checkbox", { name: "Fast failover" });
  await expect(fast).not.toBeChecked();
  await fast.check();
  await expect(wizard.locator("#mux-ping_interval_secs")).toHaveAttribute("placeholder", "5");

  await next();
  await page.locator("#wz-port").fill("30480");
  await page.locator("#wz-fallback").fill("192.0.2.20:30480");
  await next();
  await page.locator("#wz-ports").fill("8080");
  await next();
  await expect.poll(() => checked?.mux?.fast_failover).toBe(true);
  expect(checked?.transport).toBe("tcpmux");
  expect(checked?.fallback).toContain("192.0.2.20:30480");
});
