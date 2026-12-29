// Supabase Edge Function: match-courier-bills (v41)
//
// v41 FEATURE (Tar 2026-12-29, bill VTE88618360111: OCR read the printed label number "T110628" but
// the real label was T110528 -- one digit read wrong, 5 vs 6): until now the one-digit OCR-confusion
// repair (fuzzyOrderIdCandidates) only ran for plain numeric guesses against crm_purchases, never for
// letter-prefixed T/L label numbers, and the phone-only tier gave up because the same customer phone
// sits on several labels inside 45 days -- so the bill stayed "ບໍ່ພົບ" and staff had to send it by
// hand. New tier right after the CRM fuzzy repair, ONLY when nothing matched yet: take the guess
// "T"/"L" + digits, build every one-digit confusion of the digits (same pairs as above), keep the
// recent same-courier labels whose number is in that set AND whose recipient phone (last 8 digits)
// equals the bill's phone AND whose created_at is at most 1 day after / 14 days before the bill's
// deposit_at (same window as pickClosestByDate). Accept only when exactly ONE label is left and no
// OTHER page is already matched to that label (so a second parcel of a repeat customer can never be
// attached to a label that already has its bill). Result: match_method "destination_ref_fuzzy" (the
// app already shows that method in amber with the "ແກ້ໄຂອັດຕະໂນມັດ" tooltip, so no index.html change),
// match_confidence "high", order_id_guess = the real label number. Everything else is unchanged.
// Rollback: previous source (v40 text, Supabase version 54) is docs/edge-functions/match-courier-bills/index.v40-rollback.ts.
//
// v40 FIX (Tar 2026-09-27, "ອໍເດີນີ້ L00036 ... ຖືກໄປຈັບຄູ່ກັບແພັນເຄັກ" + "t104423 ລະຫັດອໍເດີ ເບີໂທ
// ລູກຄ້າ ກະຖືກ ແຕ່ເປັນຫຍັງຄືຍັງເປັນ low"): two separate issues found together.
// (1) HAL order L00036: no "ຕຸກ" note on this bill, so extractOrderIdGuess fell through to the
// unanchored (\d{5})\D{0,3}(\d{8}) fallback, which matched the RECIPIENT'S OWN LABEL CODE
// ("L00036", a HAL-assigned pickup code, not an order reference) plus the phone number sitting
// next to it -- producing a fake numeric guess "00036" that a live Pancake API lookup then
// resolved to a real but totally unrelated order (#36), wrongly matching this bill to that
// customer. A label code is always a letter immediately followed by digits, so the fix adds a
// negative lookbehind excluding any 5-digit run directly preceded by a letter -- a real
// handwritten/order-note digit run never has a letter glued to its left, only a label code does.
// (2) Anousith order T104423: OCR of the "ເຖິງ: T104423" destination field sometimes renders the
// "T" as the Lao vowel character "ໄ" (e.g. "ເຖິງ: ໄ104423") instead of Latin T/t -- not in the
// accepted prefix set (ເ, [, T, t, L, l), and since it isn't whitespace either, it blocked the
// whole ເຖິງ-anchored regex from matching at all, leaving order_id_guess null even though the
// customer phone right below it (ຈາກ: ... ໂທ: 93335727) was extracted correctly by the separate
// mergedPhoneMatch logic. Fixed by adding "ໄ" to the accepted prefix character class in all three
// ອານຸສິດ-branch patterns (letterPrefixFor already maps any non-L/l prefix to "T", so no other
// change needed).
//
// v39 FIX (found while verifying v38, 2026-09-27): after processing, this function only re-reads
// pages that are unmatched or low/medium confidence (the .or(...) filter a few lines down), then
// wrote matched_count/unmatched_count on courier_bill_import_batches using only THOSE processed
// pages' counts -- silently dropping every already-high-confidence page from the batch's own
// stored totals whenever the function is invoked a second time on a batch (e.g. re-running
// matching after a fix, like the v38 verification just did: batch cbb_1790499652881ghwov has 7
// pages total but only the 2 low-confidence ones got reprocessed, so matched_count got overwritten
// from 7 down to 2). Fixed by recomputing matched_count/unmatched_count from ALL pages in the
// batch (a fresh count query) right before the final update, instead of from the processed subset.
//
// v38 FIX (Tar 2026-09-27, "ບິນທີ່ເປັນ ໂລ ເດ ຍ້ອນຫຍັງ" -- 3 of that day's 4 "low" bills, all HAL):
// full note is at extractOrderIdGuess's own v38 comment below. Short version: the generic
// unanchored (\d{5})\D{0,3}(\d{8}) fallback in extractOrderIdGuess could match the courier's own
// printed tracking number instead of Tar's real "ຕຸກ NNNNN" reference note, producing a false
// order-id guess that happened to hit an unrelated real order (caught by confidenceForRefMatch
// downgrading the amount mismatch to "low" -- the safety net worked, but the guess itself was
// wrong). Fixed by trying an explicit "ຕຸກ"-anchored pattern first.
//
// v37 FIX (Tar 2026-09-27, "ບິນຮຸ່ງອາລຸນຄືຍັງເປັນ ມີດ້ຽມຫຼາຍແທ້" -- 19/30 of that day's HAL bills
// showing "medium"): v36's labelCourierMismatch check (`labelHit.courier_name !== courierName`)
// compared shipping_labels.courier_name against courier_bill_import_batches.courier_name using
// exact string equality -- but HAL's own labels are split across TWO spellings in shipping_labels:
// "HAL" (2434 rows, the majority -- an English abbreviation, probably typed that way when the
// label was created) and "ຮຸ່ງອາລຸນ" (723 rows, the Lao name courier_bill_import_batches always
// uses). So almost every order-id-guess match against a "HAL"-spelled label got wrongly flagged as
// a courier mismatch and downgraded to "medium", even though it's the exact same courier under a
// different spelling -- confirmed live: pk73171/pk73210/pk73201/pk73233/pk73165/... all have
// courier_name="HAL" in shipping_labels. Worse, the SAME exact-string filter was also used to
// build the `candidates` pool for Tier-2 phone/amount matching (.eq("courier_name", courierName))
// and the `otherCourierCandidates` fallback pool (.neq(...)) -- so for a HAL batch, all 2434
// "HAL"-spelled labels were silently excluded from Tier-2 matching entirely (courierName is always
// the Lao "ຮຸ່ງອາລຸນ"), AND were wrongly included in the "other courier" last-resort pool as if they
// belonged to some different courier. Fixed with a small alias-aware courier-name comparison
// (isSameCourier/courierAliases, currently just HAL<->ຮຸ່ງອາລຸນ) used in all three places: the
// label-courier-mismatch flag, and a single combined labels query bucketed in code into
// candidates/otherCourierCandidates instead of two separate .eq()/.neq() queries (avoids the same
// spelling gap recurring anywhere a courier_name filter gets added later).
//
// v36 FIX+FEATURE (Tar 2026-09-27, bill 8262697145557 -> T104333): the label T104333 was saved
// with courier_name="ຮຸ່ງອາລຸນ" (a data-entry slip when the label was created) while this bill's
// batch is courier_name="ອານຸສິດ", and every shipping_labels lookup in this function was filtered
// by .eq("courier_name", courierName), so the label was invisible to matching no matter how clean
// the OCR read was. Two changes: (1) the exact label_number lookup (byLabelNumber) no longer
// filters by courier_name -- label_number is a unique key, so an exact hit is trusted regardless
// of which courier the label itself says, but match_confidence is downgraded to "medium" (method
// suffixed "_courier_mismatch") whenever the label's own courier_name disagrees with the batch's;
// (2) a new last-resort Tier-2 fallback tries a unique phone match against every OTHER courier's
// shipping_labels (otherCourierCandidates) only when nothing matched within the batch's own
// courier -- also capped at "medium", method "phone_only_courier_mismatch", never auto-selected
// for sending. Both changes only ADD matches that used to be silently dropped.
//
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const PANCAKE_BASE = "https://pos.pages.fm/api/v1";

