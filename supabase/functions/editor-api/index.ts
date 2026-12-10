// editor-api (v2, 2026-12-10) — login + access control for the Sykhai video editor (editor.touktashop.online).
// Staff log in with their Marketing Studio account (RPC ms_login -> session token, sent here as header x-ms-token or in the JSON body as "token").
// This function checks that session (ms_sessions + users.approved) and the editor allow-list (editor_access; owners always allowed),
// then hands the editor what it needs to work: shop-server address + password and the AI keys (editor_config, service role only).
//   action "me"               -> { ok, user:{id,name,display_name,role}, owner, allowed }
//   action "config"           -> allowed users: { server:{url,token}, keys:{claude,gemini} }
//   action "admin_get"        -> owner: { users:[{id,name,display_name,role,allowed}], config:{server_url,has_token,has_claude,has_gemini} }
//   action "admin_set_access" -> owner: { user_id, allowed }
//   action "admin_set_config" -> owner: any of { server_url, server_token, claude_key, gemini_key }  (""/null = clear, missing = keep)
// verify_jwt is OFF: the function does its own authentication (ms session token).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-ms-token", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

async function sha256hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type Who = { u: { id: string; name: string; display_name: string | null; role: string }; owner: boolean; allowed: boolean };
async function who(req: Request, body: any): Promise<Who | null> {
  // token: header x-ms-token, or body.token (the editor sends it in the body as text/plain so the browser makes no CORS preflight)
  const t = String(req.headers.get("x-ms-token") || (body && body.token) || "").trim();
  if (!t) return null;
  const { data: s } = await sb.from("ms_sessions").select("user_id,expires_at").eq("token_hash", await sha256hex(t)).maybeSingle();
  if (!s || new Date(s.expires_at) <= new Date()) return null;
  const { data: u } = await sb.from("users").select("id,name,display_name,role,approved").eq("id", s.user_id).maybeSingle();
  if (!u || !u.approved) return null;
  const owner = u.role === "owner";
  let allowed = owner;
  if (!owner) {
    const { data: a } = await sb.from("editor_access").select("allowed").eq("user_id", u.id).maybeSingle();
    allowed = !!(a && a.allowed);
  }
  return { u: { id: u.id, name: u.name, display_name: u.display_name, role: u.role }, owner, allowed };
}
async function cfg(): Promise<Record<string, string>> {
  const { data } = await sb.from("editor_config").select("k,v");
  const o: Record<string, string> = {};
  for (const r of data || []) if (r.v) o[r.k] = r.v;
  return o;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: any = {};
  try { body = await req.json(); } catch (_e) { /* empty body */ }
  const action = String(body.action || "");
  const w = await who(req, body);
  if (!w) return json({ ok: false, error: "NO_SESSION" }, 401);

  if (action === "me") return json({ ok: true, user: w.u, owner: w.owner, allowed: w.allowed });

  if (action === "config") {
    if (!w.allowed) return json({ ok: false, error: "NOT_ALLOWED" }, 403);
    const c = await cfg();
    return json({ ok: true, server: { url: c.server_url || "", token: c.server_token || "" }, keys: { claude: c.claude_key || "", gemini: c.gemini_key || "" } });
  }

  // ---- owner only ----
  if (!w.owner) return json({ ok: false, error: "OWNER_ONLY" }, 403);

  if (action === "admin_get") {
    const { data: us } = await sb.from("users").select("id,name,display_name,role,approved").eq("approved", true).order("role").order("name");
    const { data: ac } = await sb.from("editor_access").select("user_id,allowed");
    const am = new Map((ac || []).map((r: any) => [r.user_id, !!r.allowed]));
    const c = await cfg();
    return json({
      ok: true,
      users: (us || []).map((u: any) => ({ id: u.id, name: u.name, display_name: u.display_name, role: u.role, allowed: u.role === "owner" ? true : !!am.get(u.id) })),
      config: { server_url: c.server_url || "", has_token: !!c.server_token, has_claude: !!c.claude_key, has_gemini: !!c.gemini_key },
    });
  }

  if (action === "admin_set_access") {
    const uid = String(body.user_id || "");
    if (!uid) return json({ ok: false, error: "BAD_INPUT" }, 400);
    const { data: u } = await sb.from("users").select("id,role").eq("id", uid).maybeSingle();
    if (!u) return json({ ok: false, error: "NO_USER" }, 404);
    if (u.role === "owner") return json({ ok: true, note: "owners are always allowed" });
    const { error } = await sb.from("editor_access").upsert({ user_id: uid, allowed: !!body.allowed, updated_by: w.u.name, updated_at: new Date().toISOString() });
    if (error) return json({ ok: false, error: error.message }, 500);
    return json({ ok: true });
  }

  if (action === "admin_set_config") {
    const map: Record<string, string> = { server_url: "server_url", server_token: "server_token", claude_key: "claude_key", gemini_key: "gemini_key" };
    const rows: any[] = [];
    const dels: string[] = [];
    for (const f of Object.keys(map)) {
      if (!(f in body)) continue;
      let v = body[f] == null ? "" : String(body[f]).trim();
      if (f === "server_url") v = v.replace(/\/+$/, "");
      if (f === "server_url" && v && !/^https?:\/\/[^\s/]+/i.test(v)) return json({ ok: false, error: "BAD_URL" }, 400);
      if (v) rows.push({ k: map[f], v, updated_by: w.u.name, updated_at: new Date().toISOString() });
      else dels.push(map[f]);
    }
    if (rows.length) { const { error } = await sb.from("editor_config").upsert(rows); if (error) return json({ ok: false, error: error.message }, 500); }
    if (dels.length) { const { error } = await sb.from("editor_config").delete().in("k", dels); if (error) return json({ ok: false, error: error.message }, 500); }
    return json({ ok: true });
  }

  return json({ ok: false, error: "UNKNOWN_ACTION" }, 400);
});
