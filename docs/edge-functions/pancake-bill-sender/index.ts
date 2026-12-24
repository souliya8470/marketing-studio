// pancake-bill-sender (v10, 2026-12-24) - sends courier BILL IMAGE of PANCAKE orders to the customer's Messenger chat through the Pancake API.
// Replaces the Chrome/n8n sender (pancake-send-bill-image.js). No UI automation.
// v3 (audit): (a) duplicate guard - the same courier bill number is often imported twice (two batches); only ONE row per bill number is sent, the other is marked 'duplicate'.
//             (b) if the photo was delivered but the follow-up text failed, the row counts as sent (no second photo). (c) failed rows are retried at most every 10 minutes.
// v6: FIX head-of-line blocking (every candidate, max 40, is looked at; skips do not use up the limit).
// v7 (Tar 2026-12-09): the bill text has the COD line. No video paragraph here (Tar's own automation adds it for Pancake chats).
// v8: live mode writes courier_bill_import_pages.send_note: pk_chat_old, pk_no_link, pk_no_token, or 'err: <short Pancake error>' (page of unsent bills shows it).
// v9 (Tar 2026-12-09, "show only the COD amount, do not add the shipping fee"): COD amount = shipping_labels.cod_amount of the order (the price the customer pays for the goods), fallback crm_purchases.amount; NOT the courier bill total (COD + destination fee).
// v10 (Tar 2026-12-24, order 76507: created in the Touk Shop chat, bill went to the Titjai chat of the same customer): the target chat is now the chat the ORDER was created in.
//   Cause: crm_purchases.conversation_link is Pancake's CUSTOMER-level link (one page per customer). A customer with chats on 2 pages got the bill on the "main" page.
//   Now: Pancake POS order (GET pos.pages.fm/api/v1/shops/<shop>/orders/<no>) -> conversation_id '<page>_<psid>' = the order's own chat (page + chat id).
//     - own chat found in that page's last-8-days list -> send there (if it is not an INBOX chat, the same customer's INBOX chat on the SAME page is used).
//     - own chat not in the list -> only the customer's chat on the SAME page may be used (link logic); never another page. Else send_note pk_chat_old.
//     - order has no conversation_id (e.g. made by hand in POS) -> old link logic (v9 behaviour).
//     - POS lookup failed (network/API) -> skipped for this minute, retried next run (no fallback, so a wrong page is never chosen by accident).
//   { resolve_order: "<no>" } = read-only check: shows which page/chat would be used, sends nothing. OWN_CHAT=false turns v10 off (v9 behaviour).
// Chain (v9, still the fallback): bill row -> matched_shipping_label_id 'pk<N>' -> crm_purchases.id '<N>' -> conversation_link pancake.vn/<page>?customer_id=<uuid>
//   -> Pancake public API conversations list (customer_id match) -> conversation id '<page>_<fb_id>' -> upload_contents + reply_inbox.
// After a successful send (Tar 2026-12-08): swap the conversation tag (remove only "ສັ່ງຊື້ແລ້ວ", add "ສົ່ງບິນແລ້ວ", other tags stay),
//   then push POS order status 2 via update-pancake-order-status(-general) and mirror shipping_labels.status + label_status_history.
// Modes (POST JSON):
//   { test: { bill_id, page_id, psid, check_only?, tags_only? } }  Tar's own chat only (psid must be TEST_PSID on TEST_PAGE). No bill/label DB change.
//   { dry_run (default), since_iso, limit }  list what live mode would pick.
//   { live: true, since_iso, limit }         real sending (cron pancake-bill-sender-every-min).
//   { preview_order, preview_cod }           returns the text only.
//   { resolve_order }                        v10: read-only, which chat would get the bill of this order.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const H = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const out = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: H });
const PK = "https://pages.fm/api/public_api/v1";
const POS = "https://pos.pages.fm/api/v1";
const OWN_CHAT = true; // v10 switch: false = v9 behaviour (customer-level link only)
const CHANNEL = "pancake_api";
const TEST_PAGE = "104702642412926", TEST_PSID = "26784963907815466";
const SENT_TAG = "ສົ່ງບິນແລ້ວ", OLD_TAG = "ສັ່ງຊື້ແລ້ວ";
const tok = (p: string) => Deno.env.get("PANCAKE_PAGE_TOKEN_" + p) || "";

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
async function sendPhoto(pageId: string, conv: string, imgUrl: string): Promise<string | null> {
  const pt = tok(pageId);
  try {
    const img = await fetch(imgUrl); if (!img.ok) return "fetch image " + img.status;
    const fd = new FormData(); fd.append("file", await img.blob(), "bill.png");
    const up = await fetch(`${PK}/pages/${pageId}/upload_contents?page_access_token=${encodeURIComponent(pt)}`, { method: "POST", body: fd });
    const uj: any = await up.json().catch(() => ({})); const id = uj && uj.id ? String(uj.id) : "";
    if (!id) return "upload: " + JSON.stringify(uj).slice(0, 140);
    const s = await fetch(`${PK}/pages/${pageId}/conversations/${conv}/messages?page_access_token=${encodeURIComponent(pt)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reply_inbox", content_ids: [id] }) });
    const sj: any = await s.json().catch(() => ({}));
    return sj && sj.success === true ? null : "send photo: " + JSON.stringify(sj).slice(0, 160);
  } catch (e) { return String((e as Error).message || e); }
}
async function sendText(pageId: string, conv: string, text: string): Promise<string | null> {
  try {
    const r = await fetch(`${PK}/pages/${pageId}/conversations/${conv}/messages?page_access_token=${encodeURIComponent(tok(pageId))}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "reply_inbox", message: text }) });
    const d: any = await r.json().catch(() => ({}));
    return d && d.success === true ? null : "send text: " + JSON.stringify(d).slice(0, 160);
  } catch (e) { return String((e as Error).message || e); }
}
// swap conversation tag: add SENT_TAG, remove OLD_TAG only (other tags untouched). Never throws.
async function swapTags(pageId: string, conv: string): Promise<{ added: boolean; removed: boolean | null; error?: string }> {
  const res: { added: boolean; removed: boolean | null; error?: string } = { added: false, removed: null };
  try {
    const pt = encodeURIComponent(tok(pageId));
    const tj: any = await (await fetch(`${PK}/pages/${pageId}/tags?page_access_token=${pt}`)).json().catch(() => ({}));
    const tags: any[] = tj.tags || [];
    const sent = tags.find((t) => t.text === SENT_TAG), old = tags.find((t) => t.text === OLD_TAG);
    const url = `${PK}/pages/${pageId}/conversations/${conv}/tags?page_access_token=${pt}`;
    const call = async (action: string, id: string) => { const r: any = await (await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, tag_id: id }) })).json().catch(() => ({})); return r && r.success === true; };
    if (!sent) res.error = `tag "${SENT_TAG}" not found on page`;
    else res.added = await call("add", String(sent.id));
    if (old) res.removed = await call("remove", String(old.id));
    if (sent && !res.added) res.error = "add tag failed";
  } catch (e) { res.error = String((e as Error).message || e); }
  return res;
}
// push POS order status 2 ("ຈັດສົ່ງແລ້ວ") like the old sender; skipped if label already 2/6. Never throws.
async function pushPosStatus(labelId: string): Promise<unknown> {
  try {
    const { data: sl } = await sb.from("shipping_labels").select("id,label_number,source,status").eq("id", labelId).maybeSingle();
    if (!sl) return { ok: false, error: "label not found" };
    if (sl.status === 2 || sl.status === 6) return { ok: true, skipped: "already " + sl.status };
    if (!/^\d+$/.test(String(sl.label_number || ""))) return { ok: false, skipped: "label_number not numeric" };
    const fn = sl.source === "touk_pancake" ? "update-pancake-order-status" : "update-pancake-order-status-general";
    const { data, error } = await sb.functions.invoke(fn, { body: { pancake_order_id: Number(sl.label_number), status: 2 } });
    if (error || !data || data.success !== true) return { ok: false, fn, error: error ? String(error.message || error) : JSON.stringify(data).slice(0, 160) };
    await sb.from("shipping_labels").update({ status: 2 }).eq("id", sl.id);
    await sb.from("label_status_history").insert({ id: "lsh" + Date.now() + Math.random().toString(36).slice(2, 7), label_id: sl.id, old_status: sl.status, new_status: 2, reason: "ອັດຕະໂນມັດ ສົ່ງບິນ Pancake (API)", changed_by: "ລະບົບ (ອັດຕະໂນມັດ)", changed_at: new Date().toISOString() });
    return { ok: true, fn, pushed: 2 };
  } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
}
// first line is Tar's own wording (same as cf-send-bill); COD line (v7)
function billText(orderNo: string, courier: string, billNo: string, cod: number): string {
  const l = [`📌📌ບິນຮັບເຄື່ອງອໍເດີເລກ ${orderNo} ແມ່ນຢູ່ໃນຮູບຂ້າງເທິງເດີ້ ລົບກວນລູກຄ້ານຳເອົາບິນໄປແຈ້ງຮັບເຄື່ອງ`];
  if (courier) l.push(`🚚 ຂົນສົ່ງ: ${courier}`);
  if (billNo) l.push(`🧾 ເລກບິນ: ${billNo}`);
  if (cod > 0) l.push(`💵 ຈຳນວນເງິນ COD: ${Math.round(cod).toLocaleString("en-US")} ກີບ`);
  l.push("ຂໍຂອບໃຈ🙏🙏"); return l.join("\n");
}
// v9: COD = the order's own COD amount (shipping_labels.cod_amount), fallback crm_purchases.amount; 0 = not COD. Never adds the destination fee.
async function codFor(labelId: string, orderPrice: number): Promise<number> {
  const { data: sl } = await sb.from("shipping_labels").select("cod_amount").eq("id", labelId).maybeSingle();
  const c = Number(sl && sl.cod_amount) || 0;
  return c > 0 ? c : Math.max(Number(orderPrice) || 0, 0);
}
const codOfBill = (r: any) => Math.max(Number(r.cod_amount) || 0, 0);
const parseLink = (u: string) => { const m = /pancake\.vn\/(\d+)\?.*customer_id=([0-9a-f-]+)/i.exec(u || ""); return m ? { page: m[1], cid: m[2] } : null; };
const linkMatch = (c: any, lk: { page: string; cid: string }) => c.customer_id === lk.cid || (c.customers || []).some((x: any) => x.id === lk.cid);

