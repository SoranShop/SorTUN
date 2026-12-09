import { expect, test } from "@playwright/test";
import type { ServerInfo, Spec, TunnelInfo } from "../src/api";
import { goTo, signIn } from "./helpers";

const backup = "standby.test:3080";
const tunnel: TunnelInfo = {
  name: "dns-lab", role: "entry", mode: "direct", transport: "tcpmux", profile: "balanced",
  listen: null, remote: "primary.test:3080", forwards: [], active: true, status: null, error: null, rate_mbps: null,
};
const entry: ServerInfo = {
  id: "local", name: "Entry", local: true, online: true, version: "3.3.7", arch: "x86_64",
  hostname: "lab", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [tunnel],
};
const spec: Spec = {
  name: tunnel.name, role: "entry", mode: "direct", transport: "tcpmux",
  remote: tunnel.remote, fallback: [backup],
  forwards: [{ listen: "127.0.0.1:8081", target: "127.0.0.1:443", protocol: "tcp" }],
};

test("save private backup DNS centrally, reject public IPs, and keep it after reopen", async ({ page }) => {
  await page.route("**/api/servers", (r) => r.fulfill({ json: { agents: false, servers: [entry] } }));
  await page.route("**/api/tunnel?**", (r) => r.fulfill({ json: spec }));
  await signIn(page);
  const open = async () => {
    await goTo(page, "tunnels");
    await page.getByRole("button", { name: tunnel.name, exact: true }).click();
    await page.locator("#td-tab-tools").click();
    await page.getByText("Private DNS for backup checks", { exact: true }).click();
  };
  await open();
  const input = page.getByLabel("Approved DNS addresses");
  const save = page.getByRole("button", { name: "Save private DNS" });
  await input.fill("8.8.8.8");
  await save.click();
  await expect(page.getByText("Enter up to three unique private IP addresses.")).toBeVisible();
  await input.fill("10.0.0.2, fd00::2");
  await save.click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
  await page.reload();
  await open();
  await expect(input).toHaveValue("10.0.0.2, fd00::2");
  await input.fill("");
  await save.click();
  await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
});
