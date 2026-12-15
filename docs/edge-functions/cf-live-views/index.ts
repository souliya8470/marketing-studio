// cf-live-views (v1, 2026-12-15) — reads the number of people watching each Live that is on air (Facebook LiveVideo.live_views)
// and stores it in live_sessions.live_views / live_views_at, so the host comment screen (overlay/chat.html) can show it.
// Called by pg_cron (public.cf_poll_live_views(), every 5 s). POST {} -> { ok, results:[{session, views|error}] }
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const FB = "https://graph.facebook.com/v21.0";
const META = Deno.env.get("META_ACCESS_TOKEN") || "";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const reply = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const tokenCache: Record<string, { t: string; at: number }> = {};

async function gget(path: string, token: string) {
  const r = await fetch(`${FB}/${path}${path.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`);
  const j = await r.json().catch(() => ({}));
  if (j.error) throw new Error(`${j.error.message || "Graph error"}${j.error.code ? ` (#${j.error.code})` : ""}`);
  return j;
}
async function pageToken(pageId: string): Promise<string> {
  const c = tokenCache[pageId];
  if (c && Date.now() - c.at < 30 * 60 * 1000) return c.t;
  if (!META) throw new Error("META_ACCESS_TOKEN not set");
  const r = await gget(`${pageId}?fields=access_token`, META);
  if (!r.access_token) throw new Error("no page access token");
  tokenCache[pageId] = { t: r.access_token, at: Date.now() };
  return r.access_token;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { data: sess } = await sb.from("live_sessions").select("id, fb_page_id, fb_video_id").eq("status", "live").not("fb_video_id", "is", null).not("fb_page_id", "is", null).limit(5);
    const results: unknown[] = [];
    for (const s of sess || []) {
      try {
        const tok = await pageToken(String(s.fb_page_id));
        let views: number | null = null; let lvId = "";
        const list = await gget(`${s.fb_page_id}/live_videos?broadcast_status=${encodeURIComponent('["LIVE"]')}&fields=id,live_views,video{id}&limit=10`, tok);
        for (const v of list.data || []) {
          if (String(v.video && v.video.id) === String(s.fb_video_id) || String(v.id) === String(s.fb_video_id)) { views = Number(v.live_views) || 0; lvId = String(v.id); break; }
        }
        if (views === null && (list.data || []).length === 1) { views = Number(list.data[0].live_views) || 0; lvId = String(list.data[0].id); }
        if (views === null) throw new Error("live video not found among " + (list.data || []).length + " live videos");
        await sb.from("live_sessions").update({ live_views: views, live_views_at: new Date().toISOString() }).eq("id", s.id);
        results.push({ session: s.id, views, live_video: lvId });
      } catch (e) {
        results.push({ session: s.id, error: String((e as Error).message || e).slice(0, 300) });
      }
    }
    return reply({ ok: true, results });
  } catch (e) {
    return reply({ ok: false, error: String((e as Error).message || e) }, 400);
  }
});
