import { expect, test } from "@playwright/test";
import type { ServerInfo } from "../src/api";
import { goTo, signIn } from "./helpers";

const base: ServerInfo = {
  id: "local", name: "Panel", local: true, online: true, version: "3.3.7",
  arch: "x86_64", hostname: "lab", addr: null, seen_secs: null, health: null, tunnels: [],
};

test("one action checks name resolution from each available server; offline is not DNS failure", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const servers = [base,
    { ...base, id: "slow", name: "Slow", local: false },
    { ...base, id: "old", name: "Old", local: false, version: "3.3.6" },
    { ...base, id: "offline", name: "Offline", local: false, online: false },
  ];
  await page.route("**/api/servers", r => r.fulfill({ json: { agents: true, servers } }));
  const asked: string[] = [];
  const otherPosts: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/api\/(servers|tunnels)\//.test(req.url()) &&
        !req.url().endsWith("/resolver-check")) otherPosts.push(req.url());
  });
  await page.route("**/api/servers/resolver-check", r => {
    const { server } = r.request().postDataJSON();
    asked.push(server);
    if (server === "old") return r.fulfill({ status: 409, json: { error: "old_agent_resolver_check" } });
    return r.fulfill({ json: { name: "soranshop.github.io.", outcome: server === "slow" ? "timed_out" : "resolved", elapsed_ms: 10 } });
  });
  await signIn(page);
  await goTo(page, "servers");
  await page.getByRole("button", { name: "Check name resolution", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "Check name resolution" });
  expect(asked).toEqual([]);
  await modal.getByRole("button", { name: "Check all servers" }).click();
  await expect(modal).toContainText("Panel · Name resolved");
  await expect(modal).toContainText("Slow · Time limit exceeded");
  await expect(modal).toContainText("Old · Agent update needed");
  await expect(modal).toContainText("Offline · Offline; not checked");
  expect(asked.sort()).toEqual(["local", "old", "slow"]);
  expect(otherPosts).toEqual([]);
});

test("the actual signed-in panel reaches the local agent and returns a bounded lookup result", async ({ page }) => {
  await signIn(page);
  await goTo(page, "servers");
  await page.getByRole("button", { name: "Check name resolution", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "Check name resolution" });
  const [response] = await Promise.all([
    page.waitForResponse(r => r.url().endsWith("/api/servers/resolver-check") &&
      r.request().postDataJSON()?.server === "local"),
    modal.getByRole("button", { name: "Check all servers" }).click(),
  ]);
  expect(response.status()).toBe(200);
  const result = await response.json();
  expect(result.name).toBe("soranshop.github.io.");
  expect(["resolved", "failed", "timed_out"]).toContain(result.outcome);
});
