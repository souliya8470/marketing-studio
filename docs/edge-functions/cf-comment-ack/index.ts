// cf-comment-ack (v1, 2026-12-15) — answers a Live CF comment right under it, through Pancake (reply_comment),
// so the customer sees at once that the CF was booked (or that the code is sold out) and stops re-typing.
// Called by public.cf_auto_ack_comments() (pg_cron, every 5 s) with { ids: [live_comments.id] } of rows it already set to ack_status='sending',
// or by hand with { ids:[...], force:true } for a test. Result per row: ack_status 'ok' | 'failed' (+ ack_error).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const PK = "https://pages.fm/api/public_api/v1";
const PANCAKE_USER_TOKEN = Deno.env.get("PANCAKE_PAGES_ACCESS_TOKEN") || "";
const envPageToken = (pageId: string) => Deno.env.get("PANCAKE_PAGE_TOKEN_" + pageId) || "";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const reply = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// a few wordings so many replies in a row do not look identical (Facebook spam filter)
const OK_TEXTS = [
  (c: string, q: number) => `✅ ຈອງ ${c}${q > 1 ? " × " + q : ""} ໃຫ້ແລ້ວ 💖 ຮ້ານທັກແຊັດໄປແລ້ວ ກະລຸນາເປີດອ່ານ ແລະ ຕອບກັບເດີ້`,
  (c: string, q: number) => `✅ CF ${c}${q > 1 ? " × " + q : ""} ຕິດແລ້ວ 💕 ກວດແຊັດຈາກເພຈ ແລ້ວຕອບກັບໄດ້ເລີຍເດີ້`,
  (c: string, q: number) => `✅ ໄດ້ ${c}${q > 1 ? " × " + q : ""} ແລ້ວເດີ້ 🥰 ຮ້ານສົ່ງຍອດໄປທາງແຊັດແລ້ວ ເປີດອ່ານແດ່ເດີ້`,
];
const OOS_TEXTS = [
  (c: string) => `😢 ${c} ໝົດແລ້ວ ຂໍອະໄພເດີ້ ລອງເບິ່ງລະຫັດອື່ນໄດ້ເດີ້`,
  (c: string) => `🙏 ຂໍອະໄພ ${c} ໝົດແລ້ວເດີ້`,
];

async function pkReplyComment(pageId: string, convId: string, commentId: string, message: string): Promise<{ ok: boolean; err: string }> {
  const fields = { action: "reply_comment", message_id: commentId, message };
  const errs: string[] = [];
  const pt = envPageToken(pageId);
  if (pt) {
    try {
      const r = await fetch(`${PK}/pages/${pageId}/conversations/${encodeURIComponent(convId)}/messages?page_access_token=${encodeURIComponent(pt)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fields) });
      const t = await r.text(); let d: any = null; try { d = JSON.parse(t); } catch (_) { /* raw */ }
      if (d && d.success === true) return { ok: true, err: "" };
      errs.push("page-token: " + String(t).slice(0, 200));
    } catch (e) { errs.push("page-token: " + String((e as Error).message)); }
  }
  if (PANCAKE_USER_TOKEN) {
    try {
      const r = await fetch(`https://pages.fm/api/v1/pages/${pageId}/conversations/${encodeURIComponent(convId)}/messages?access_token=${encodeURIComponent(PANCAKE_USER_TOKEN)}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() });
      const t = await r.text(); let d: any = null; try { d = JSON.parse(t); } catch (_) { /* raw */ }
      if (d && d.success === true) return { ok: true, err: "" };
      errs.push("user-token: " + String(t).slice(0, 200));
    } catch (e) { errs.push("user-token: " + String((e as Error).message)); }
  }
  return { ok: false, err: errs.join(" | ") || "no Pancake token" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    const ids: string[] = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 50) : [];
    if (!ids.length) return reply({ ok: false, error: "missing ids" }, 400);
    const { data: rows, error } = await sb.from("live_comments").select("id, parse_status, product_code, qty, raw, ack_status").in("id", ids);
    if (error) return reply({ ok: false, error: error.message }, 500);
    const out: unknown[] = [];
    let n = 0;
    for (const c of rows || []) {
      if (!body.force && c.ack_status !== "sending") { out.push({ id: c.id, skipped: c.ack_status }); continue; }
      const raw: any = c.raw || {};
      const pageId = String(raw.page_id || ""), conv = String(raw.conversation_id || ""), cid = String(raw.comment_id || "");
      const code = String(c.product_code || "").toUpperCase();
      let res = { ok: false, err: "" };
      if (!pageId || !conv || !cid || !code) res = { ok: false, err: "missing page/conversation/comment/code" };
      else {
        const msg = c.parse_status === "cf_ok" ? OK_TEXTS[n % OK_TEXTS.length](code, Number(c.qty) || 1) : OOS_TEXTS[n % OOS_TEXTS.length](code);
        if (n > 0) await sleep(400);
        res = await pkReplyComment(pageId, conv, cid, msg);
        n++;
      }
      await sb.from("live_comments").update({ ack_status: res.ok ? "ok" : "failed", ack_at: new Date().toISOString(), ack_error: res.ok ? null : res.err.slice(0, 400) }).eq("id", c.id);
      out.push({ id: c.id, ok: res.ok, err: res.err || undefined });
    }
    return reply({ ok: true, results: out });
  } catch (e) {
    return reply({ ok: false, error: String((e as Error).message || e) }, 400);
  }
});
