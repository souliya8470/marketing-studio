// cf-pay (v2, 2026-12-06; v2 = several slips per order: live_cf_payments, paid/remaining, QR for the remaining amount, same slip sent twice -> "same")
// cf-pay (v1, 2026-12-06): backend of the PUBLIC pay page pay.html (a Live CF customer opens the link, sees the bill, pays by QR,
// fills the delivery info and uploads the slip). verify_jwt = false: the only secret is the per-order token (live_cf_orders.pay_token, 80 bits).
//
// POST application/json   { action: "get", token }
//   -> { ok, state: "open"|"slip_attached"|"done"|"closed"|"not_found", reason?, order_no, items[{name,qty,line_total}], shipping_fee, total,
//        hold_until?, customer{name,phone,province,district,address_detail,courier_id}, couriers[{id,name}], banks[{bank,account_name,qr_url}], slip{attached,amount_match} }
// POST multipart/form-data { action: "submit", token, name, phone, province, district, address_detail, courier_id, slip? (image file) }
//   -> { ok, info_saved, slip: "none"|"attached"|"duplicate"|"not_slip"|"error", amount_match?, state }
// The slip goes through the same checks as a slip sent in the chat (cf-chat-poll): BCEL OneProof (cf-slip-qr), else Claude OCR (cf-slip-ocr),
// then cf_attach_slip() -> order 'slip_attached' (staff still confirm). Info fields typed on the page REPLACE the old values (customer typed them on purpose).
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import QRCode from "npm:qrcode@1.5.3";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SRK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const sb = createClient(SUPABASE_URL, SRK);
const BUCKET = "online-payment-slips";
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const fmt = (n: number) => Math.round(Number(n) || 0).toLocaleString("en-US");
const MAX_SLIP = 6 * 1024 * 1024;

// ---- EMVCo / Lao QR (same logic as cf-send-payment) ----
function parseTlv(s: string): [string, string][] {
  const out: [string, string][] = []; let i = 0;
  while (i + 4 <= s.length) {
    const tag = s.slice(i, i + 2); const len = parseInt(s.slice(i + 2, i + 4), 10);
    if (!Number.isFinite(len)) break;
    out.push([tag, s.slice(i + 4, i + 4 + len)]); i += 4 + len;
  }
  return out;
}
function crc16(str: string): string {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}
function dynamicQr(staticPayload: string, amount: number): string {
  const fields = parseTlv(staticPayload).filter((f) => f[0] !== "54" && f[0] !== "63");
  const out: [string, string][] = []; let inserted = false;
  for (let [tag, value] of fields) {
    if (tag === "01") value = "12";
    out.push([tag, value]);
    if (tag === "53" && !inserted) { out.push(["54", String(Math.round(amount))]); inserted = true; }
  }
  const body = out.map(([t, v]) => t + String(v.length).padStart(2, "0") + v).join("") + "6304";
  return body + crc16(body);
}

async function fn(name: string, body: unknown): Promise<any | null> {
  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/${name}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SRK}`, apikey: SRK }, body: JSON.stringify(body) });
    return await r.json().catch(() => null);
  } catch (_) { return null; }
}
// v2: an order can hold several slips -> hints of the slips are appended (newest last, capped)
async function setHint(orderId: string, hint: string) {
  const { data } = await sb.from("live_cf_orders").select("slip_hint").eq("id", orderId).maybeSingle();
  const prev = data && data.slip_hint ? String(data.slip_hint) : "";
  const next = (prev ? prev + "\n———\n" : "") + hint;
  await sb.from("live_cf_orders").update({ slip_hint: next.slice(-1500) }).eq("id", orderId);
}

async function loadOrder(token: string): Promise<any | null> {
  if (!/^[0-9a-f]{20}$/.test(token)) return null;
  const { data } = await sb.from("live_cf_orders").select("*").eq("pay_token", token).maybeSingle();
  return data || null;
}

// ---- QR images (one per bank used for Live CF), cached in the public bucket by order/bank/amount ----
async function qrImages(o: any, total: number): Promise<{ bank: string; account_name: string; qr_url: string }[]> {
  const { data: banks } = await sb.from("payment_banks").select("*").eq("is_active", true).eq("use_for_live_cf", true).order("display_order");
  const res: { bank: string; account_name: string; qr_url: string }[] = [];
  for (const b of banks || []) {
    if (!b.qr_payload) continue;
    const path = `cf-qr/${o.order_no}-${b.id}-${Math.round(total)}.png`;
    const url = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}`;
    let exists = false;
    try { exists = (await fetch(url, { method: "HEAD" })).ok; } catch (_) { /* generate */ }
    if (!exists) {
      const dataUrl: string = await QRCode.toDataURL(dynamicQr(String(b.qr_payload), total), { width: 640, margin: 2, errorCorrectionLevel: "M" });
      const bin = Uint8Array.from(atob(dataUrl.split(",")[1]), (c) => c.charCodeAt(0));
      const { error } = await sb.storage.from(BUCKET).upload(path, bin, { contentType: "image/png", upsert: true });
      if (error) throw new Error("QR upload failed: " + error.message);
    }
    res.push({ bank: String(b.bank_name), account_name: String(b.account_name || ""), qr_url: url });
  }
  return res;
}

