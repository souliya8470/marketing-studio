// pancake-send-arrival (v15, 2026-12-24) - tells the customer of a PANCAKE order that the parcel has arrived at the destination branch (Messenger, Pancake API).
// v2: the message lists the products + quantity of the order (crm_order_items; fallback crm_purchases.items_text). Quantity shown only when > 1.
// v4 (Tar 2026-12-08): COD bills get a line with the COD amount the customer pays at the branch.
// v5 (Tar 2026-12-09): the amount = the order's own COD (shipping_labels.cod_amount of the matched label, fallback crm_purchases.amount when the courier bill is COD), NOT COD + destination fee.
// v8/v9 (Tar 2026-12-10): after the arrival message the chat tag is swapped: remove "ສົ່ງບິນແລ້ວ" and "ສັ່ງຊື້ແລ້ວ" (if present), add "ຍັງບໍ່ໄປເອົາ". Cron job 43 (every 5 min, 08-20 Laos, limit 3).
// v10 (Tar 2026-12-11, T108909 got a 2nd message after pickup): right before EVERY send the bill is re-checked with SQL arrival_still_waiting (still in the courier's latest arrived scan, scan recent, order not finished); otherwise skipped.
// v11 (Tar 2026-12-12): day 1 = "arrived" text; from day 2 the first line says the parcel has been at the branch N days and asks the customer to pick it up (N = Laos calendar days since the first arrival scan + 1).
// v12 (Tar 2026-12-15, Facebook/Pancake/WhatsApp outage made sends fail and the bill waited until the next day): the claim of the day's row is now SQL arrival_claim(): a FAILED row with a temporary error ("no page session", "Server internal error", timeout) is taken over and retried the same day (max 3 tries, 25 min apart); other rows of the day stay blocked.
// v13 (Tar 2026-12-16, courier app says "arrived 1 day" while we said "2 days"): N now follows the courier = Laos calendar days since the REAL first arrival scan (arrival day = 0, next day = 1 ...). The FIRST message of a bill (no earlier 'sent' row) always uses the "arrived" wording, also when a night arrival is sent the next morning. RPC pancake_arrivals_to_send returns real_first_seen_at for this.
// v14 (Tar 2026-12-16 14:00, "do it exactly like Anousith: arrival day says arrived TODAY, next day 1 day, then 2 days"): pure courier rule, no special case for the first message. day = Laos calendar days since the real first scan; day 0 = "arrived today" wording (ຮອດສາຂາປາຍທາງມື້ນີ້ແລ້ວ), day >= 1 = "N days" wording. A night arrival that is sent next morning therefore says "1 day" (same as the courier app).
// v15 (Tar 2026-12-24, same problem as the bill sender, order 76507): the target chat is now the chat the ORDER was created in, not the customer-level crm_purchases.conversation_link (ONE page per customer; a customer with chats on 2 pages got the message + tag on the "main" page).
//   Pancake POS order (GET pos.pages.fm/api/v1/shops/<shop>/orders/<no>) -> conversation_id '<page>_<psid>' = the order's own chat.
//     - own chat found in that page's last-8-days list -> send there (not an INBOX chat -> the same customer's INBOX chat on the SAME page).
//     - own chat not in the list -> only the customer's chat on the SAME page (link logic); never another page; else skipped.
//     - order has no conversation_id -> old link logic (v14 behaviour).  - POS lookup failed -> skipped this run, retried next run (no fallback to another page).
//   page + chat id stored by arrival_claim() are the ones really used, so arrival-pickup-tagger follows. OWN_CHAT=false = v14 behaviour. Same logic as pancake-bill-sender v10.
// Rule (Tar 2026-09-30): COD bill -> one message per day from the arrival day up to day 7; non-COD bill -> ONE message only.
// Selection: SQL function pancake_arrivals_to_send(). Chat: Pancake order's own chat (v15), fallback crm_purchases.conversation_link (page + customer_id) -> Pancake conversation list (8 days).
// DRY RUN is the default. { live: true } sends and logs to pancake_arrival_msgs (unique per bill + day).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: H });
const PK = "https://pages.fm/api/public_api/v1";
const POS = "https://pos.pages.fm/api/v1";
const OWN_CHAT = true; // v15 switch: false = v14 behaviour (customer-level link only)
const OLD_TAGS = ["ສົ່ງບິນແລ້ວ", "ສັ່ງຊື້ແລ້ວ"], WAIT_TAG = "ຍັງບໍ່ໄປເອົາ";
const tok = (p: string) => Deno.env.get("PANCAKE_PAGE_TOKEN_" + p) || "";
const parseLink = (u: string) => { const m = /pancake\.vn\/(\d+)\?.*customer_id=([0-9a-f-]+)/i.exec(u || ""); return m ? { page: m[1], cid: m[2] } : null; };
const linkMatch = (c: any, lk: { page: string; cid: string }) => c.customer_id === lk.cid || (c.customers || []).some((x: any) => x.id === lk.cid);
async function listConvs(pageId: string, sinceSec: number, maxPages = 12): Promise<any[]> {
  const pt = tok(pageId); if (!pt) throw new Error("no token for page " + pageId);
  const now = Math.floor(Date.now() / 1000), all: any[] = [];
  for (let p = 1; p <= maxPages; p++) {
    const r = await fetch(`${PK}/pages/${pageId}/conversations?page_access_token=${encodeURIComponent(pt)}&since=${sinceSec}&until=${now}&page_number=${p}&order_by=updated_at`);
    const j: any = await r.json().catch(() => ({}));
    if (j.success === false) throw new Error("list: " + JSON.stringify(j).slice(0, 120));
    const l: any[] = j.conversations || []; all.push(...l);
    if (l.length < 200) break;
  }
  return all;
}
// v15: the chat the ORDER was created in, from the Pancake POS order (conversation_id = '<page>_<psid>').
//   returns { page, conv } | null (order has no chat id) | "error" (lookup failed - caller skips this round)
type OwnChat = { page: string; conv: string } | null;
const ownCache = new Map<string, { at: number; v: OwnChat }>(); // lives only as long as this function instance (a few minutes)
async function orderChat(orderNo: string): Promise<OwnChat | "error"> {
  const hit = ownCache.get(orderNo);
  if (hit && Date.now() - hit.at < 30 * 60000) return hit.v;
  try {
    const r = await fetch(`${POS}/shops/${Deno.env.get("PANCAKE_SHOP_ID")}/orders/${encodeURIComponent(orderNo)}?api_key=${Deno.env.get("PANCAKE_API_KEY")}`);
    const j: any = await r.json().catch(() => ({}));
    const o: any = j && (j.data || j);
    if (!o || String(o.id) !== orderNo) return "error";
    const m = /^(\d+)_(\d+)$/.exec(String(o.conversation_id || ""));
    const v: OwnChat = m ? { page: m[1], conv: String(o.conversation_id) } : null;
    ownCache.set(orderNo, { at: Date.now(), v });
    return v;
  } catch (_e) { return "error"; }
}
// v15: the inbox chat to use on `page` for this order: its own chat; if that is not an INBOX chat, the same customer's INBOX chat on the SAME page.
function pickOwn(list: any[], own: { page: string; conv: string }, lk: { page: string; cid: string } | null): any | null {
  let c = list.find((x) => x.id === own.conv) || null;
  if (c && c.type && String(c.type).toUpperCase() !== "INBOX") {
    const alt = list.find((x) => String(x.type || "").toUpperCase() === "INBOX" && x.customer_id === c.customer_id);
    if (alt) c = alt;
  }
  if (!c && lk && lk.page === own.page) c = list.find((x) => linkMatch(x, lk)) || null; // same page only, never another page
  return c;
}
async function sendText(pageId: string, conv: string, text: string): Promise<string | null> {
  try {
    const r = await fetch(`${PK}/pages/${pageId}/conversations/${conv}/messages?page_access_token=${encodeURIComponent(tok(pageId))}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reply_inbox", message: text }) });
    const d: any = await r.json().catch(() => ({}));
    return d && d.success === true ? null : "send text: " + JSON.stringify(d).slice(0, 160);
  } catch (e) { return String((e as Error).message || e); }
}
// swap conversation tag: add WAIT_TAG, remove the old bill/order tags only. Never throws.
async function swapTags(pageId: string, conv: string, cache: Record<string, any[]>): Promise<{ added: boolean; removed: boolean | null; error?: string }> {
  const res: { added: boolean; removed: boolean | null; error?: string } = { added: false, removed: null };
  try {
    const pt = encodeURIComponent(tok(pageId));
    if (!cache[pageId]) { const tj: any = await (await fetch(`${PK}/pages/${pageId}/tags?page_access_token=${pt}`)).json().catch(() => ({})); cache[pageId] = tj.tags || []; }
    const tags = cache[pageId];
    const wait = tags.find((t) => t.text === WAIT_TAG), olds = tags.filter((t) => OLD_TAGS.includes(t.text));
    const url = `${PK}/pages/${pageId}/conversations/${encodeURIComponent(conv)}/tags?page_access_token=${pt}`;
    const call = async (action: string, id: string) => { const r: any = await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, tag_id: id }) })).json().catch(() => ({})); return r && r.success === true; };
    if (!wait) res.error = `tag "${WAIT_TAG}" not found on page`;
    else res.added = await call("add", String(wait.id));
    if (wait && res.added) { let ok = true; for (const o of olds) { if (!(await call("remove", String(o.id)))) ok = false; } res.removed = olds.length ? ok : null; }
    if (wait && !res.added) res.error = "add tag failed";
  } catch (e) { res.error = String((e as Error).message || e); }
  return res;
}
async function itemsLine(orderNo: string): Promise<string> {
  const { data: it } = await sb.from("crm_order_items").select("product_name,quantity").eq("order_id", orderNo);
  const parts = (it || []).filter((x: any) => x.product_name).map((x: any) => { const q = Number(x.quantity) || 1; return q > 1 ? `${String(x.product_name).trim()} ×${q}` : String(x.product_name).trim(); });
  if (parts.length) return parts.join(", ");
  const { data: cp } = await sb.from("crm_purchases").select("items_text").eq("id", orderNo).maybeSingle();
  return String((cp && cp.items_text) || "").replace(/\s*x1\b/gi, "").trim();
}
async function codAmount(billId: string): Promise<number> {
  const { data: bl } = await sb.from("courier_bill_import_pages").select("cod_amount,matched_shipping_label_id").eq("id", billId).maybeSingle();
  if (!bl || !(Number(bl.cod_amount) > 0)) return 0;
  const lid = String(bl.matched_shipping_label_id || "");
  const { data: sl } = await sb.from("shipping_labels").select("cod_amount").eq("id", lid).maybeSingle();
  const c = Number(sl && sl.cod_amount) || 0;
  if (c > 0) return c;
  const { data: cp } = await sb.from("crm_purchases").select("amount").eq("id", lid.replace(/^pk/, "")).maybeSingle();
  return Math.max(Number(cp && cp.amount) || 0, 0);
}
// v14: days at the branch = Laos calendar days since the REAL first arrival scan (0 = arrival day), exactly like the courier app
const laoDay = (ms: number) => new Date(ms + 7 * 3600 * 1000).toISOString().slice(0, 10);
function daysAtBranch(firstSeen: string | null | undefined): number {
  const t = firstSeen ? new Date(firstSeen).getTime() : NaN;
  if (!isFinite(t)) return 0;
  const d = Math.round((Date.parse(laoDay(Date.now())) - Date.parse(laoDay(t))) / 86400000);
  return Math.max(0, d);
}
// day = 0: "arrived today" wording; day >= 1: "N days at the branch, please pick it up"
function arrivalText(orderNo: string, items: string, courier: string, billNo: string, cod: number, day = 0): string {
  const l = [day >= 1
    ? `📦 ເຄື່ອງອໍເດີເລກ ${orderNo} ຮອດສາຂາປາຍທາງໄດ້ ${day} ມື້ແລ້ວເດີ້ ກະລຸນາໄປຮັບເຄື່ອງດ້ວຍເດີ້`
    : `📦 ເຄື່ອງອໍເດີເລກ ${orderNo} ຮອດສາຂາປາຍທາງມື້ນີ້ແລ້ວເດີ້ ສາມາດໄປຮັບເຄື່ອງໄດ້ເລີຍ`];
  if (items) l.push(`🛒 ສິນຄ້າ: ${items}`);
  if (courier) l.push(`🚚 ຂົນສົ່ງ: ${courier}`);
  if (billNo) l.push(`🧾 ເລກບິນ: ${billNo}`);
  if (cod > 0) l.push(`💵 ຈຳນວນເງິນ COD: ${cod.toLocaleString("en-US")} ກີບ`);
  l.push("ຂໍຂອບໃຈ🙏🙏"); return l.join("\n");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  try {
    const b = await req.json().catch(() => ({}));
    const live = b.live === true;
    const limit = Math.min(Math.max(Number(b.limit) || 5, 1), 20);
    if (b.preview_order) { const it = await itemsLine(String(b.preview_order)); return out({ ok: true, text: arrivalText(String(b.preview_order), it, "ຮຸ່ງອາລຸນ", "VTE0000000000", Number(b.preview_cod) || 0, Math.max(0, Number(b.preview_day) || 0)) }); }
    const { data: rows, error } = await sb.rpc("pancake_arrivals_to_send", { p_limit: limit });
    if (error) return out({ ok: false, error: error.message }, 500);
    const today = laoDay(Date.now());
    const results: unknown[] = []; const cache: Record<string, any[]> = {}; const tagCache: Record<string, any[]> = {};
    for (const r of (rows || []) as any[]) {
      const lk = parseLink(r.conversation_link);
      // v15: the order's own chat (page + chat id) from Pancake POS
      let own: OwnChat = null;
      if (OWN_CHAT) {
        const oc = await orderChat(String(r.order_no));
        if (oc === "error") { results.push({ order: r.order_no, skip: "order lookup failed (retry next run)" }); continue; }
        own = oc;
      }
      let page = "", cv: any = null, via = "link";
      if (own) {
        if (!tok(own.page)) { results.push({ order: r.order_no, skip: "no token for page " + own.page }); continue; }
        if (!cache[own.page]) cache[own.page] = await listConvs(own.page, Math.floor(Date.now() / 1000) - 8 * 86400).catch((e) => { results.push({ page: own!.page, error: String(e.message || e) }); return []; });
        cv = pickOwn(cache[own.page], own, lk);
        if (!cv) { results.push({ order: r.order_no, skip: "order's own chat not in last 8 days (page " + own.page + ")" }); continue; }
        page = own.page; via = "order";
      } else {
        if (!lk) { results.push({ order: r.order_no, skip: "no conversation_link" }); continue; }
        if (!tok(lk.page)) { results.push({ order: r.order_no, skip: "no token for page " + lk.page }); continue; }
        if (!cache[lk.page]) cache[lk.page] = await listConvs(lk.page, Math.floor(Date.now() / 1000) - 8 * 86400).catch((e) => { results.push({ page: lk.page, error: String(e.message || e) }); return []; });
        cv = cache[lk.page].find((c) => linkMatch(c, lk));
        if (!cv) { results.push({ order: r.order_no, skip: "conversation not in last 8 days" }); continue; }
        page = lk.page;
      }
      // v10: re-check right before sending (the chat lookup above can take a while)
      { const { data: still } = await sb.rpc("arrival_still_waiting", { p_bill_id: r.bill_id }); if (still !== true) { results.push({ order: r.order_no, skip: "picked up or finished (re-check)" }); continue; } }
      // v14: pure courier rule = Laos calendar days since the real first arrival scan (0 = today)
      const day = daysAtBranch(r.real_first_seen_at || r.first_seen_at);
      const text = arrivalText(String(r.order_no), await itemsLine(String(r.order_no)), String(r.courier_name || ""), String(r.courier_bill_number || ""), await codAmount(String(r.bill_id)), day);
      if (!live) { results.push({ order: r.order_no, day, cod: Number(r.cod) > 0, via, page, would_send_to: cv.id, text }); continue; }
      // v12: first try of the day inserts the row; a failed row with a temporary error is taken over (retry, max 3 per day, 25 min apart)
      const { data: claimed, error: ce } = await sb.rpc("arrival_claim", { p_bill: r.bill_id, p_date: today, p_order: String(r.order_no), p_page: page, p_conv: cv.id, p_text: text });
      if (ce || claimed !== true) { results.push({ order: r.order_no, skip: ce ? "claim error: " + ce.message : "already today" }); continue; }
      const err = await sendText(page, cv.id, text);
      await sb.from("pancake_arrival_msgs").update({ status: err ? "failed" : "sent", error: err }).eq("bill_page_id", r.bill_id).eq("sent_date", today);
      const tg = err ? undefined : await swapTags(page, cv.id, tagCache);
      results.push({ order: r.order_no, day, sent: !err, via, page, error: err, tags: tg });
    }
    return out({ ok: true, live, picked: (rows || []).length, results });
  } catch (e) { return out({ ok: false, error: String((e as Error).message || e) }, 500); }
});
