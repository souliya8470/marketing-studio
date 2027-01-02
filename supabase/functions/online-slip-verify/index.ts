// online-slip-verify (v13): check the transfer slip of an ONLINE order (online_orders): proved first with the shop's OnePay Shop records, BCEL OneProof only as a second opinion.
// POST { order_id, recheck? } -> verdict saved in online_orders.slip_check and returned.
// verdict: "pass" | "fail" (suspicious: reasons[]) | "unknown" (cannot auto-check -> staff checks by eye)
// READ-ONLY toward BCEL (same unofficial OneProof endpoint as cf-slip-qr). Never changes order status; staff still confirm.
// v2 (2026-11-07): duplicate-slip warning now only goes to the LATER order. The earliest order that used a slip is not flagged.
// v3 (2026-11-08): the BCEL payment QR carries the order number (EMV tag 62-05). The slip's OneProof QR repeats it as sub-tag 05
//   INSIDE tag 33. If that ref looks like an order number (L00000) and differs from this order's order_no -> fail; matches -> ref_match.
// v4: a ref that was RESERVED but never became an order -> warning (unknown), not fail.
// v7 (2026-11-08): time check: reserved order number -> transfer must be after that QR was shown (reserved_at - 2 min); otherwise a transfer up to 30 min before the order was created is accepted.
// v8 (2026-11-08): LDB slips (QR is not OneProof) get a clear staff message.
// v9 (2026-11-08, Tar): LDB duplicate-slip check (slip_check.ldb_ref).
// v10 (2026-11-10, Tar): abandoned reservation made at most 3 hours BEFORE this order -> pass with a note.
// v11 (2026-12-11, Tar): BCEL changed its slip page: a plain screenshot no longer contains the whole OneProof QR (only "save image" does), so since 6 Dec
//   most BCEL slips came back "no QR -> check by eye". Now, when the QR cannot be read, the printed text is read with Claude vision (amount, time,
//   reference, detail) and PROVED against the shop's own OnePay Shop records (onepay_transactions, auto-synced by n8n): the reference must exist there
//   with the same amount, not older than the order by more than 30 min, and not used by an earlier order -> verdict pass + slip_check.ticket = that reference
//   (the page then shows the green "money is in the shop account" line). If the OnePay record has not arrived yet (sync lags a few minutes) the verdict stays
//   unknown with waiting_sync=true and a pg_cron job re-checks it (recheck:true re-uses the saved reading, no new vision call).
// v12 (2026-12-29, Tar: "compare the order number printed on the slip with the money seen in OnePay and give ONE clear verdict"): OnePay Shop itself carries NO
//   description (checked), so the order number can only come from the slip image. For QR-less slips the vision reading now also returns order_no_on_slip
//   (L00000 anywhere on the slip: after the receiver name for u-money, under ລາຍລະອຽດ for BCEL, ...; a regex over detail / receiver_name / notes is the fallback,
//   so saved readings work on recheck too). Saved as slip_check.slip_order_no + slip_check.order_check = match | mismatch | none. Verdict rules (money found in OnePay):
//   - matched by the printed reference (exact): pass (order number only adds ", ເລກອໍເດີກົງ"); a MISMATCH still downgrades it.
//   - matched only by amount+time (no reference on the slip, e.g. u-money): pass only when the order number matches; no number visible -> unknown (staff check).
//   - mismatch: fail when the vision reading is "high" confidence and the number is not an abandoned reservation; otherwise unknown. An abandoned reservation
//     made <= 3 h before this order is accepted with a note (same rule as the QR path).
// v13 (2027-01-02, Tar: "use OnePay Shop as the main proof (it is the account that receives the customer's money), do not depend on the slip QR"):
//   the BCEL OneProof endpoint (bcel.la:8083) never answered again after 17 Dec 22:15 (95 of 95 checks since 18 Dec = "cannot reach BCEL"), and the QR path had no
//   fallback, so real slips stayed "unknown" (e.g. L01083: OnePay Shop held the same reference BIJVDS8Z74B1, 180,000, 17:44:51). Now EVERY non-LDB slip is proved
//   FIRST with OnePay Shop (vision reading + onepay_transactions, rules of v11/v12 unchanged). A pass/fail from OnePay is final. Only when OnePay cannot decide
//   (unknown: waiting_sync, not seen, order number missing, unreadable image) the BCEL OneProof QR is tried as a SECOND opinion (timeout 8 s, was 15 s); if BCEL
//   cannot be reached or there is no usable QR, the OnePay result is kept as it was (waiting_sync etc. stay, so the pg_cron recheck keeps working). LDB slips unchanged.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import jpeg from "npm:jpeg-js@0.4.4";
import jsQR from "npm:jsqr@1.4.0";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const sb = createClient(SUPABASE_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const PREFIX = `${SUPABASE_URL}/storage/v1/object/public/online-payment-slips/`;
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };
const reply = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