async function getState(o: any) {
  const { data: couriers } = await sb.from("couriers").select("id, name").order("name");
  const base: Record<string, unknown> = {
    ok: true, order_no: o.order_no, couriers: couriers || [],
    customer: { name: o.customer_name || "", phone: o.phone || "", province: o.province || "", district: o.district || "", address_detail: o.address_detail || "", courier_id: o.courier_id || "" },
  };
  const { data: items } = await sb.from("live_cf_items").select("product_name, qty, line_total_kip, status, reserved_until").eq("order_id", o.id).in("status", ["reserved", "handed_off"]).order("created_at");
  base.items = (items || []).map((i: any) => ({ name: i.product_name, qty: Number(i.qty) || 0, line_total: Number(i.line_total_kip) || 0 }));
  base.shipping_fee = Number(o.shipping_fee_kip) || 0;
  base.total = Number(o.total_kip) || 0;
  if (o.status === "handed_off") return { ...base, state: "done" };
  if (!["open", "slip_attached"].includes(o.status)) return { ...base, state: "closed", reason: o.status };
  const reserved = (items || []).filter((i: any) => i.status === "reserved");
  const total = Number(o.total_kip) || 0;
  if (!reserved.length || total <= 0) return { ...base, state: "closed", reason: "empty" };
  const untils = reserved.map((i: any) => Date.parse(i.reserved_until)).filter((t: number) => Number.isFinite(t));
  if (untils.length) base.hold_until = new Date(Math.min(...untils)).toISOString();
  // v2: several slips may be counted -> paid = sum of the counted slips, the QR is for what is still missing
  const { data: pays } = await sb.from("live_cf_payments").select("amount_kip, verified").eq("order_id", o.id).is("voided_at", null).order("created_at");
  const paid = (pays || []).reduce((s: number, p: any) => s + (Number(p.amount_kip) || 0), 0);
  const unreadable = (pays || []).some((p: any) => p.amount_kip == null);
  const remaining = Math.max(Math.round(total) - Math.round(paid), 0);
  base.paid = Math.round(paid); base.remaining = remaining;
  base.payments = (pays || []).map((p: any) => ({ amount: p.amount_kip == null ? null : Number(p.amount_kip), verified: !!p.verified }));
  base.banks = (pays && pays.length && remaining <= 0 && !unreadable) ? [] : await qrImages(o, pays && pays.length && remaining > 0 && remaining < total ? remaining : total);
  base.qr_amount = pays && pays.length && remaining > 0 && remaining < total ? remaining : total;
  base.slip = { attached: o.status === "slip_attached", count: (pays || []).length, amount_match: (pays || []).length ? !unreadable && Math.round(paid) === Math.round(total) : null };
  return { ...base, state: o.status };
}

