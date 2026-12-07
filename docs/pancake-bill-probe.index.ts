// pancake-bill-probe: READ-ONLY. Finds the Messenger conversation of a Pancake customer_id on a page. Sends nothing.
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: H });
const PK = "https://pages.fm/api/public_api/v1";
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  try {
    const b = await req.json().catch(() => ({}));
    const pageId = String(b.page_id || ""), cid = String(b.customer_id || "");
    const pt = Deno.env.get("PANCAKE_PAGE_TOKEN_" + pageId) || "";
    if (!pageId || !cid) return out({ ok: false, error: "page_id and customer_id required" }, 400);
    if (!pt) return out({ ok: false, error: "no env token PANCAKE_PAGE_TOKEN_" + pageId });
    const now = Math.floor(Date.now() / 1000), since = now - 29 * 86400;
    const log: unknown[] = [];
    for (let p = 1; p <= Number(b.max_pages || 8); p++) {
      const u = `${PK}/pages/${pageId}/conversations?page_access_token=${encodeURIComponent(pt)}&since=${since}&until=${now}&page_number=${p}&order_by=updated_at`;
      const r = await fetch(u); const j: any = await r.json().catch(() => ({}));
      const list: any[] = j.conversations || [];
      log.push({ page: p, http: r.status, success: j.success, n: list.length, total: j.total, err: list.length ? undefined : JSON.stringify(j).slice(0, 160) });
      const hit = list.find((c) => c.customer_id === cid || (c.customers || []).some((x: any) => x.id === cid));
      if (hit) return out({ ok: true, found: true, conversation_id: hit.id, type: hit.type, fb_id: (hit.customers || [])[0]?.fb_id, keys: Object.keys(hit), updated_at: hit.updated_at, inserted_at: hit.inserted_at, log });
      if (!list.length) break;
    }
    return out({ ok: true, found: false, log });
  } catch (e) { return out({ ok: false, error: String((e as Error).message || e) }, 500); }
});
