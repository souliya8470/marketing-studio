// Supabase Edge Function: send-push-notification  (v5)
//
// v5 (Tar 2027-01-02, "phone notification when a new online order waits for slip review"): new category
// "online_orders" -> only subscriptions with notify_online_orders = true. Nothing else changed
// (gate_alert and callers without a category behave exactly as in v4). Rollback = index.v22-rollback.ts.
//
// Generic push-sender used by BOTH attendance reminders and ad-campaign-control alerts (and any
// future notification need) — takes a list of user_names + a title/body, looks up each user's
// saved push_subscriptions row(s), and sends a Web Push message to each one.
//
// v4 (Tar 2026-08-15, real feature request: "ປຸ່ມເປີດການຍອມຮັບການແຈ້ງເຕືອນ...ສ່ວນປຸ່ມຍອມຮັບການ
// ແຈ້ງເຕືອນໂທງເຂ້າວັກຍັງເອາໄວບ່ອນກັນ ແຍກປຸ່ມແຍກໜ້າທີ່ກັນ"): push_subscriptions now carries two
// independent flags — notify_attendance / notify_campaign_control — instead of "subscribed to
// push at all" being a single yes/no. This function now takes an optional `category` in the
// request body ("attendance" | "campaign_control") and, when present, only sends to
// subscriptions with that specific flag true — so enabling one kind of notification on a device
// never silently opts it into the other. Omitting `category` falls back to the old behavior
// (every subscription row for that user_name, regardless of flags) for any caller that hasn't
// been updated to specify one.
//
// v3 (Tar 2026-08-15): every send attempt (success or failure, per-subscription) now gets
// written to notification_send_log — push subscriptions existed and looked fine, cron was firing
// on schedule, but neither caller ever checked this function's response, and Supabase's own log
// viewer kept failing to query all session, so there was no way to see whether pushes were
// actually succeeding or silently failing. `select * from notification_send_log order by
// created_at desc` now shows exactly what happened, including the specific per-subscription
// error if a push genuinely failed to deliver.
//
// v2 FIX (Tar 2026-08-04): pushTextMessage now explicitly requests urgency "high" — without it,
// Android's battery-optimization/Doze mode was free to hold a notification until the next
// periodic maintenance window instead of showing it right away (every notification this function
// sends is time-sensitive by nature, so there's no case where delayed delivery is preferable).
//
// SETUP: Edge Function name "send-push-notification", secrets:
//   VAPID_PUBLIC_KEY_JWK, VAPID_PRIVATE_KEY_JWK (JSON strings), VAPID_CONTACT_EMAIL.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import * as webpush from "jsr:@negrel/webpush";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

