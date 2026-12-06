import { useApp } from "./store";
import { Icon } from "./ui";

const guideText = {
  map: {
    en: ["Map guide", "Servers are nodes. Lines link the servers that a tunnel joins.", "Open a server or tunnel to read its own status. Start with any warnings at the top."],
    fa: ["راهنمای نقشه", "هر گره یک سرور است و هر خط، تونل بین دو سرور را نشان می‌دهد.", "برای جزئیات روی سرور یا تونل بزنید. اگر بالای صفحه هشداری هست، بررسی را از همان‌جا شروع کنید."],
  },
  servers: {
    en: ["Servers guide", "Use Add server to connect a new agent. Wait for the new server to show as online before using it in a tunnel.", "For an existing offline server, check its last-seen time and connection error before using Reconnect."],
    fa: ["راهنمای سرورها", "از «افزودن سرور» برای اتصال دستگاه جدید استفاده کنید. پیش از ساخت تونل صبر کنید تا سرور آنلاین شود.", "اگر سروری آفلاین شد، قبل از «اتصال دوباره»، زمان آخرین ارتباط و پیام خطا را ببینید."],
  },
  tunnels: {
    en: ["Tunnels guide", "Choose New tunnel, pick the two servers and transport, then review the forwarding ports before creating it.", "Open a tunnel to see traffic, health, and any active fallback. A running service does not guarantee that the destination accepts new connections."],
    fa: ["راهنمای تونل‌ها", "در «تونل جدید» دو سرور و روش اتصال را انتخاب کنید. پیش از ساخت، پورت‌های ورودی و مقصد را مرور کنید.", "در جزئیات تونل، ترافیک، سلامت و مسیر فعال را ببینید. روشن‌بودن سرویس به‌تنهایی دسترسی به مقصد را تضمین نمی‌کند."],
  },
  networks: {
    en: ["Private networks guide", "Use Private networks to link your own servers over private addresses. Review the addresses on each side before saving.", "Use the link test to verify reachability before moving any live service to the link."],
    fa: ["راهنمای شبکه‌های خصوصی", "در «شبکه‌های خصوصی» می‌توانید سرورهای خودتان را با نشانی خصوصی به هم وصل کنید. پیش از ذخیره، آدرس هر سمت را بررسی کنید.", "قبل از انتقال سرویس فعال به این لینک، از آزمون اتصال برای بررسی دسترسی دو سمت استفاده کنید."],
  },
  logs: {
    en: ["Logs and events guide", "Pick a tunnel and filter by level or text. The Follow button pauses or resumes automatic refresh.", "If refresh fails, the last loaded lines may still be visible with a warning. Events is a separate timeline of changes."],
    fa: ["راهنمای لاگ‌ها و رویدادها", "تونل را انتخاب کنید و لاگ را با سطح یا متن فیلتر کنید. دکمهٔ «دنبال کردن» تازه‌سازی خودکار را متوقف یا دوباره فعال می‌کند.", "اگر تازه‌سازی خطا بدهد، ممکن است خطوط قدیمی با یک هشدار نمایش داده شوند. «رویدادها» تاریخچه‌ای جداگانه است."],
  },
  settings: {
    en: ["Settings guide", "Use Settings for your password and sessions, backups, panel preferences, and updates.", "Save a backup before changing a live setup. Review what the backup contains before sharing it."],
    fa: ["راهنمای تنظیمات", "رمز، نشست‌ها، پشتیبان‌گیری، ترجیحات پنل و به‌روزرسانی‌ها در تنظیمات هستند.", "قبل از تغییر پنل فعال، پشتیبان بگیرید. اگر می‌خواهید آن را بفرستید، اول بررسی کنید چه اطلاعاتی داخلش است."],
  },
  route: {
    en: ["Route recovery guide", "The primary address is your configuration. A highlighted path is the route the dialing server last reported as active.", "Not selected does not mean broken. If there is no confirmed active route, check Health and Logs before changing addresses."],
    fa: ["راهنمای بازیابی مسیر", "آدرس اصلی همان نشانیِ تنظیم‌شده است. مسیر برجسته، مسیری است که سرور آغازگر فعال گزارش کرده.", "«انتخاب نشده» به معنی خرابی نیست. اگر هیچ مسیری فعال گزارش نشده، قبل از تغییر آدرس‌ها «سلامت» و لاگ تونل را بررسی کنید."],
  },
  health: {
    en: ["Tunnel health guide", "A destination failure means that the exit responded but could not reach the application. Check the destination and its port first.", "If the tunnel probe itself cannot complete, check both tunnel sides and their logs. The reported state reflects a recent sample, not every request."],
    fa: ["راهنمای سلامت تونل", "اگر خطا مربوط به مقصد است، سمت خروجی جواب داده ولی به برنامهٔ مقصد نرسیده. اول سرویس مقصد و پورتش را بررسی کنید.", "اگر خود آزمون تونل کامل نمی‌شود، وضعیت دو سمت و لاگ‌هایشان را ببینید. این وضعیت نتیجهٔ یک آزمون اخیر است، نه همهٔ درخواست‌ها."],
  },
  updates: {
    en: ["Update guide", "In Settings → Updates, check for a release. When the update is available, choose Update panel to update the panel first.", "Update servers is a separate action. Back up before an update and choose a quiet time if services will restart. A draft pull request is not an installable release."],
    fa: ["راهنمای به‌روزرسانی", "در «تنظیمات ← به‌روزرسانی‌ها» نسخهٔ تازه را بررسی کنید. اگر منتشر شده، برای آپدیت فقط پنل، «به‌روزرسانی پنل» را بزنید.", "به‌روزرسانی سرورها جداست. قبل از آپدیت پشتیبان بگیرید و اگر سرویس‌ها ری‌استارت می‌شوند، زمان خلوت را انتخاب کنید. پیش‌نویس گیت‌هاب نسخهٔ قابل نصب نیست."],
  },
} as const;

export function SectionGuide({ section }: { section: keyof typeof guideText }) {
  const { lang } = useApp();
  const [title, ...steps] = guideText[section][lang];
  return (
    <details className="section-guide" data-guide={section}>
      <summary><Icon name="info" size={17} />{title}</summary>
      <ul className="section-guide-content">
        {steps.map((step) => <li key={step}>{step}</li>)}
      </ul>
    </details>
  );
}
