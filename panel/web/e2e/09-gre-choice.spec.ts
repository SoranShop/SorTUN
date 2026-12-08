import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

test("the wizard prefers the existing GRE link for the selected pair", async ({ page }) => {
  const primary = {
    id: "local", name: "Primary lab", hostname: "lab", local: true, online: true, version: "3.2.2",
    arch: "x86_64", addr: "192.0.2.10", seen_secs: null, health: null, tunnels: [],
  };
  await page.route("**/api/servers", (route) => route.fulfill({ json: {
    servers: [primary, { ...primary, id: "other", name: "Second lab", local: false, addr: "192.0.2.11" }], agents: true,
  } }));
  await page.route("**/api/networks", (route) => route.fulfill({ json: {
    networks: [
      { id: "unused", name: "First pool", cidr: "10.10.0.0/16", kind: "gre", port: 0, links: 0, capacity: 100 },
      { id: "reuse", name: "Shared route", cidr: "10.20.0.0/16", kind: "gre", port: 0, links: 1, capacity: 100 },
    ],
    links: [{
      id: "link", network: "reuse", a: "other", b: "local", subnet: "10.20.0.0/30",
      addr_a: "10.20.0.1", addr_b: "10.20.0.2", kind: "gre", ifname: "kz-lab", gre_key: 10, port: 0,
    }],
  } }));
  await page.route("**/api/bench/last?**", (route) => route.fulfill({ json: { bench: null } }));
  await signIn(page);
  await goTo(page, "tunnels");
  await page.locator(".page-band .btn-primary").click();
  const wizard = page.getByRole("dialog");
  await wizard.locator(".pick-list").nth(0).locator("button").nth(0).click();
  await wizard.locator(".pick-list").nth(1).locator("button").nth(1).click();
  const next = wizard.locator(".wz-foot .btn-primary");
  await next.click();
  await next.click();
  const gre = wizard.getByRole("checkbox", { name: /Use a private network/ });
  await gre.check();
  const network = wizard.getByRole("combobox", { name: "Network" });
  await expect(network).toHaveValue("reuse");
  await expect(wizard.getByText(/10\.20\.0\.2:\d+/)).toBeVisible();
  await network.selectOption("unused");
  await expect(wizard.getByText("A link between them will be made.")).toBeVisible();
});