function tlv(s: string): Record<string, string> {
  const out: Record<string, string> = {}; let i = 0;
  while (i + 4 <= s.length) {
    const tag = s.slice(i, i + 2); const len = parseInt(s.slice(i + 2, i + 4), 10);
    if (!Number.isFinite(len)) break;
    out[tag] = s.slice(i + 4, i + 4 + len); i += 4 + len;
  }
  return out;
}
async function decodeQr(image_url: string): Promise<string | null> {
  const r = await fetch(image_url);
  if (!r.ok) throw new Error("image fetch failed " + r.status);
  const buf = new Uint8Array(await r.arrayBuffer());
  let img: { data: Uint8Array; width: number; height: number };
  try { img = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 256 }) as any; } catch { return null; }
  const data = new Uint8ClampedArray(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  const found = jsQR(data, img.width, img.height, { inversionAttempts: "attemptBoth" });
  return found ? found.data : null;
}
const latinWords = (s: string) => (String(s || "").match(/[A-Za-z]{4,}/g) || []).map((w) => w.toLowerCase());
const fmtN = (n: number) => Math.round(n).toLocaleString("en-US");
const laosHM = (iso: string) => new Date(new Date(iso).getTime() + 7 * 3600 * 1000).toISOString().slice(11, 16);

// ---- v11: slip WITHOUT a readable BCEL QR (screenshot) -> read the printed text with Claude vision and prove the money with the shop's own OnePay Shop records (table onepay_transactions, synced by n8n) ----
const ANTHROPIC_API_KEY = Deno.env.get("ANTHROPIC_API_KEY") || "";
const OCR_MODEL = "claude-sonnet-5-5";
const OCR_PROMPT = `You read bank transfer slips from Laos (BCEL OnePay mostly, also u-money and other banks). Text may be Lao or English. Return ONLY one JSON object, no markdown, with exactly these keys:
{"is_bank_slip": true|false, "amount": number|null, "currency": "LAK"|"THB"|"USD"|null, "paid_at": string|null, "reference": string|null, "detail": string|null, "order_no_on_slip": string|null, "receiver_name": string|null, "sender_name": string|null, "status_text": "success"|"failed"|"unknown", "confidence": "high"|"medium"|"low", "notes": string}
- amount: transferred principal as plain number. paid_at: ISO 8601 with +07:00 (the slip shows dd/mm/yy hh:mm:ss, year is 20yy). reference: the value printed under "ເລກອ້າງອີງ 1" (letters+digits, usually 12 characters) exactly as printed, never guess characters. detail: the text under "ລາຍລະອຽດ" (often an order number like L00634). Convert Lao numerals to Western digits. If a value is cut off or unreadable use null and lower confidence.
- order_no_on_slip: the shop's order number if it is printed ANYWHERE on the slip (after the receiver name, under "ລາຍລະອຽດ" / "ເນື້ອໃນ" / "Description", or in any note line): the capital letter L followed by 5 or more digits, e.g. L00850. Exactly as printed, never guess digits; null if no such number is visible.`;
async function ocrSlip(imageUrl: string): Promise<any> {
  if (!ANTHROPIC_API_KEY) throw new Error("no ANTHROPIC_API_KEY");
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST", headers: { "Content-Type": "application/json", "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: OCR_MODEL, max_tokens: 2000, messages: [{ role: "user", content: [{ type: "image", source: { type: "url", url: imageUrl } }, { type: "text", text: OCR_PROMPT }] }] }),
  });
  const ai = await r.json();
  if (ai.error) throw new Error("Anthropic: " + (ai.error.message || JSON.stringify(ai.error)));
  const blk = Array.isArray(ai.content) ? ai.content.find((c: any) => c && c.type === "text" && c.text) : null;
  const t = String(blk?.text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error("model did not return JSON");
  const raw = JSON.parse(t.slice(a, b + 1));
  const amt = Number(String(raw.amount ?? "").replace(/[^\d.]/g, ""));
  return {
    is_bank_slip: raw.is_bank_slip !== false, amount: Number.isFinite(amt) && amt > 0 ? amt : null, currency: raw.currency || null,
    paid_at: raw.paid_at || null, reference: raw.reference ? String(raw.reference).replace(/[^A-Za-z0-9]/g, "").toUpperCase() : null,
    detail: raw.detail ? String(raw.detail).trim() : null, order_no_on_slip: raw.order_no_on_slip ? String(raw.order_no_on_slip).trim().toUpperCase() : null,
    receiver_name: raw.receiver_name || null, status_text: raw.status_text || "unknown",
    confidence: raw.confidence || "low", notes: String(raw.notes || ""),
  };
}