// ---- slip (same checks as a slip photo sent in the chat) ----
async function handleSlip(o: any, file: File): Promise<{ kind: string; amount_match?: boolean | null }> {
  const ct = (file.type || "image/jpeg").split(";")[0];
  if (!/^image\/(jpeg|png|webp)$/.test(ct)) return { kind: "not_slip" };
  const ext = ct.includes("png") ? "png" : ct.includes("webp") ? "webp" : "jpg";
  const bytes = new Uint8Array(await file.arrayBuffer());
  const path = `${o.shop_id}/pay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.${ext}`;
  const { error: upErr } = await sb.storage.from(BUCKET).upload(path, bytes, { contentType: ct, upsert: false });
  if (upErr) throw new Error("storage upload: " + upErr.message);
  const url = `${SUPABASE_URL}/storage/v1/object/public/${BUCKET}/${path}`;
  const head = "📥 ລູກຄ້າສົ່ງສະລິບຈາກໜ້າລິ້ງຈ່າຍເງິນ";

  const proof = await fn("cf-slip-qr", { image_url: url, order_id: o.id });
  if (proof && proof.ok && proof.verified && proof.bcel) {
    const b = proof.bcel, ck = proof.checks || {};
    if (ck.duplicate_of) { await setHint(o.id, `⚠️ ສະລິບທີ່ລູກຄ້າສົ່ງມາຖືກໃຊ້ແລ້ວກັບອໍເດີ ${ck.duplicate_of} — ບໍ່ໄດ້ແນບ`); return { kind: "duplicate" }; }
    const lakOk = String(b.ccy || "LAK").toUpperCase() === "LAK";
    const { data: res } = await sb.rpc("cf_attach_slip", { p_order_id: o.id, p_slip_url: url, p_amount: lakOk ? Number(b.amount) : null, p_paid_at: b.txtime_iso || null, p_ref: b.ticket || null, p_bank: "BCEL OnePay", p_ocr: { source: "bcel_oneproof", verified: true, bcel: b, checks: ck, via: "pay_page" } });
    if (!res || res.status !== "ok") {
      if (res && res.status === "duplicate_slip") {
        if (res.used_by === o.order_no) { await sb.storage.from(BUCKET).remove([path]); return { kind: "same" }; }
        await setHint(o.id, `⚠️ ສະລິບທີ່ລູກຄ້າສົ່ງມາຖືກໃຊ້ແລ້ວກັບອໍເດີ ${res.used_by || ""} — ບໍ່ໄດ້ແນບ`); return { kind: "duplicate" };
      }
      return { kind: "error" };
    }
    const lines = [head, "✅ BCEL ຢືນຢັນແລ້ວ (OneProof)"];
    if (ck.receiver_ok === false) lines.push("⚠️ ບັນຊີຜູ້ຮັບໃນສະລິບບໍ່ຕົງກັບບັນຊີຂອງຮ້ານ!");
    if (ck.time_ok === false) lines.push("⚠️ ເວລາໂອນກ່ອນເວລາ CF — ອາດເປັນສະລິບເກົ່າ.");
    if (!lakOk) lines.push(`⚠️ ສະກຸນເງິນ ${b.ccy} — ກວດຍອດດ້ວຍຕາ.`);
    else if (!res.amount_match) lines.push(`⚠️ ສະລິບໃບນີ້ ${fmt(b.amount)} ກີບ · ລວມທຸກໃບ ${fmt(res.paid_kip)} ກີບ ບໍ່ກົງກັບຍອດອໍເດີ ${fmt(res.total_kip)} ກີບ`);
    await setHint(o.id, lines.join("\n"));
    return { kind: "attached", amount_match: lakOk ? !!res.amount_match : null };
  }

  const lines: string[] = [head];
  if (proof && proof.ok && proof.is_oneproof_qr && !proof.error) lines.push("🚨 ມີ QR OneProof ແຕ່ BCEL ບໍ່ພົບທຸລະກຳນີ້ — ສະລິບອາດເປັນສະລິບປອມ!");
  else if (proof && proof.ok && proof.is_oneproof_qr && proof.error) lines.push("⚠️ ຕິດຕໍ່ BCEL ຢືນຢັນບໍ່ໄດ້ຊົ່ວຄາວ (ໃຊ້ OCR ແທນ) — ກວດເງິນເຂົ້າບັນຊີເອງ.");
  else lines.push("⚠️ ບໍ່ພົບ QR OneProof ຂອງ BCEL ໃນສະລິບ (ອາດເປັນທະນາຄານອື່ນ) — ອ່ານດ້ວຍ OCR ເທົ່ານັ້ນ ຕ້ອງກວດເງິນເຂົ້າບັນຊີເອງ.");

  const data = await fn("cf-slip-ocr", { image_url: url });
  if (!data || data.ok === false) throw new Error("cf-slip-ocr: " + ((data && data.error) || "no response"));
  const ocr = data.ocr || {};
  if (ocr.is_bank_slip === false) { await sb.storage.from(BUCKET).remove([path]); return { kind: "not_slip" }; }
  if (data.duplicate_of) { await setHint(o.id, `⚠️ ສະລິບທີ່ລູກຄ້າສົ່ງມາຖືກໃຊ້ແລ້ວກັບອໍເດີ ${data.duplicate_of} — ບໍ່ໄດ້ແນບ`); return { kind: "duplicate" }; }
  const cur = String(ocr.currency || "LAK").toUpperCase();
  const amount = cur === "LAK" && ocr.amount != null ? Number(ocr.amount) : null;
  const { data: res } = await sb.rpc("cf_attach_slip", { p_order_id: o.id, p_slip_url: url, p_amount: amount, p_paid_at: ocr.paid_at || null, p_ref: ocr.reference || null, p_bank: ocr.bank || null, p_ocr: Object.assign({}, ocr, { verified: false, via: "pay_page" }) });
  if (!res || res.status !== "ok") {
    if (res && res.status === "duplicate_slip") {
      if (res.used_by === o.order_no) { await sb.storage.from(BUCKET).remove([path]); return { kind: "same" }; }
      await setHint(o.id, `⚠️ ສະລິບທີ່ລູກຄ້າສົ່ງມາຖືກໃຊ້ແລ້ວກັບອໍເດີ ${res.used_by || ""} — ບໍ່ໄດ້ແນບ`); return { kind: "duplicate" };
    }
    return { kind: "error" };
  }
  if (cur !== "LAK") lines.push(`⚠️ ສະລິບເປັນສະກຸນ ${cur} — ກວດຍອດດ້ວຍຕາ.`);
  else if (amount == null) lines.push("⚠️ ອ່ານຍອດໃນສະລິບບໍ່ໄດ້ — ກວດດ້ວຍຕາ.");
  else if (!res.amount_match) lines.push(`⚠️ ສະລິບໃບນີ້ ${fmt(amount)} ກີບ · ລວມທຸກໃບ ${fmt(res.paid_kip)} ກີບ ບໍ່ກົງກັບຍອດອໍເດີ ${fmt(res.total_kip)} ກີບ`);
  else lines.push(`🤖 AI ອ່ານສະລິບ: ຍອດ ${fmt(amount)} ກີບ ກົງກັບອໍເດີ (ຍັງບໍ່ໄດ້ຢືນຢັນກັບທະນາຄານ)`);
  if (ocr.confidence && ocr.confidence !== "high") lines.push("⚠️ AI ອ່ານສະລິບໄດ້ບໍ່ຊັດ — ກວດດ້ວຍຕາ.");
  await setHint(o.id, lines.join("\n"));
  return { kind: "attached", amount_match: amount == null ? null : !!res.amount_match };
}