// v10: the chat the ORDER was created in, from the Pancake POS order (conversation_id = '<page>_<psid>').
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
// v10: the inbox chat to use on `page` for this order: its own chat; if that is not an INBOX chat, the same customer's INBOX chat on the SAME page.
function pickOwn(list: any[], own: { page: string; conv: string }, lk: { page: string; cid: string } | null): any | null {
  let c = list.find((x) => x.id === own.conv) || null;
  if (c && c.type && String(c.type).toUpperCase() !== "INBOX") {
    const alt = list.find((x) => String(x.type || "").toUpperCase() === "INBOX" && x.customer_id === c.customer_id);
    if (alt) c = alt;
  }
  if (!c && lk && lk.page === own.page) c = list.find((x) => linkMatch(x, lk)) || null; // same page only, never another page
  return c;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  try {
    const b = await req.json().catch(() => ({}));
    if (b.preview_order) return out({ ok: true, text: billText(String(b.preview_order), "ອານຸສິດ", "8263438626022", Number(b.preview_cod) || 0) });
    // ---- v10 RESOLVE (read-only): which chat would the bill of this order go to
    if (b.resolve_order) {
      const no = String(b.resolve_order).replace(/^pk/, "");
      const oc = await orderChat(no);
      const { data: cp } = await sb.from("crm_purchases").select("conversation_link").eq("id", no).maybeSingle();
      const lk = cp ? parseLink(cp.conversation_link) : null;
      const res: any = { ok: true, order: no, own_chat: oc, link_page: lk ? lk.page : null, own_chat_enabled: OWN_CHAT };
      const pg = oc && oc !== "error" ? oc.page : (lk ? lk.page : "");
      if (!pg) { res.would_use = null; res.reason = oc === "error" ? "order lookup failed" : "no chat info"; return out(res); }
      if (!tok(pg)) { res.would_use = null; res.reason = "no token for page " + pg; return out(res); }
      const list = await listConvs(pg, Math.floor(Date.now() / 1000) - 8 * 86400);
      const cv = oc && oc !== "error" ? pickOwn(list, oc, lk) : (lk ? list.find((x) => linkMatch(x, lk)) : null);
      res.would_use = cv ? { page: pg, conv: cv.id, type: cv.type || null, via: oc && oc !== "error" ? "order" : "link", updated_at: cv.updated_at } : null;
      if (!cv) res.reason = "chat not in last 8 days (pk_chat_old)";
      return out(res);
    }
    // ---- TEST: Tar's own chat only
    if (b.test) {
      const { bill_id } = b.test;
      if (b.test.page_id !== TEST_PAGE || b.test.psid !== TEST_PSID) return out({ ok: false, error: "test mode only allowed for Tar's own chat" }, 403);
      const convs = await listConvs(TEST_PAGE, Math.floor(Date.now() / 1000) - 3 * 86400, 3);
      const me = convs.find((c) => (c.customers || []).some((x: any) => String(x.fb_id) === TEST_PSID));
      if (!me) return out({ ok: false, error: "Tar's chat not found in last 3 days (did he message the page?)" });
      const conv = `${TEST_PAGE}_${TEST_PSID}`;
      if (b.test.check_only) return out({ ok: true, check_only: true, conv, snippet: String(me.snippet || "").slice(0, 60), updated_at: me.updated_at });
      if (b.test.tags_only) return out({ ok: true, conv, tags: await swapTags(TEST_PAGE, conv), tags_before: me.tags });
      const { data: bill } = await sb.from("courier_bill_import_pages").select("id,courier_bill_number,courier_name,page_image_url,matched_shipping_label_id,cod_amount,total_amount").eq("id", bill_id).single();
      if (!bill || !bill.page_image_url) return out({ ok: false, error: "bill/image not found" });
      let err = await sendPhoto(TEST_PAGE, conv, bill.page_image_url);
      if (!err) err = await sendText(TEST_PAGE, conv, billText(String(bill.matched_shipping_label_id || "").replace(/^pk/, ""), bill.courier_name || "", bill.courier_bill_number || "", await codFor(String(bill.matched_shipping_label_id || ""), codOfBill(bill))));
      return out({ ok: !err, error: err, conv });
    }
    // ---- DRY RUN / LIVE
    const live = b.live === true;
    const sinceIso = String(b.since_iso || "");
    if (!sinceIso) return out({ ok: false, error: "since_iso required (go-live cutoff; older bills are never touched)" }, 400);
    const limit = Math.min(Math.max(Number(b.limit) || 3, 1), 10);
    if (live) await sb.from("courier_bill_import_pages").update({ send_status: "failed", send_note: "err: stuck while sending (no answer for 10 min)" }).eq("send_channel", CHANNEL).eq("send_status", "sending").lt("sending_since", new Date(Date.now() - 10 * 60000).toISOString());
    const { data: rows, error } = await sb.from("courier_bill_import_pages")
      .select("id,courier_bill_number,courier_name,page_image_url,matched_shipping_label_id,send_status,match_confidence,created_at,sending_since,cod_amount,total_amount,send_note")
      .gte("created_at", sinceIso).is("send_channel", null).like("matched_shipping_label_id", "pk%")
      .or("send_status.is.null,send_status.eq.pending,send_status.eq.failed,send_status.eq.ready_to_send")
      .order("created_at", { ascending: true }).limit(100);
    if (error) return out({ ok: false, error: error.message }, 500);
    const retryAfter = Date.now() - 10 * 60000;
    // v6: look at ALL eligible candidates (max 40) in order; skipped ones do not use up the limit
    const picked = (rows || []).filter((r: any) => (r.send_status === "ready_to_send" || r.match_confidence === "high") && !(r.send_status === "failed" && r.sending_since && new Date(r.sending_since).getTime() > retryAfter)).slice(0, 40);
    const results: unknown[] = [];
    const convCache: Record<string, any[]> = {};
    const getList = async (page: string) => {
      if (!convCache[page]) convCache[page] = await listConvs(page, Math.floor(Date.now() / 1000) - 8 * 86400).catch((e) => { results.push({ page, error: String(e.message || e) }); return []; });
      return convCache[page];
    };
    // v8: remember why a bill was skipped (live only) so the page of unsent bills can show it
    const note = async (r: any, code: string) => { if (live && r.send_note !== code) await sb.from("courier_bill_import_pages").update({ send_note: code }).eq("id", r.id).is("send_channel", null); };
    let attempts = 0;
    for (const r of picked as any[]) {
      if (attempts >= limit) break;
      const orderNo = String(r.matched_shipping_label_id).replace(/^pk/, "");
      // duplicate guard: same courier bill number already sent / being sent by another row
      if (r.courier_bill_number) {
        const { data: dup } = await sb.from("courier_bill_import_pages").select("id").eq("courier_bill_number", r.courier_bill_number).neq("id", r.id).in("send_status", ["sent", "sending"]).limit(1);
        if (dup && dup.length) {
          if (live) await sb.from("courier_bill_import_pages").update({ send_status: "duplicate", send_channel: CHANNEL }).eq("id", r.id).is("send_channel", null);
          results.push({ bill: r.id, order: orderNo, skip: "duplicate of " + dup[0].id }); continue;
        }
      }
      const { data: cp } = await sb.from("crm_purchases").select("id,conversation_link,pancake_status,amount").eq("id", orderNo).maybeSingle();
      const lk = cp ? parseLink(cp.conversation_link) : null;
      // v10: the order's own chat (page + chat id) from Pancake POS
      let own: OwnChat = null;
      if (OWN_CHAT) {
        const oc = await orderChat(orderNo);
        if (oc === "error") { results.push({ bill: r.id, order: orderNo, skip: "order lookup failed (retry next run)" }); continue; }
        own = oc;
      }
      let page = "", cv: any = null, via = "link";
      if (own) {
        if (!tok(own.page)) { await note(r, "pk_no_token"); results.push({ bill: r.id, order: orderNo, skip: "no token for page " + own.page }); continue; }
        cv = pickOwn(await getList(own.page), own, lk);
        if (!cv) { await note(r, "pk_chat_old"); results.push({ bill: r.id, order: orderNo, skip: "order's own chat not in last 8 days (page " + own.page + ")" }); continue; }
        page = own.page; via = "order";
      } else {
        if (!lk) { await note(r, "pk_no_link"); results.push({ bill: r.id, order: orderNo, skip: "no conversation_link" }); continue; }
        if (!tok(lk.page)) { await note(r, "pk_no_token"); results.push({ bill: r.id, order: orderNo, skip: "no token for page " + lk.page }); continue; }
        cv = (await getList(lk.page)).find((c) => linkMatch(c, lk));
        if (!cv) { await note(r, "pk_chat_old"); results.push({ bill: r.id, order: orderNo, skip: "conversation not in last 8 days" }); continue; }
        page = lk.page;
      }
      const cod = codOfBill(r) > 0 ? await codFor(String(r.matched_shipping_label_id), Number(cp && cp.amount) || 0) : 0;
      if (!live) { results.push({ bill: r.id, order: orderNo, cod, via, would_send_to: cv.id, last_activity: cv.updated_at }); attempts++; continue; }
      const { data: claimed } = await sb.from("courier_bill_import_pages").update({ send_status: "sending", send_channel: CHANNEL, sending_since: new Date().toISOString() }).eq("id", r.id).is("send_channel", null).eq("send_status", r.send_status ?? "pending").select("id");
      if (!claimed || !claimed.length) { results.push({ bill: r.id, skip: "not claimed" }); continue; }
      attempts++;
      let err = await sendPhoto(page, cv.id, r.page_image_url);
      let textErr: string | null = null;
      if (!err) textErr = await sendText(page, cv.id, billText(orderNo, r.courier_name || "", r.courier_bill_number || "", cod));
      if (!err) {
        await sb.from("courier_bill_import_pages").update({ send_status: "sent", sent_at: new Date().toISOString(), sent_by: "pancake-bill-sender", sending_since: null, send_note: null }).eq("id", r.id);
        const tags = await swapTags(page, cv.id);
        const pos = await pushPosStatus(String(r.matched_shipping_label_id));
        results.push({ bill: r.id, order: orderNo, sent: true, via, page, cod, text_error: textErr, tags, pos });
      } else { await sb.from("courier_bill_import_pages").update({ send_status: "failed", send_channel: null, sending_since: new Date().toISOString(), send_note: ("err: " + err).slice(0, 200) }).eq("id", r.id); results.push({ bill: r.id, order: orderNo, sent: false, via, error: err }); }
    }
    return out({ ok: true, live, candidates: (rows || []).length, picked: picked.length, attempts, results });
  } catch (e) { return out({ ok: false, error: String((e as Error).message || e) }, 500); }
});
