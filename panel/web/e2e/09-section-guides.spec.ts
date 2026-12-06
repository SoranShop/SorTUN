import { expect, test } from "@playwright/test";
import { goTo, signIn } from "./helpers";

const guides = [
  ["map", "Map guide", "راهنمای نقشه"],
  ["servers", "Servers guide", "راهنمای سرورها"],
  ["tunnels", "Tunnels guide", "راهنمای تونل‌ها"],
  ["networks", "Private networks guide", "راهنمای شبکه‌های خصوصی"],
  ["logs", "Logs and events guide", "راهنمای لاگ‌ها و رویدادها"],
  ["settings", "Settings guide", "راهنمای تنظیمات"],
] as const;

for (const lang of ["en", "fa"] as const) {
  test(`all navigation guides open by keyboard and collapse again (${lang})`, async ({ page }) => {
    await signIn(page, { lang });
    for (const [section, en, fa] of guides) {
      await goTo(page, section);
      const guide = page.locator(`[data-guide="${section}"]`);
      const summary = guide.locator("summary");
      const content = guide.getByRole("list", { includeHidden: true });
      await expect(summary).toHaveText(lang === "en" ? en : fa);
      await expect(content).toBeHidden();
      await summary.press("Enter");
      await expect(content).toBeVisible();
      await expect(content.getByRole("listitem")).toHaveCount(2);
      await summary.press("Space");
      await expect(content).toBeHidden();
    }
    const updates = page.locator('[data-guide="updates"]');
    await updates.locator("summary").click();
    await expect(updates.getByText(lang === "en" ? "A draft pull request" : "پیش‌نویس گیت‌هاب", { exact: false })).toBeVisible();
  });
}