let appServerPromise = null;
function getAppServer() {
  if (!appServerPromise) {
    const publicKeyJwk = JSON.parse(Deno.env.get("VAPID_PUBLIC_KEY_JWK")!);
    const privateKeyJwk = JSON.parse(Deno.env.get("VAPID_PRIVATE_KEY_JWK")!);
    const contactEmail = Deno.env.get("VAPID_CONTACT_EMAIL") || "admin@example.com";
    appServerPromise = (async () => {
      const vapidKeys = await webpush.importVapidKeys({ publicKey: publicKeyJwk, privateKey: privateKeyJwk });
      return webpush.ApplicationServer.new({ contactInformation: "mailto:" + contactEmail, vapidKeys });
    })();
  }
  return appServerPromise;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }
  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  let body: any = {};
  try {
    body = await req.json().catch(() => ({}));
    const userNames: string[] = Array.isArray(body.user_names) ? body.user_names : [];
    const title = body.title || "Marketing Studio";
    const msgBody = body.body || "";
    const url = body.url || "https://souliya8470.github.io/marketing-studio/";
    const tag = body.tag || undefined;
    const source = body.source || body.tag || "unknown";
    // v4: "attendance" | "campaign_control" | undefined (undefined = send to every subscription
    // for this user regardless of category, for any caller not yet updated to specify one).
    const category: string | undefined = body.category;

    if (userNames.length === 0) {
      await logSend(supabase, { source, userNames, title, body: msgBody, sent: 0, total: 0, removedStale: 0, error: "no user_names given" });
      return json({ ok: true, message: "ບໍ່ມີ user_names — ບໍ່ມີໃຜໃຫ້ສໍ່", sent: 0 });
    }

    let query = supabase.from("push_subscriptions").select("*").in("user_name", userNames);
    if (category === "attendance") query = query.eq("notify_attendance", true);
    else if (category === "campaign_control") query = query.eq("notify_campaign_control", true);
    else if (category === "online_orders") query = query.eq("notify_online_orders", true); // v5 (2027-01-02)
    const { data: subs, error: subsErr } = await query;
    if (subsErr) {
      await logSend(supabase, { source, userNames, title, body: msgBody, sent: 0, total: 0, removedStale: 0, error: "DB query failed: " + subsErr.message });
      return json({ error: "DB query failed: " + subsErr.message }, 500);
    }
    if (!subs || subs.length === 0) {
      await logSend(supabase, { source, userNames, title, body: msgBody, sent: 0, total: 0, removedStale: 0, error: `no push_subscriptions rows found for these user_names${category ? ` with category "${category}"` : ""}` });
      return json({ ok: true, message: "ບໍ່ພໍບ subscription ທີ່ຕັ້ງຄ່ານີ້ໄວ້ຂອງຄຸນເຫລັ່ານີ້", sent: 0 });
    }

    const appServer = await getAppServer();
    const payload = JSON.stringify({ title, body: msgBody, url, tag });

    let sent = 0;
    const staleIds: string[] = [];
    const perUserErrors: Record<string, string> = {};
    for (const sub of subs) {
      try {
        const subscriber = appServer.subscribe({
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth }
        });
        await subscriber.pushTextMessage(payload, { urgency: "high" });
        sent++;
      } catch (e) {
        const msg = String((e as any)?.message || e);
        perUserErrors[sub.user_name + " (" + sub.id + ")"] = msg;
        if (msg.includes("404") || msg.includes("410") || msg.includes("gone") || msg.includes("not found")) {
          staleIds.push(sub.id);
        } else {
          console.error(`push failed for ${sub.user_name} (${sub.id}):`, msg);
        }
      }
    }

    if (staleIds.length > 0) {
      await supabase.from("push_subscriptions").delete().in("id", staleIds);
    }

    await logSend(supabase, {
      source, userNames, title, body: msgBody, sent, total: subs.length, removedStale: staleIds.length,
      error: Object.keys(perUserErrors).length > 0 ? "ບາງ subscription ສົ່ງບໍ່ສຳເລັດ (ເບິ່ງ per_user_errors)" : null,
      perUserErrors: Object.keys(perUserErrors).length > 0 ? perUserErrors : null,
    });

    return json({ ok: true, sent, total_subscriptions: subs.length, removed_stale: staleIds.length });
  } catch (err) {
    const errMsg = String(err && (err as any).message ? (err as any).message : err);
    try {
      await logSend(supabase, {
        source: body.source || body.tag || "unknown",
        userNames: Array.isArray(body.user_names) ? body.user_names : [],
        title: body.title || "", body: body.body || "", sent: 0, total: 0, removedStale: 0, error: errMsg,
      });
    } catch (_logErr) { /* don't let logging itself hide the real error */ }
    return json({ error: errMsg }, 500);
  }
});

async function logSend(supabase: any, entry: {
  source: string; userNames: string[]; title: string; body: string;
  sent: number; total: number; removedStale: number; error?: string | null; perUserErrors?: Record<string, string> | null;
}) {
  try {
    await supabase.from("notification_send_log").insert({
      id: "nsl" + Date.now() + Math.random().toString(36).slice(2, 7),
      source: entry.source, user_names: entry.userNames, title: entry.title, body: entry.body,
      sent_count: entry.sent, total_subscriptions: entry.total, removed_stale: entry.removedStale,
      error: entry.error || null, per_user_errors: entry.perUserErrors || null,
    });
  } catch (e) {
    console.error("notification_send_log insert failed:", e);
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS }
  });
}
