import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

test("the Persian operations overview fits on a phone and opens the right destinations", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, { lang: "fa", theme: "dawn" });
  await goTo(page, "map");
  const overview = page.getByRole("region", { name: "مسیرها در یک نگاه" });
  await expect(overview).toBeVisible();
  expect(await page.locator("html").getAttribute("dir")).toBe("rtl");
  const fits = await overview.evaluate((el) => {
    const { left, right } = el.getBoundingClientRect();
    return left >= -1 && right <= innerWidth + 1;
  });
  expect(fits).toBe(true);
  await overview.getByRole("button", { name: "مدیریت سرورها", exact: true }).click();
  await expect(page).toHaveURL(/#\/servers$/);
  await goTo(page, "map");
  await overview.getByRole("button", { name: "نصب آسان", exact: true }).click();
  await expect(page).toHaveURL(/#\/tunnels$/);
  await expect(page.getByRole("dialog")).toBeVisible();
});