const clip = (v: unknown, n: number) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, n);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const ctype = req.headers.get("content-type") || "";
    if (ctype.includes("multipart/form-data")) {
      const fd = await req.formData();
      if (String(fd.get("action") || "") !== "submit") return J({ ok: false, error: "bad action" }, 400);
      const o = await loadOrder(String(fd.get("token") || ""));
      if (!o) return J({ ok: false, error: "not_found" }, 404);
      if (!["open", "slip_attached"].includes(o.status)) return J({ ok: false, error: "closed", state: o.status }, 409);

      const name = clip(fd.get("name"), 80), phone = clip(fd.get("phone"), 30).replace(/[^\d+]/g, "");
      const province = clip(fd.get("province"), 60), district = clip(fd.get("district"), 80), addr = clip(fd.get("address_detail"), 200);
      const courierId = clip(fd.get("courier_id"), 60);
      if (name.length < 2) return J({ ok: false, error: "bad_name" }, 400);
      if (phone.replace(/\D/g, "").length < 8) return J({ ok: false, error: "bad_phone" }, 400);
      if (!province || !district || !addr) return J({ ok: false, error: "bad_address" }, 400);
      let cid: string | null = null;
      if (courierId) { const { data: c } = await sb.from("couriers").select("id").eq("id", courierId).maybeSingle(); cid = c ? String(c.id) : null; }
      if (!cid) return J({ ok: false, error: "bad_courier" }, 400);

      const { error: uErr } = await sb.from("live_cf_orders").update({ customer_name: name, phone, province, district, address_detail: addr, courier_id: cid, updated_at: new Date().toISOString() }).eq("id", o.id);
      if (uErr) throw new Error("save info: " + uErr.message);

      let slip: { kind: string; amount_match?: boolean | null } = { kind: "none" };
      const f = fd.get("slip");
      if (f && typeof f !== "string" && (f as File).size > 0) {
        if ((f as File).size > MAX_SLIP) return J({ ok: true, info_saved: true, slip: "too_big", state: o.status });
        try { slip = await handleSlip(o, f as File); } catch (e) { console.error("slip", e); slip = { kind: "error" }; }
      }
      const { data: o2 } = await sb.from("live_cf_orders").select("status, slip_amount_kip, total_kip").eq("id", o.id).maybeSingle();
      const paid = o2 && o2.slip_amount_kip != null ? Math.round(Number(o2.slip_amount_kip)) : 0;
      const total = o2 ? Math.round(Number(o2.total_kip) || 0) : 0;
      return J({ ok: true, info_saved: true, slip: slip.kind, amount_match: slip.amount_match ?? null, paid, remaining: Math.max(total - paid, 0), state: o2 ? o2.status : o.status });
    }

    const body = await req.json().catch(() => ({}));
    if (body.action !== "get") return J({ ok: false, error: "bad action" }, 400);
    const o = await loadOrder(String(body.token || ""));
    if (!o) return J({ ok: true, state: "not_found" });
    return J(await getState(o));
  } catch (e) {
    console.error(e);
    return J({ ok: false, error: String((e as Error).message || e) }, 500);
  }
});