// v37: known alternate spellings for the same real-world courier, seen in shipping_labels.
// courier_bill_import_batches/pages always use the Lao name on the left; shipping_labels can hold
// either. Add more entries here if another courier turns up a second spelling later.
const COURIER_NAME_ALIAS_GROUPS = [
  ["ຮຸ່ງອາລຸນ", "HAL"],
];
function courierAliases(name) {
  const group = COURIER_NAME_ALIAS_GROUPS.find((g) => g.includes(name));
  return group || [name];
}
function isSameCourier(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return courierAliases(a).includes(b);
}

function last8(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (digits.length === 0) return null;
  return digits.length >= 8 ? digits.slice(-8) : digits;
}

function json(body, status) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

async function fetchPancakeOrderLive(orderId, apiKey, shopId) {
  try {
    const url = `${PANCAKE_BASE}/shops/${shopId}/orders/${orderId}?api_key=${apiKey}`;
    const res = await fetch(url);
    const data = await res.json();
    if (!data.success || !data.data) return null;
    return {
      id: String(data.data.id),
      customer_name: data.data.customer_name ?? (data.data.customer ? data.data.customer.name : null),
      customer_phone: data.data.customer_phone ?? (data.data.customer ? data.data.customer.phone_number : null),
      amount: data.data.money_to_collect ?? data.data.cod ?? data.data.total_price ?? null,
    };
  } catch (_e) { return null; }
}

