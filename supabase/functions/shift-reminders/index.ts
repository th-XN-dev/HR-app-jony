// JONY KIDS — "Ishga kech qolyapsiz" push eslatmalari (Web Push).
// Deploy: supabase functions deploy shift-reminders --no-verify-jwt
// Secretlar: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT (masalan mailto:admin@jonykids.uz)
//   Kalit juftligi: npx web-push generate-vapid-keys
//
// GET  → { publicKey }  (ilova push obunasi uchun ochiq VAPID kalitini oladi)
// POST → bazadagi send_shift_reminders() (pg_cron, har daqiqa) chaqiradi:
//        { reminders: [{ staff_id, staff_name, shift_start, minutes_left, penalty_enabled, endpoint, p256dh, auth }] }
//        "x-cron-secret" sarlavhasi app_config.cron_secret bilan tekshiriladi.
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2.117.2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@jonykids.uz";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

type Reminder = {
  staff_id: string; staff_name: string; shift_start: string; minutes_left: number;
  penalty_enabled: boolean; endpoint: string; p256dh: string; auth: string;
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method === "GET") {
    if (!VAPID_PUBLIC_KEY) return json({ error: "VAPID_PUBLIC_KEY sozlanmagan" }, 503);
    return json({ publicKey: VAPID_PUBLIC_KEY });
  }
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

  // Faqat bazadagi cron chaqira oladi
  const { data: cfg } = await admin.from("app_config").select("value").eq("key", "cron_secret").maybeSingle();
  const secret = req.headers.get("x-cron-secret") ?? "";
  if (!cfg?.value || secret !== cfg.value) return json({ error: "Forbidden" }, 403);
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return json({ error: "VAPID kalitlari sozlanmagan" }, 503);
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

  const body = await req.json().catch(() => ({}));
  const reminders: Reminder[] = Array.isArray(body.reminders) ? body.reminders : [];
  let sent = 0, failed = 0, removed = 0;

  await Promise.all(reminders.map(async (r) => {
    const left = Math.max(0, Number(r.minutes_left) || 0);
    const payload = JSON.stringify({
      title: "Ishga kech qolyapsiz!",
      body: `Ish ${r.shift_start} da boshlanadi${left ? ` (${left} daqiqa qoldi)` : ""}. Davomatdan o'ting, aks holda `
        + (r.penalty_enabled ? "jarima belgilanadi." : "intizomiy chora qo'llanadi."),
      tag: `shift-${r.shift_start}`,
      url: "./",
    });
    try {
      await webpush.sendNotification(
        { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } },
        payload,
        { TTL: 600, urgency: "high" },
      );
      sent++;
    } catch (e) {
      failed++;
      const code = (e as { statusCode?: number }).statusCode;
      // Obuna eskirgan (ilova o'chirilgan / ruxsat qaytarib olingan) — o'chirib tashlaymiz
      if (code === 404 || code === 410) {
        await admin.from("push_subscriptions").delete().eq("endpoint", r.endpoint);
        removed++;
      }
    }
  }));

  return json({ ok: true, sent, failed, removed });
});