// v12: the shop's order number printed on the slip. Looks at the dedicated field first, then detail / receiver_name / notes (so readings saved before v12 work too).
function slipOrderNo(ocr: any): string | null {
  for (const s of [ocr?.order_no_on_slip, ocr?.detail, ocr?.receiver_name, ocr?.notes]) {
    const m = String(s || "").toUpperCase().match(/L[0-9]{5,}/);
    if (m) return m[0];
  }
  return null;
}

// v11: prove a QR-less slip with the shop's OnePay Shop records.
async function verifyByOnepay(o: any, orderId: string, res: Record<string, unknown>, reasons: string[], recheck: boolean): Promise<void> {
  const total = Math.round(Number(o.total_kip || 0));
  let ocr: any = recheck && o.slip_check && o.slip_check.ocr ? o.slip_check.ocr : null;
  if (!ocr) {
    try { ocr = await ocrSlip(String(o.payment_slip_url)); }
    catch (e) { reasons.push("ອ່ານຮູບສະລິບບໍ່ໄດ້ — ກວດດ້ວຍຕາ"); return; }
  }
  res.ocr = ocr; res.read_by = "vision";
  if (!ocr.is_bank_slip) { reasons.push("ຮູບນີ້ບໍ່ແມ່ນສະລິບທະນາຄານ — ກວດດ້ວຍຕາ"); return; }
  // v12: order number printed on the slip vs this order
  const sNo = slipOrderNo(ocr); const myNo = String(o.order_no || "").toUpperCase();
  res.slip_order_no = sNo; res.order_check = !sNo ? "none" : (sNo === myNo ? "match" : "mismatch");
  if (ocr.status_text === "failed") { res.verdict = "fail"; reasons.push("🚨 ສະລິບບອກວ່າການໂອນບໍ່ສຳເລັດ"); return; }
  if (!ocr.amount) { reasons.push("ອ່ານຍອດເງິນໃນສະລິບບໍ່ໄດ້ — ກວດດ້ວຍຕາ"); return; }
  if (ocr.currency && String(ocr.currency).toUpperCase() !== "LAK") { reasons.push(`⚠️ ສະກຸນເງິນໃນສະລິບແມ່ນ ${ocr.currency} ບໍ່ແມ່ນກີບ — ກວດດ້ວຍຕາ`); return; }
  if (Math.round(Number(ocr.amount)) !== total) {
    res.verdict = "fail"; reasons.push(`🚨 ຍອດໃນສະລິບ ${fmtN(Number(ocr.amount))} ບໍ່ກົງກັບຍອດອໍເດີ ${fmtN(total)} ກີບ`); return;
  }
  let tx: any = null; let via = "";
  if (ocr.reference) {
    const { data } = await sb.from("onepay_transactions").select("ref, paid_at, amount_kip, customer_masked").eq("ref", ocr.reference).limit(1);
    if (data && data[0]) { tx = data[0]; via = "ref"; }
  }
  if (!tx && ocr.paid_at) {
    const t0 = new Date(ocr.paid_at).getTime();
    if (Number.isFinite(t0)) {
      const { data } = await sb.from("onepay_transactions").select("ref, paid_at, amount_kip, customer_masked").eq("amount_kip", total)
        .gte("paid_at", new Date(t0 - 90 * 1000).toISOString()).lte("paid_at", new Date(t0 + 90 * 1000).toISOString());
      if (data && data.length === 1) { tx = data[0]; via = "amount_time"; }
    }
  }
  if (!tx) {
    const { data: st } = await sb.from("onepay_sync_status").select("last_data_at").eq("id", "main").maybeSingle();
    const slipT = ocr.paid_at ? new Date(ocr.paid_at).getTime() : new Date(String(o.created_at)).getTime();
    const lastT = st && st.last_data_at ? new Date(String(st.last_data_at)).getTime() : 0;
    res.sync_last_data_at = st ? st.last_data_at : null;
    if (!lastT || lastT < slipT + 2 * 60 * 1000 || Date.now() - slipT < 15 * 60 * 1000) {
      res.waiting_sync = true;
      reasons.push(`⏳ ຍັງບໍ່ເຫັນເງິນໃນ OnePay Shop (ຂໍ້ມູນຊິ້ງລ່າສຸດ ${lastT ? laosHM(new Date(lastT).toISOString()) : "-"}) — ລະບົບຈະກວດໃໝ່ເອງທຸກ 5 ນາທີ ຫຼື ກົດ 🔍 ກວດສະລິບໃໝ່`);
    } else {
      res.not_in_onepay = true;
      reasons.push(`⚠️ ບໍ່ເຫັນເງິນຍອດ ${fmtN(total)} ກີບ ເວລາ ${ocr.paid_at ? laosHM(String(ocr.paid_at)) : "-"} ໃນ OnePay Shop ທັງທີ່ຂໍ້ມູນຊິ້ງແລ້ວ — ກວດບັນຊີຮ້ານ (ອາດໂອນເຂົ້າບັນຊີອື່ນ ຫຼື ສະລິບປອມ)`);
    }
    return;
  }
  if (Math.round(Number(tx.amount_kip)) !== total) { res.verdict = "fail"; reasons.push(`🚨 ຍອດໃນ OnePay Shop ${fmtN(Number(tx.amount_kip))} ບໍ່ກົງກັບຍອດອໍເດີ ${fmtN(total)} ກີບ`); return; }
  const tpaid = new Date(String(tx.paid_at)).getTime(); const c = new Date(String(o.created_at)).getTime();
  const { data: dups } = await sb.from("online_orders").select("order_no").neq("id", orderId).neq("status", "cancelled").lt("created_at", String(o.created_at)).contains("slip_check", { ticket: tx.ref }).order("created_at", { ascending: true }).limit(1);
  const { data: dupCf } = await sb.from("live_cf_orders").select("order_no").eq("slip_ref", tx.ref).neq("status", "cancelled").limit(1);
  const dup = (dups && dups[0]?.order_no) || (dupCf && dupCf[0]?.order_no) || null;
  res.ticket = tx.ref; res.onepay = { ref: tx.ref, paid_at: tx.paid_at, amount: Number(tx.amount_kip), customer: tx.customer_masked, via };
  if (dup) { res.verdict = "fail"; res.duplicate_of = dup; reasons.push(`🚨 ສະລິບນີ້ຖືກໃຊ້ແລ້ວກັບອໍເດີ ${dup}`); return; }
  if (tpaid < c - 30 * 60 * 1000) { res.verdict = "fail"; reasons.push("🚨 ເວລາໂອນກ່ອນເວລາສ້າງອໍເດີເກີນ 30 ນາທີ — ອາດເປັນສະລິບເກົ່າທີ່ເອົາມາໃຊ້ຊ້ຳ"); return; }
  reasons.push(`OnePay Shop ຢືນຢັນ: ເງິນເຂົ້າບັນຊີຮ້ານແລ້ວ ${fmtN(total)} ກີບ ເວລາ ${laosHM(String(tx.paid_at))} ເລກອ້າງອີງ ${tx.ref}` + (via === "ref" ? " (ອ່ານເລກຈາກຮູບສະລິບ)" : " (ຈັບຄູ່ຈາກຍອດ+ເວລາ)") + (res.order_check === "match" ? ` · ເລກອໍເດີໃນສະລິບ ${sNo} ກົງ` : ""));
  // v12: which order does this money belong to? (the order number printed on the slip)
  let bad = false; let warn = false;
  if (res.order_check === "mismatch") {
    const { data: rv } = await sb.from("online_order_no_reservations").select("order_no, reserved_at, used_at").eq("order_no", String(sNo)).maybeSingle();
    const abandoned = !!(rv && !rv.used_at);
    const gap = rv ? c - new Date(String(rv.reserved_at)).getTime() : -1;
    if (abandoned && gap >= 0 && gap <= 3 * 3600 * 1000) {
      res.ref_abandoned_ok = true;
      reasons.push(`ℹ️ ເລກໃນສະລິບ ${sNo} ແມ່ນເລກທີ່ລູກຄ້າຈອງໄວ້ກ່ອນ (ອໍເດີນັ້ນບໍ່ສຳເລັດ ລູກຄ້າສັ່ງໃໝ່) — ເງິນເຂົ້າແທ້ ຍອດກົງ`);
    } else if (ocr.confidence === "high" && !abandoned) {
      bad = true; reasons.push(`🚨 ເລກອໍເດີໃນສະລິບແມ່ນ ${sNo} ບໍ່ແມ່ນອໍເດີນີ້ (${o.order_no}) — ສະລິບຂອງອໍເດີອື່ນ ຫຼື ສະລິບເກົ່າ`);
    } else {
      warn = true; reasons.push(`⚠️ ເລກອໍເດີໃນສະລິບແມ່ນ ${sNo} ບໍ່ກົງກັບອໍເດີນີ້ (${o.order_no}) — ກວດຮູບສະລິບດ້ວຍຕາ`);
    }
  } else if (res.order_check === "none" && via !== "ref") {
    warn = true; reasons.push("⚠️ ຈັບຄູ່ເງິນຈາກຍອດ+ເວລາ ແຕ່ບໍ່ເຫັນເລກອໍເດີໃນສະລິບ — ກວດວ່າເງິນນີ້ເປັນຂອງລູກຄ້ານີ້ແທ້");
  }
  res.verdict = bad ? "fail" : (warn ? "unknown" : "pass");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json();
    const orderId = String(body.order_id || "");
    if (!orderId) return reply({ ok: false, error: "order_id required" }, 400);
    const { data: o, error: oe } = await sb.from("online_orders").select("id, order_no, total_kip, payment_slip_url, created_at, payment_bank_name, slip_check").eq("id", orderId).maybeSingle();
    if (oe || !o) return reply({ ok: false, error: "order not found" }, 404);

    const res: Record<string, unknown> = { checked_at: new Date().toISOString(), verdict: "unknown", reasons: [] as string[] };
    const reasons = res.reasons as string[];
    const save = async () => { await sb.from("online_orders").update({ slip_check: res }).eq("id", orderId); return reply({ ok: true, slip_check: res }); };

    const url = String(o.payment_slip_url || "");
    if (!url) { reasons.push("ບໍ່ມີຮູບສະລິບ"); res.verdict = "fail"; return await save(); }
    if (!url.startsWith(PREFIX)) { reasons.push("ກວດອັດຕະໂນມັດບໍ່ໄດ້ (ລິ້ງຮູບບໍ່ແມ່ນຂອງລະບົບ) — ກວດດ້ວຍຕາ"); return await save(); }

    const isLdb = /ldb|ພັດທະນາລາວ/i.test(String(o.payment_bank_name || ""));
    if (body.recheck && o.slip_check && o.slip_check.ocr && !isLdb) {
      await verifyByOnepay(o, orderId, res, reasons, true);
      return await save();
    }

    // v13: OnePay Shop first (every non-LDB slip). pass / fail from OnePay is final.
    const opSnap: { res: Record<string, unknown> | null; reasons: string[] } = { res: null, reasons: [] };
    if (!isLdb) {
      await verifyByOnepay(o, orderId, res, reasons, false);
      if (res.verdict === "pass" || res.verdict === "fail") return await save();
      opSnap.res = { ...res }; opSnap.reasons = [...reasons];
      // OnePay could not decide -> second opinion from the slip QR / BCEL. Start that path clean (OnePay result is kept in opSnap).
      for (const k of ["waiting_sync", "not_in_onepay", "sync_last_data_at"]) delete res[k];
      reasons.length = 0; res.verdict = "unknown";
    }
    // Give the OnePay result back when the second opinion is not possible (no QR / not OneProof / BCEL unreachable).
    const keepOnepay = () => {
      for (const k of Object.keys(res)) delete res[k];
      Object.assign(res, opSnap.res || {}); res.reasons = reasons;
      reasons.length = 0; reasons.push(...opSnap.reasons);
      if (reasons.length === 0) reasons.push("ກວດບໍ່ໄດ້ — ກວດດ້ວຍຕາ");
    };

    let qr: string | null = null;
    try { qr = await decodeQr(url); } catch (e) {
      if (!isLdb) { keepOnepay(); return await save(); }
      reasons.push("ໂຫຼດຮູບສະລິບບໍ່ໄດ້ — ກວດດ້ວຍຕາ"); return await save();
    }
    if (!qr) {
      if (!isLdb) { keepOnepay(); return await save(); }
      reasons.push("ບໍ່ພົບ QR ໃນສະລິບ (ບໍ່ແມ່ນສະລິບ BCEL OnePay ຫຼື ຮູບບໍ່ຊັດ) — ກວດດ້ວຍຕາ"); return await save();
    }
    const top = tlv(qr); const m33 = top["33"] ? tlv(top["33"]) : {};
    const ticket = (m33["03"] || "").replace(/\s+/g, ""); const fccref = (m33["04"] || "").replace(/\s+/g, "");
    if (m33["01"] !== "ONEPROOF" && isLdb) {
      reasons.push(`ສະລິບ LDB — ກວດດ້ວຍຕາ: ຊ່ອງ "ເນື້ອໃນ" ຕ້ອງມີ ${o.order_no} ແລະ ຍອດ ${Math.round(Number(o.total_kip || 0)).toLocaleString("en-US")} ກີບ ກົງກັບບັນຊີຮ້ານ`);
      const ldbRef = /^[A-Za-z0-9]{8,40}$/.test(qr.trim()) ? qr.trim().toUpperCase() : "";
      if (ldbRef) {
        res.ldb_ref = ldbRef;
        const { data: d1 } = await sb.from("online_orders").select("order_no").neq("id", orderId).neq("status", "cancelled").lt("created_at", String(o.created_at)).contains("slip_check", { ldb_ref: ldbRef }).order("created_at", { ascending: true }).limit(1);
        const { data: d2 } = await sb.from("live_cf_orders").select("order_no").eq("slip_ref", ldbRef).neq("status", "cancelled").limit(1);
        const dupL = (d1 && d1[0]?.order_no) || (d2 && d2[0]?.order_no) || null;
        if (dupL) { res.verdict = "fail"; res.duplicate_of = dupL; reasons.unshift(`🚨 ສະລິບ LDB ນີ້ຖືກໃຊ້ແລ້ວກັບອໍເດີ ${dupL}`); }
        const mm = /^FQR(\d{2})(\d{3})/.exec(ldbRef);
        if (mm) {
          const refDay = Date.UTC(2000 + Number(mm[1]), 0, 1) + (Number(mm[2]) - 1) * 86400000;
          const cd = new Date(new Date(String(o.created_at)).getTime() + 7 * 3600 * 1000);
          const createdDay = Date.UTC(cd.getUTCFullYear(), cd.getUTCMonth(), cd.getUTCDate());
          const diff = Math.round((createdDay - refDay) / 86400000);
          if (diff > 1) reasons.push(`⚠️ ສະລິບ LDB ມີວັນທີເກົ່າກວ່າວັນສັ່ງຊື້ ${diff} ມື້ — ອາດເປັນສະລິບເກົ່າ`);
        }
      }
      return await save();
    }
    if (m33["01"] !== "ONEPROOF" || !ticket || !fccref) {
      if (!isLdb) { keepOnepay(); return await save(); }
      reasons.push("QR ບໍ່ແມ່ນ OneProof ຂອງ BCEL — ກວດດ້ວຍຕາ"); return await save();
    }
    const slipRef = String(m33["05"] || top["05"] || "").trim();
    if (slipRef) res.slip_ref = slipRef;

    let rec: any = null; let unreachable = false;
    try {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 8000);
      const r = await fetch(`https://bcel.la:8083/onesure.php?fccref=${encodeURIComponent(fccref)}&ticket=${encodeURIComponent(ticket)}`, { headers: { "User-Agent": "Dart/2.10 (dart:io)" }, signal: ctl.signal });
      clearTimeout(to);
      if (r.ok) rec = await r.json().catch(() => null); else unreachable = true;
    } catch { unreachable = true; }
    if (unreachable || !rec) {
      if (!isLdb) { keepOnepay(); return await save(); }
      reasons.push("ຕິດຕໍ່ BCEL ບໍ່ໄດ້ຕອນນີ້ — ກວດດ້ວຍຕາ ຫຼື ກົດກວດໃໝ່"); return await save();
    }
    if (Number(rec.result) !== 0 || rec.amount == null) {
      res.verdict = "fail"; reasons.push("🚨 BCEL ບໍ່ພົບການໂອນນີ້ — ສົງໄສສະລິບປອມ"); return await save();
    }
    if (String(rec.ticket || "").replace(/\s+/g, "") !== ticket) {
      res.verdict = "fail"; reasons.push("🚨 ຂໍ້ມູນ BCEL ບໍ່ກົງກັບສະລິບ — ສົງໄສສະລິບປອມ"); return await save();
    }

    const txIso = rec.txtime ? String(rec.txtime).trim().replace(" ", "T") + "+07:00" : null;
    const amount = Number(rec.amount); const ccy = String(rec.ccy || "");
    res.bcel = { txtime_iso: txIso, amount, ccy, source_name: String(rec.sourcename || "").trim(), source_account: String(rec.sourceaccount || "").trim(),
      destination_name: String(rec.destinationname || "").trim(), destination_account: String(rec.destinationaccount || "").trim(), ticket };
    res.ticket = ticket;
    let bad = false; let warn = false; let abandonedOk = false;

    const total = Number(o.total_kip || 0);
    if (ccy && ccy.toUpperCase() !== "LAK") { warn = true; reasons.push(`⚠️ ສະກຸນເງິນໃນສະລິບແມ່ນ ${ccy} ບໍ່ແມ່ນກີບ — ກວດດ້ວຍຕາ`); }
    else if (Math.round(amount) !== Math.round(total)) { bad = true; reasons.push(`🚨 ຍອດໂອນ ${Math.round(amount).toLocaleString("en-US")} ບໍ່ກົງກັບຍອດອໍເດີ ${Math.round(total).toLocaleString("en-US")} ກີບ`); }
    const { data: banks } = await sb.from("payment_banks").select("bank_name, account_name").eq("is_active", true);
    const wanted = new Set<string>();
    for (const b of banks || []) if (/bcel/i.test(String(b.bank_name))) latinWords(String(b.account_name)).forEach((w) => wanted.add(w));
    const destWords = new Set(latinWords(String(rec.destinationname || "")));
    if (wanted.size && ![...wanted].some((w) => destWords.has(w))) { bad = true; reasons.push("🚨 ໂອນເຂົ້າບັນຊີທີ່ບໍ່ແມ່ນຂອງຮ້ານ"); }

    const refIsOrderNo = /^L[0-9]{5,}$/i.test(slipRef);
    let rv: { order_no: string; reserved_at: string; used_at: string | null } | null = null;
    if (refIsOrderNo) {
      const { data } = await sb.from("online_order_no_reservations").select("order_no, reserved_at, used_at").eq("order_no", slipRef.toUpperCase()).maybeSingle();
      rv = data as any;
    }

    if (txIso) {
      const t = new Date(txIso).getTime(); const c = new Date(String(o.created_at)).getTime();
      if (rv) {
        if (t < new Date(rv.reserved_at).getTime() - 2 * 60 * 1000) { bad = true; reasons.push(`🚨 ເວລາໂອນກ່ອນເວລາທີ່ QR ເລກ ${slipRef} ຖືກສະແດງ — ອາດເປັນສະລິບເກົ່າທີ່ເອົາມາໃຊ້ຊ້ຳ`); }
      } else if (t < c - 30 * 60 * 1000) {
        bad = true; reasons.push("🚨 ເວລາໂອນກ່ອນເວລາສ້າງອໍເດີເກີນ 30 ນາທີ — ອາດເປັນສະລິບເກົ່າທີ່ເອົາມາໃຊ້ຊ້ຳ");
      }
    }

    if (refIsOrderNo) {
      if (slipRef.toUpperCase() === String(o.order_no || "").toUpperCase()) { res.ref_match = true; }
      else {
        res.ref_match = false;
        if (rv && !rv.used_at) {
          res.ref_abandoned = true;
          const gap = new Date(String(o.created_at)).getTime() - new Date(rv.reserved_at).getTime();
          if (gap >= 0 && gap <= 3 * 3600 * 1000) { abandonedOk = true; res.ref_abandoned_ok = true; }
          else {
            warn = true;
            reasons.push(`⚠️ ເລກໃນສະລິບ ${slipRef} ເປັນເລກທີ່ຈອງໄວ້ ແຕ່ອໍເດີນັ້ນບໍ່ສຳເລັດ ແລະ ຈອງຫ່າງຈາກອໍເດີນີ້ຫຼາຍ — ກວດບັນຊີຮ້ານ ຖ້າເງິນເຂົ້າແທ້ ແລະ ຍອດກົງ ຢືນຢັນໄດ້`);
          }
        } else {
          bad = true; reasons.push(`🚨 ເລກອໍເດີໃນສະລິບແມ່ນ ${slipRef} ບໍ່ແມ່ນອໍເດີນີ້ (${o.order_no}) — ສະລິບຂອງອໍເດີອື່ນ`);
        }
      }
    }
    const { data: dups } = await sb.from("online_orders").select("order_no").neq("id", orderId).neq("status", "cancelled").lt("created_at", String(o.created_at)).contains("slip_check", { ticket }).order("created_at", { ascending: true }).limit(1);
    const { data: dupCf } = await sb.from("live_cf_orders").select("order_no").eq("slip_ref", ticket).neq("status", "cancelled").limit(1);
    const dup = (dups && dups[0]?.order_no) || (dupCf && dupCf[0]?.order_no) || null;
    if (dup) { bad = true; res.duplicate_of = dup; reasons.push(`🚨 ສະລິບນີ້ຖືກໃຊ້ແລ້ວກັບອໍເດີ ${dup}`); }

    if (bad) res.verdict = "fail";
    else if (warn) res.verdict = "unknown";
    else {
      res.verdict = "pass";
      reasons.push("BCEL ຢືນຢັນ: ຍອດກົງ, ບັນຊີຮ້ານ, ເວລາຖືກ, ບໍ່ຊ້ຳ" + (res.ref_match ? ", ເລກອໍເດີກົງ" : ""));
      if (abandonedOk) reasons.push(`ℹ️ ເລກໃນສະລິບ ${slipRef} ແມ່ນເລກທີ່ລູກຄ້າຈອງໄວ້ກ່ອນ (ອໍເດີນັ້ນບໍ່ສຳເລັດ ລູກຄ້າສັ່ງໃໝ່) — ເງິນເຂົ້າແທ້ ຍອດກົງ`);
    }
    return await save();
  } catch (e) {
    return reply({ ok: false, error: String((e as Error).message || e) }, 400);
  }
});