function confidenceForRefMatch(matchedAmount, pageTotalAmount, pageCodAmount) {
  if (matchedAmount == null) return "medium";
  const amt = Number(matchedAmount);
  if (pageTotalAmount != null && amt === Number(pageTotalAmount)) return "high";
  if (pageCodAmount != null && amt === Number(pageCodAmount)) return "high";
  if (pageTotalAmount == null && pageCodAmount == null) return "medium";
  return "low";
}

function pickClosestByDate(list, pageDepositAt, dateField) {
  if (!pageDepositAt) return null;
  const depositMs = new Date(pageDepositAt).getTime();
  if (isNaN(depositMs)) return null;
  const withinWindow = list.filter((c) => {
    const t = new Date(c[dateField]).getTime();
    if (isNaN(t)) return false;
    const diffDays = (depositMs - t) / (1000 * 60 * 60 * 24);
    return diffDays >= -1 && diffDays <= 14;
  });
  return withinWindow.length === 1 ? withinWindow[0] : null;
}

function letterPrefixFor(ch) {
  if (!ch) return "";
  if (ch === "L" || ch === "l") return "L";
  return "T";
}

function extractOrderIdGuess(rawText, courierName) {
  const text = rawText || "";
  if (courierName === "ຮຸ່ງອາລຸນ") {
    // v38 FIX (Tar 2026-09-27, "ບິນທີ່ເປັນ ໂລ ເດ ຍ້ອນຫຍັງ"): the generic (\d{5})\D{0,3}(\d{8})
    // fallback below is unanchored -- it matches the FIRST place in the whole OCR text where a
    // 5-digit run sits next to an 8-digit run, with no requirement that it actually be Tar's own
    // "ຕຸກ NNNNN" order-reference note. Confirmed live on 3 of today's "low" bills: the printed
    // courier tracking number itself (ເລກພັດສະດູ, e.g. "1660425993565") OCR's as one unbroken
    // 13-digit run, and that generic pattern happily splits it 5+8 ("16604"+"25993565") and
    // returns "16604" as the guess -- BEFORE the scan ever reaches the real "ຕຸກ 73217\n52906969
    // 95135630" note further down, since regex.exec always returns the leftmost match. That fake
    // 5-digit guess then coincidentally matched a real (but totally unrelated) old crm_purchases
    // order id, and only got caught because its amount didn't match this bill's OCR'd total --
    // confidenceForRefMatch downgrading it to "low" is exactly why Tar noticed instead of it being
    // silently sent as a wrong order. Fixed at the source instead of just living with "low": try
    // an explicit "ຕຸກ" + digits pattern FIRST, since that word is Tar's own staff-written marker
    // for the real order reference and doesn't appear anywhere else on the bill. Falls through to
    // the older unanchored patterns unchanged when no "ຕຸກ" note is present at all (a bill that
    // genuinely lacks the note still can't be resolved automatically -- that's a data gap, not a
    // regex bug, and still correctly lands on "low" for Tar to check by hand).
    let m = /ຕຸກ\s*(\d{4,6})\b/.exec(text);
    if (m) return m[1];
    m = /\b[Tt](\d{6})\b/.exec(text);
    if (m) return "T" + m[1];
    m = /\b(ເ|\[)(\d{6})\b/.exec(text);
    if (m) return "T" + m[2];
    m = /\b1(\d{6})\b/.exec(text);
    if (m) return "1" + m[1];
    // v40: negative lookbehind -- a 5-digit run directly preceded by a letter is a label/recipient
    // code (e.g. "L00036"), never a handwritten order-reference digit run, so it's excluded here.
    m = /(?<![A-Za-z])(\d{5})\D{0,3}(\d{8})\b/.exec(text);
    if (m) return m[1];
    m = /\b(\d{13})\b/.exec(text);
    if (m) return m[1].slice(0, 5);
    return null;
  }
  let m = /ID\s*[:：]?\s*363309.{0,18}?([TtLlໄ])?(\d{3,7})\b/.exec(text);
  if (m) return letterPrefixFor(m[1]) + m[2];
  m = /ເຖິງ\s*[:：]?\s*(ເ|\[|ໄ|[TtLl])?\s*(\d{3,7})/.exec(text);
  if (m) return letterPrefixFor(m[1]) + m[2];
  m = /[:：]\s*(ເ|\[|ໄ|[TtLl])?(\d{3,7})\s*\n\s*ຈາກ\s*[:：]/.exec(text);
  if (m) return letterPrefixFor(m[1]) + m[2];
  return null;
}

function stripCodeWhitespace(s) {
  return String(s || "").replace(/\s+/g, "").toUpperCase();
}

const OCR_DIGIT_CONFUSION_PAIRS = [["0","8"],["1","7"],["3","8"],["5","6"],["6","7"],["4","9"],["2","7"],["2","3"]];
function digitConfusionsFor(d) {
  const out = [];
  for (const [a, b] of OCR_DIGIT_CONFUSION_PAIRS) {
    if (d === a) out.push(b);
    if (d === b) out.push(a);
  }
  return out;
}
function fuzzyOrderIdCandidates(guess) {
  const seen = new Set();
  for (let i = 0; i < guess.length; i++) {
    for (const alt of digitConfusionsFor(guess[i])) {
      seen.add(guess.slice(0, i) + alt + guess.slice(i + 1));
    }
  }
  seen.delete(guess);
  return Array.from(seen);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const PANCAKE_API_KEY = Deno.env.get("PANCAKE_API_KEY");
    const PANCAKE_SHOP_ID = Deno.env.get("PANCAKE_SHOP_ID");
    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const body = await req.json().catch(() => ({}));
    const batchId = body.batch_id;
    if (!batchId) return json({ error: "missing batch_id" }, 400);

    const { data: batchRow, error: batchErr } = await sb
      .from("courier_bill_import_batches")
      .select("courier_name")
      .eq("id", batchId)
      .maybeSingle();
    if (batchErr) return json({ error: batchErr.message }, 500);
    const courierName = (batchRow && batchRow.courier_name) || "ອານຸສິດ";

    const { data: pages, error: pagesErr } = await sb
      .from("courier_bill_import_pages")
      .select("id, extracted_phone, cod_amount, total_amount, raw_page_text, deposit_at, excel_order_id")
      .eq("batch_id", batchId)
      .or("and(matched_shipping_label_id.is.null,matched_crm_purchase_id.is.null),match_confidence.eq.low,match_confidence.eq.medium");
    if (pagesErr) return json({ error: pagesErr.message }, 500);

    const pageGuesses = (pages || []).map((page) => ({
      page,
      orderIdGuess: page.excel_order_id || extractOrderIdGuess(page.raw_page_text, courierName),
      isExcelVerified: !!page.excel_order_id,
    }));
    const labelLookupKeys = new Set();
    for (const { orderIdGuess } of pageGuesses) {
      if (!orderIdGuess) continue;
      const guessNorm = stripCodeWhitespace(orderIdGuess);
      labelLookupKeys.add(guessNorm);
      if (/^\d+$/.test(orderIdGuess)) {
        labelLookupKeys.add("T" + guessNorm);
        if (guessNorm.length === 7 && guessNorm[0] === "1") labelLookupKeys.add("T" + guessNorm.slice(1));
        if (guessNorm.length === 6 && guessNorm[0] === "1") labelLookupKeys.add("L" + guessNorm.slice(1));
      }
    }
    let byLabelNumber = new Map();
    if (labelLookupKeys.size > 0) {
      // v36: dropped the courier_name filter here -- label_number is a unique key, so an exact hit
      // is trusted regardless of courier; fetch courier_name too so a mismatch can be flagged below.
      const { data: labelHits, error: labelErr } = await sb
        .from("shipping_labels")
        .select("id, label_number, cod_amount, recipient_phone, courier_name")
        .in("label_number", Array.from(labelLookupKeys));
      if (labelErr) return json({ error: labelErr.message }, 500);
      byLabelNumber = new Map((labelHits || []).map((c) => [stripCodeWhitespace(c.label_number), c]));
    }

    const sinceIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    // v37: ONE query for every recent label, regardless of courier_name spelling, then bucketed in
    // code via isSameCourier -- replaces the old two separate .eq()/.neq() queries, which silently
    // dropped "HAL"-spelled labels from `candidates` and wrongly dumped them into
    // `otherCourierCandidates` for a "ຮຸ່ງອາລຸນ" batch (see the v37 changelog note above).
    const { data: allRecentLabels, error: candErr } = await sb
      .from("shipping_labels")
      .select("id, label_number, recipient_phone, cod_amount, recipient_name, source, wa_conversation_id, created_at, courier_name")
      .gte("created_at", sinceIso)
      .order("created_at", { ascending: false });
    if (candErr) return json({ error: candErr.message }, 500);
    const candidates = (allRecentLabels || []).filter((c) => isSameCourier(c.courier_name, courierName));
    const otherCourierCandidates = (allRecentLabels || []).filter((c) => !isSameCourier(c.courier_name, courierName));

    const crmSinceIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const { data: crmCandidates, error: crmErr } = await sb
      .from("crm_purchases")
      .select("id, customer_name, customer_phone, amount, order_date")
      .gte("order_date", crmSinceIso)
      .order("order_date", { ascending: false });
    if (crmErr) return json({ error: crmErr.message }, 500);
    const crmById = new Map((crmCandidates || []).map((c) => [String(c.id), c]));

    const results = [];
    let matchedCount = 0;
    let unmatchedCount = 0;

    for (const { page, orderIdGuess, isExcelVerified } of pageGuesses) {
      const patch = { matched_shipping_label_id: null, match_method: null, match_confidence: null, order_id_guess: null };
      const pageAmount = page.cod_amount != null ? Number(page.cod_amount) : null;
      const pageTotalAmount = page.total_amount != null ? Number(page.total_amount) : null;

      patch.order_id_guess = orderIdGuess;
      if (orderIdGuess) {
        const guessNorm = stripCodeWhitespace(orderIdGuess);
        const isNumericGuess = /^\d+$/.test(orderIdGuess);
        const guessStartsWithMisreadDigit = isNumericGuess && guessNorm[0] === "1" && (guessNorm.length === 6 || guessNorm.length === 7);
        let labelHit = byLabelNumber.get(guessNorm) ||
          (isNumericGuess && !guessStartsWithMisreadDigit ? byLabelNumber.get("T" + guessNorm) : null);
        let crmResolved = false;

        if (!labelHit && isNumericGuess) {
          const crmHit = crmById.get(orderIdGuess);
          if (crmHit) {
            patch.matched_crm_purchase_id = crmHit.id;
            patch.matched_customer_name = crmHit.customer_name;
            patch.matched_customer_phone = crmHit.customer_phone;
            patch.matched_order_date = crmHit.order_date;
            patch.match_method = isExcelVerified ? "excel_verified" : "destination_ref_exact";
            patch.match_confidence = isExcelVerified ? "high" : confidenceForRefMatch(crmHit.amount, pageTotalAmount, pageAmount);
            crmResolved = true;
          } else if (PANCAKE_API_KEY && PANCAKE_SHOP_ID) {
            const live = await fetchPancakeOrderLive(orderIdGuess, PANCAKE_API_KEY, PANCAKE_SHOP_ID);
            if (live) {
              patch.matched_crm_purchase_id = live.id;
              patch.matched_customer_name = live.customer_name;
              patch.matched_customer_phone = live.customer_phone;
              patch.matched_order_date = new Date().toISOString();
              patch.match_method = "destination_ref_live";
              patch.match_confidence = confidenceForRefMatch(live.amount, pageTotalAmount, pageAmount);
              crmResolved = true;
            }
          }
        }

        if (!labelHit && !crmResolved && guessStartsWithMisreadDigit) {
          const misreadCandidates = [];
          const naiveTHit = byLabelNumber.get("T" + guessNorm);
          if (naiveTHit) misreadCandidates.push(naiveTHit);
          if (guessNorm.length === 7) {
            const correctedTHit = byLabelNumber.get("T" + guessNorm.slice(1));
            if (correctedTHit) misreadCandidates.push(correctedTHit);
          }
          if (guessNorm.length === 6) {
            const correctedLHit = byLabelNumber.get("L" + guessNorm.slice(1));
            if (correctedLHit) misreadCandidates.push(correctedLHit);
          }
          const uniqueCandidates = Array.from(new Map(misreadCandidates.map((c) => [c.id, c])).values());

          if (uniqueCandidates.length === 1) {
            labelHit = uniqueCandidates[0];
          } else if (uniqueCandidates.length > 1) {
            const pagePhoneLast8ForTiebreak = last8(page.extracted_phone);
            const phoneConfirmed = uniqueCandidates.filter(
              (c) => pagePhoneLast8ForTiebreak && last8(c.recipient_phone) === pagePhoneLast8ForTiebreak
            );
            if (phoneConfirmed.length === 1) {
              labelHit = phoneConfirmed[0];
            } else {
              const amountConfirmed = uniqueCandidates.filter((c) => {
                const amt = c.cod_amount != null ? Number(c.cod_amount) : null;
                return amt != null && ((pageAmount != null && amt === pageAmount) || (pageTotalAmount != null && amt === pageTotalAmount));
              });
              if (amountConfirmed.length === 1) labelHit = amountConfirmed[0];
            }
          }
        }

        if (labelHit) {
          patch.matched_shipping_label_id = labelHit.id;
          const labelCourierMismatch = labelHit.courier_name && !isSameCourier(labelHit.courier_name, courierName);
          patch.match_method = labelCourierMismatch ? "destination_ref_label_courier_mismatch" : "destination_ref_label";
          patch.match_confidence = "high";
          patch.order_id_guess = labelHit.label_number;
          if (labelCourierMismatch) patch.match_confidence = "medium";
        }
      }

      if (!patch.matched_crm_purchase_id && !patch.matched_shipping_label_id && orderIdGuess && /^\d+$/.test(orderIdGuess)) {
        const confirmedFuzzy = [];
        for (const guess of fuzzyOrderIdCandidates(orderIdGuess)) {
          const hit = crmById.get(guess);
          if (hit && confidenceForRefMatch(hit.amount, pageTotalAmount, pageAmount) === "high") confirmedFuzzy.push(hit);
        }
        if (confirmedFuzzy.length === 1) {
          const hit = confirmedFuzzy[0];
          patch.matched_crm_purchase_id = hit.id;
          patch.matched_customer_name = hit.customer_name;
          patch.matched_customer_phone = hit.customer_phone;
          patch.matched_order_date = hit.order_date;
          patch.match_method = "destination_ref_fuzzy";
          patch.match_confidence = "high";
          patch.order_id_guess = String(hit.id);
        }
      }

      // v41: one-digit OCR repair for letter-prefixed label numbers (T110628 -> T110528), phone-confirmed.
      if (!patch.matched_crm_purchase_id && !patch.matched_shipping_label_id && orderIdGuess) {
        const gNorm = stripCodeWhitespace(orderIdGuess);
        const gm = /^([TL])(\d{5,7})$/.exec(gNorm);
        const phone8 = last8(page.extracted_phone);
        if (gm && phone8 && phone8.length === 8) {
          const wanted = new Set(fuzzyOrderIdCandidates(gm[2]).map((d) => gm[1] + d));
          const depositMs = page.deposit_at ? new Date(page.deposit_at).getTime() : NaN;
          const hits = (candidates || []).filter((c) => {
            if (!wanted.has(stripCodeWhitespace(c.label_number))) return false;
            if (last8(c.recipient_phone) !== phone8) return false;
            if (!isNaN(depositMs)) {
              const t = new Date(c.created_at).getTime();
              if (isNaN(t)) return false;
              const diffDays = (depositMs - t) / (1000 * 60 * 60 * 24);
              if (diffDays < -1 || diffDays > 14) return false;
            }
            return true;
          });
          if (hits.length === 1) {
            const { data: taken } = await sb
              .from("courier_bill_import_pages")
              .select("id")
              .eq("matched_shipping_label_id", hits[0].id)
              .neq("id", page.id)
              .limit(1);
            if (!taken || taken.length === 0) {
              patch.matched_shipping_label_id = hits[0].id;
              patch.match_method = "destination_ref_fuzzy";
              patch.match_confidence = "high";
              patch.order_id_guess = hits[0].label_number;
            }
          }
        }
      }

      const hadRefMatch = !!(patch.matched_crm_purchase_id || patch.matched_shipping_label_id);
      const hadLowRefMatch = hadRefMatch && patch.match_confidence === "low";
      const priorRefMatch = hadLowRefMatch ? { ...patch } : null;

      const amountMatches = (candidateAmount) => {
        if (candidateAmount == null) return false;
        const amt = Number(candidateAmount);
        return (pageAmount != null && amt === pageAmount) || (pageTotalAmount != null && amt === pageTotalAmount);
      };

      if (!hadRefMatch || hadLowRefMatch) {
        const pagePhoneLast8 = last8(page.extracted_phone);

        const sameAmount = (candidates || []).filter((c) => amountMatches(c.cod_amount));
        const samePhone = (candidates || []).filter((c) => pagePhoneLast8 && last8(c.recipient_phone) === pagePhoneLast8);
        const both = sameAmount.filter((c) => pagePhoneLast8 && last8(c.recipient_phone) === pagePhoneLast8);

        let matched = null;
        let tier2Method = null;
        let tier2Confidence = null;
        if (both.length === 1) { matched = both[0]; tier2Method = "phone_and_cod"; tier2Confidence = "high"; }
        else if (both.length > 1) {
          const narrowed = pickClosestByDate(both, page.deposit_at, "created_at");
          if (narrowed) { matched = narrowed; tier2Method = "phone_and_cod_date"; tier2Confidence = "high"; }
          else { tier2Method = "phone_and_cod"; tier2Confidence = "low"; }
        }
        else if (samePhone.length === 1) { matched = samePhone[0]; tier2Method = "phone_only"; tier2Confidence = "high"; }
        else if (sameAmount.length === 1 && pagePhoneLast8) { matched = sameAmount[0]; tier2Method = "cod_only"; tier2Confidence = "low"; }

        let crmMatched = null;
        let tier2bMethod = null;
        if (!matched) {
          const crmSameAmount = (crmCandidates || []).filter((c) => amountMatches(c.amount));
          const crmSamePhone = (crmCandidates || []).filter((c) => pagePhoneLast8 && last8(c.customer_phone) === pagePhoneLast8);
          const crmBoth = crmSameAmount.filter((c) => pagePhoneLast8 && last8(c.customer_phone) === pagePhoneLast8);
          if (crmBoth.length === 1) { crmMatched = crmBoth[0]; tier2bMethod = "crm_phone_and_amount"; tier2Confidence = "high"; }
          else if (crmBoth.length > 1) {
            const narrowed = pickClosestByDate(crmBoth, page.deposit_at, "order_date");
            if (narrowed) { crmMatched = narrowed; tier2bMethod = "crm_phone_and_amount_date"; tier2Confidence = "high"; }
            else { tier2bMethod = "crm_phone_and_amount"; tier2Confidence = "low"; }
          }
          else if (crmSamePhone.length === 1) { crmMatched = crmSamePhone[0]; tier2bMethod = "crm_phone_only"; tier2Confidence = "medium"; }
        }

        // v36: last-resort fallback -- a unique phone hit against every OTHER courier's
        // shipping_labels, only when nothing at all matched within this batch's own courier.
        // Deliberately capped at "medium" so Tar always gives it a manual glance.
        if (!matched && !crmMatched) {
          const otherSamePhone = (otherCourierCandidates || []).filter((c) => pagePhoneLast8 && last8(c.recipient_phone) === pagePhoneLast8);
          if (otherSamePhone.length === 1) {
            matched = otherSamePhone[0];
            tier2Method = "phone_only_courier_mismatch";
            tier2Confidence = "medium";
          }
        }

        if (matched && tier2Confidence === "high") {
          patch.matched_shipping_label_id = matched.id;
          patch.matched_crm_purchase_id = null;
          patch.matched_customer_name = null;
          patch.matched_customer_phone = null;
          patch.matched_order_date = null;
          patch.match_method = hadLowRefMatch ? tier2Method + "_override_low_ref" : tier2Method;
          patch.match_confidence = "high";
          patch.order_id_guess = matched.label_number;
        } else if (crmMatched && tier2Confidence === "high") {
          patch.matched_crm_purchase_id = crmMatched.id;
          patch.matched_shipping_label_id = null;
          patch.matched_customer_name = crmMatched.customer_name;
          patch.matched_customer_phone = crmMatched.customer_phone;
          patch.matched_order_date = crmMatched.order_date;
          patch.match_method = hadLowRefMatch ? tier2bMethod + "_override_low_ref" : tier2bMethod;
          patch.match_confidence = "high";
          patch.order_id_guess = String(crmMatched.id);
        } else if (hadLowRefMatch) {
          Object.assign(patch, priorRefMatch);
        } else if (!matched && !crmMatched) {
          patch.matched_shipping_label_id = null;
          if (tier2Method) { patch.match_method = tier2Method; patch.match_confidence = tier2Confidence; }
          else if (tier2bMethod) { patch.match_method = tier2bMethod; patch.match_confidence = tier2Confidence; }
        } else if (matched) {
          patch.matched_shipping_label_id = matched.id;
          patch.match_method = tier2Method;
          patch.match_confidence = tier2Confidence;
        } else if (crmMatched) {
          patch.matched_crm_purchase_id = crmMatched.id;
          patch.matched_customer_name = crmMatched.customer_name;
          patch.matched_customer_phone = crmMatched.customer_phone;
          patch.matched_order_date = crmMatched.order_date;
          patch.match_method = tier2bMethod;
          patch.match_confidence = tier2Confidence;
        }
      }

      const { error: updErr } = await sb.from("courier_bill_import_pages").update(patch).eq("id", page.id);
      if (patch.matched_shipping_label_id || patch.matched_crm_purchase_id) matchedCount++; else unmatchedCount++;

      results.push({
        page_id: page.id,
        matched_shipping_label_id: patch.matched_shipping_label_id,
        matched_crm_purchase_id: patch.matched_crm_purchase_id || null,
        matched_customer_name: patch.matched_customer_name || null,
        matched_customer_phone: patch.matched_customer_phone || null,
        matched_order_date: patch.matched_order_date || null,
        match_method: patch.match_method,
        match_confidence: patch.match_confidence,
        order_id_guess: patch.order_id_guess,
        error: updErr ? updErr.message : null,
      });
    }

    // v39: recompute from ALL pages in the batch, not just the subset reprocessed above --
    // this call may only touch a handful of low/medium pages while the batch has many more
    // already-high-confidence pages that must stay counted.
    const { data: allBatchPages, error: allBatchPagesErr } = await sb
      .from("courier_bill_import_pages")
      .select("matched_shipping_label_id, matched_crm_purchase_id")
      .eq("batch_id", batchId);
    if (allBatchPagesErr) return json({ error: allBatchPagesErr.message }, 500);
    const finalMatchedCount = (allBatchPages || []).filter((p) => p.matched_shipping_label_id || p.matched_crm_purchase_id).length;
    const finalUnmatchedCount = (allBatchPages || []).length - finalMatchedCount;

    await sb.from("courier_bill_import_batches").update({ matched_count: finalMatchedCount, unmatched_count: finalUnmatchedCount, status: "review" }).eq("id", batchId);
    return json({ processed: results.length, matched: matchedCount, unmatched: unmatchedCount, results, courier_name: courierName });
  } catch (e) {
    return json({ error: String(e && e.message ? e.message : e) }, 500);
  }
});
