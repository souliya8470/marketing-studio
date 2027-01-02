-- 2027-01-02 (Tar: "check both ways: when an order arrives go and look for the money; when money arrives in OnePay Shop check the waiting orders;
--   money without an online order is simply kept (customers also pay at the shop)").
-- Migration name: online_slip_autocheck_two_way
-- Uses edge function online-slip-verify v13 (OnePay Shop is the main proof). Never changes order status.
-- Calls use the PUBLIC anon key (same one that is inside index.html); the function itself uses its own service key.

create or replace function public.slip_autocheck_call(p_order_id uuid)
returns void language plpgsql security definer set search_path = public, extensions as $$
begin
  perform net.http_post(
    url := 'https://swrijpkkufarddsyqhrh.supabase.co/functions/v1/online-slip-verify',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN3cmlqcGtrdWZhcmRkc3lxaHJoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI5MDQ4ODYsImV4cCI6MjA5ODQ4MDg4Nn0.GoGsR4Z4u4UiCJ03-jZkJAgjJtjD8J4MosiBh4cpths'),
    body := jsonb_build_object('order_id', p_order_id, 'recheck', true),
    timeout_milliseconds := 90000);
exception when others then
  null;  -- never break an order insert / a money import because of a check call
end $$;

-- (1) a storefront order arrives (or its slip is attached later) -> check it now. The HTTP call is sent after COMMIT, so the function sees the final row.
create or replace function public.trg_online_order_slip_autocheck()
returns trigger language plpgsql security definer set search_path = public, extensions as $$
begin
  if new.is_test is not true
     and new.status = 'pending_review'
     and coalesce(new.payment_method, '') <> 'cod'
     and coalesce(new.payment_slip_url, '') <> ''
     and coalesce(new.notes, '') !~ '^Live CF'
     and (tg_op = 'INSERT' or coalesce(old.payment_slip_url, '') is distinct from coalesce(new.payment_slip_url, '')) then
    perform public.slip_autocheck_call(new.id);
  end if;
  return null;
exception when others then
  return null;
end $$;

drop trigger if exists online_order_slip_autocheck_trg on public.online_orders;
create trigger online_order_slip_autocheck_trg
  after insert or update of payment_slip_url on public.online_orders
  for each row execute function public.trg_online_order_slip_autocheck();

-- (2) money arrives in OnePay Shop (n8n import or staff Excel upload) -> re-check waiting online orders with the SAME amount (max 3).
--     Money with no matching online order is just kept in onepay_transactions (nothing else happens).
create or replace function public.trg_onepay_txn_slip_autocheck()
returns trigger language plpgsql security definer set search_path = public, extensions as $$
declare r record;
begin
  for r in
    select o.id from public.online_orders o
    where o.status = 'pending_review' and o.is_test is not true
      and coalesce(o.payment_method, '') <> 'cod'
      and coalesce(o.payment_slip_url, '') <> ''
      and coalesce(o.notes, '') !~ '^Live CF'
      and o.created_at > now() - interval '24 hours'
      and round(o.total_kip) = new.amount_kip
      and (o.slip_check is null or o.slip_check->>'verdict' = 'unknown')
    order by o.created_at
    limit 3
  loop
    perform public.slip_autocheck_call(r.id);
  end loop;
  return null;
exception when others then
  return null;
end $$;

drop trigger if exists onepay_txn_slip_autocheck_trg on public.onepay_transactions;
create trigger onepay_txn_slip_autocheck_trg
  after insert on public.onepay_transactions
  for each row execute function public.trg_onepay_txn_slip_autocheck();

revoke all on function public.slip_autocheck_call(uuid) from public, anon, authenticated;
revoke all on function public.trg_online_order_slip_autocheck() from public, anon, authenticated;
revoke all on function public.trg_onepay_txn_slip_autocheck() from public, anon, authenticated;


-- FIX 2027-01-02 18:31 (migration onepay_txn_autocheck_no_cooldown): the money trigger above originally had an extra guard
-- "last checked_at older than 20 seconds". L01087: the 3-min cron checked it at 18:30:03, the money row was imported at 18:30:12,
-- so the trigger skipped it and the order waited for the next cron. A check that finished before the money row existed cannot have
-- seen it, so the guard was removed (line deleted from the function above). recheck:true reuses the saved OCR, so it is cheap.
