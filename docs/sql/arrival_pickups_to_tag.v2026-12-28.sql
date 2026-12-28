-- arrival_pickups_to_tag  APPLIED 2026-12-28 09:10 Laos (migration arrival_pickups_skip_list_window_rollover, Tar said OK for step 1)
-- Only change vs the live function (2026-12-22): one new guard in the scan-lane branch, marked "2026-12-28".
-- Why: the courier "arrived" list is a rolling window (HAL / ຮຸ່ງອາລຸນ keeps 4 calendar days, Anousith 7). A bill that is still
-- at the branch drops out of the list around 23:50 Laos on its 4th day (HAL). 30 min later (00:30) the tagger thought "bill gone = picked up"
-- and swapped the chat tag to "ເອົາເຄື່ອງແລ້ວ". The old guard (<= 5 days) only protected Anousith.
-- Evidence: 14 orders tagged at exactly 00:30 Laos after last_seen 23:50-23:59 on day 3 (12-17, 12-18, 12-19, 12-20, 12-21, 12-23, 12-24, 12-26, 12-28), all HAL;
-- Anousith bills vanished at midnight on day 7 (17 bills) and none was tagged (guard worked).
-- New guard is courier-name free: "listed >= 3 days AND last seen 23:30-24:00 Laos" = list window rollover, not a pickup.
-- (A real pickup in that half hour is simply not tagged - fails safe.)
CREATE OR REPLACE FUNCTION public.arrival_pickups_to_tag(p_limit integer DEFAULT 10)
 RETURNS TABLE(bill_page_id text, page_id text, conv_id text, order_no text)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
  select distinct on (m.bill_page_id) m.bill_page_id, m.page_id, m.conv_id, m.order_no
    from public.pancake_arrival_msgs m
    join public.courier_bill_import_pages b on b.id = m.bill_page_id
    join public.courier_bill_arrivals a on a.bill_number in (upper(btrim(coalesce(b.courier_bill_number,''))), upper(btrim(coalesce(b.excel_bill_number,''))))
    left join public.shipping_labels sl on sl.id = b.matched_shipping_label_id
   where m.status = 'sent' and m.picked_tagged_at is null and coalesce(m.conv_id,'') <> ''
     and (auth.role() = 'service_role' or public.ms_ok())
     and a.first_seen_at > now() - interval '10 days'
     and coalesce(sl.status,-1) not in (5,6,10)
     and (select max(x.last_seen_at) from public.courier_bill_arrivals x) > now() - interval '45 minutes'
     -- 2026-12-16: a bill that probably belongs to ANOTHER order must not tag this order's chat
     and not public.arrival_match_suspect(b.courier_bill_number, b.extracted_phone, b.cod_amount, sl.recipient_phone, sl.cod_amount)
     and ( coalesce(sl.status,-1) in (3,4)
           or ( -- 2026-12-22: every scan lane must have scanned this courier OK in the last 25 min, and the bill must be gone for 30 min
                -- measured against the OLDEST lane (one stalled lane used to look like 'bill gone': 20 wrong tags on 21 Dec)
                public.arrival_scan_floor(b.courier_name) > now() - interval '25 minutes'
                and a.last_seen_at < public.arrival_scan_floor(b.courier_name) - interval '30 minutes'
                and a.last_seen_at < (select max(x.last_seen_at) from public.courier_bill_arrivals x) - interval '30 minutes'
                -- 2026-12-22: the courier list stops at day 7, so an old bill vanishes without being picked up
                and ((now() at time zone 'Asia/Vientiane')::date - (a.first_seen_at at time zone 'Asia/Vientiane')::date) <= 5
                -- 2026-12-28: list WINDOW rollover (HAL keeps 4 days): listed >= 3 days and last seen 23:30-24:00 Laos = dropped off the list, NOT picked up
                and not ( ((a.last_seen_at at time zone 'Asia/Vientiane')::date - (a.first_seen_at at time zone 'Asia/Vientiane')::date) >= 3
                          and (a.last_seen_at at time zone 'Asia/Vientiane')::time >= time '23:30' )
                -- 2026-12-22: ALL numbers of this bill (courier + excel) must be gone, not only the one the join picked
                and not exists (select 1 from public.courier_bill_arrivals a3
                                 where a3.bill_number in (upper(btrim(coalesce(b.courier_bill_number,''))), upper(btrim(coalesce(b.excel_bill_number,''))))
                                   and a3.last_seen_at >= public.arrival_scan_floor(b.courier_name) - interval '30 minutes')
                and exists (select 1 from public.courier_bill_arrivals y join public.courier_bill_import_pages by2
                              on y.bill_number = upper(btrim(coalesce(by2.courier_bill_number,'')))
                             where by2.courier_name = b.courier_name
                               and y.last_seen_at >= (select max(x.last_seen_at) from public.courier_bill_arrivals x) - interval '45 minutes')
                -- 2026-12-16: another courier bill of the SAME label is still listed at the branch = not picked up yet
                and not exists (select 1 from public.courier_bill_import_pages b2
                                  join public.courier_bill_arrivals a2
                                    on a2.bill_number in (upper(btrim(coalesce(b2.courier_bill_number,''))), upper(btrim(coalesce(b2.excel_bill_number,''))))
                                 where b2.matched_shipping_label_id = b.matched_shipping_label_id
                                   and b2.id <> b.id
                                   and a2.last_seen_at >= (select max(x.last_seen_at) from public.courier_bill_arrivals x) - interval '30 minutes') ) )
   order by m.bill_page_id, m.created_at desc
   limit p_limit
$function$;

-- DONE 2026-12-28 09:12 (revert of the 3 wrong tags, dry run then live; added+removed = true for all 3): put the 3 wrong tags of 12-28 back via edge function arrival-pickup-tagger
-- (dry run first):  { "revert": true, "live": false, "extra": [
--   {"bill_page_id":"cbp_1797838849307rp24g","page_id":"wa_c.us@8562055279515","conv_id":"wa_8562055279515@c.us_8562097597184@c.us","order_no":"T109816"},
--   {"bill_page_id":"cbp_17978400351863tskj","page_id":"wa_c.us@8562055279515","conv_id":"wa_8562055279515@c.us_8562093248568@c.us","order_no":"T109811"},
--   {"bill_page_id":"cbp_1797937854265frz3s","page_id":"wa_c.us@8562055279515","conv_id":"wa_8562055279515@c.us_8562077044994@c.us","order_no":"T109895"} ] }
-- (the revert RPC arrival_wrong_picks_to_revert only finds bills that are listed AGAIN, so these need "extra").
-- Revert clears picked_tagged_at; with the new guard the tagger will NOT tag them again.
