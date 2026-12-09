import { useEffect, useState } from "react";
import { api, ApiError } from "./api";
import { useApp } from "./store";

export function BackupDnsSettings({ disabled }: { disabled: boolean }) {
  const { lang } = useApp();
  const fa = lang === "fa";
  const [text, setText] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "saving" | "saved" | "error" | "invalid" | "readError">("loading");
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api.backupDns(controller.signal).then(r => {
      setText(r.servers.join(", "));
      setState("ready");
    }).catch(() => {
      if (!controller.signal.aborted) setState("readError");
    });
    return () => controller.abort();
  }, [retry]);

  const save = async () => {
    setState("saving");
    try {
      const servers = text.split(/[\s,،]+/).filter(Boolean);
      const r = await api.saveBackupDns(servers);
      setText(r.servers.join(", "));
      setState("saved");
    } catch (e) {
      setState(e instanceof ApiError && (e.code === "invalid_backup_dns" || e.status === 422) ? "invalid" : "error");
    }
  };

  return <details>
    <summary>{fa ? "DNS خصوصی تست پشتیبان" : "Private DNS for backup checks"}</summary>
    <p className="small muted">
      {fa ? "حداکثر سه IP خصوصی با فاصله یا ویرگول. فقط روی تست پشتیبان اثر دارد؛ خالی یعنی DNS معمول سیستم." : "Up to three private IPs, separated by commas or spaces. Only affects backup checks. Leave empty for system DNS."}
    </p>
    <label className="field">
      {fa ? "آدرس DNSهای مجاز" : "Approved DNS addresses"}
      <input className="text mono" dir="ltr" value={text} maxLength={143} disabled={disabled || state === "loading" || state === "readError" || state === "saving"}
        onChange={e => { setText(e.target.value); setState("ready"); }} />
    </label>
    {state === "readError"
      ? <button type="button" className="btn btn-quiet btn-sm" onClick={() => { setState("loading"); setRetry(n => n + 1); }}>{fa ? "خواندن دوباره" : "Retry reading"}</button>
      : <button type="button" className="btn btn-quiet btn-sm" disabled={disabled || state === "loading" || state === "saving"} onClick={() => void save()}>{fa ? "ذخیرهٔ DNS خصوصی" : "Save private DNS"}</button>}
    <p className="small" role="status">
      {state === "saved" ? (fa ? "ذخیره شد." : "Saved.")
        : state === "invalid" ? (fa ? "یک فهرست بدون تکرار از حداکثر سه IP خصوصی وارد کنید." : "Enter up to three unique private IP addresses.")
        : state === "error" || state === "readError" ? (fa ? "تنظیم DNS تأیید نشد." : "The DNS setting could not be confirmed.") : ""}
    </p>
  </details>;
}
