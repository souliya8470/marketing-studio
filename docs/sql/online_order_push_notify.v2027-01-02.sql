-- 2027-01-02 (Tar: phone notification when a new online order waits for slip review)
-- 1) per-device opt-in flag (same pattern as notify_attendance / notify_campaign_control / notify_gate_alert)
alter table public.push_subscriptions add column if not exists notify_online_orders boolean not null default false;

-- 2) builds the message and asks send-push-notification (category online_orders) to deliver it.
--    p_force = true skips the "pending_review / not test / not Live CF" filter (manual test only).
--    Never raises: a failed notification must never block an order.
create or replace function public.notify_online_order_push(p_order_id uuid, p_force boolean default false)
returns void
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $fn$
declare o record; n int; names text[]; v_title text; v_body text;
begin
  select id, order_no, customer_name, total_kip, status, is_test, notes into o
    from public.online_orders where id = p_order_id;
  if not found then return; end if;
  if not p_force then
    if o.status <> 'pending_review' or coalesce(o.is_test, false) or coalesce(o.notes, '') ~ '^Live CF' then return; end if;
  end if;
  select coalesce(array_agg(distinct user_name), '{}'::text[]) into names
    from public.push_subscriptions where notify_online_orders;
  if coalesce(array_length(names, 1), 0) = 0 then return; end if;
  select count(*) into n from public.online_orders where status = 'pending_review';
  v_title := '🛒 ມີອໍເດີອອນລາຍໃໝ່ ' || coalesce(o.order_no, '');
  v_body  := 'ຍອດ ' || to_char(coalesce(o.total_kip, 0), 'FM999,999,999,999') || ' ກີບ · '
             || coalesce(nullif(o.customer_name, ''), 'ລູກຄ້າ') || E'\n'
             || 'ລໍກວດສະລິບທັງໝົດ ' || n || ' ອໍເດີ';
  perform net.http_post(
    url := 'https://swrijpkkufarddsyqhrh.supabase.co/functions/v1/send-push-notification',
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InN3cmlqcGtrdWZhcmRkc3lxaHJoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODI5MDQ4ODYsImV4cCI6MjA5ODQ4MDg4Nn0.GoGsR4Z4u4UiCJ03-jZkJAgjJtjD8J4MosiBh4cpths'),
    body := jsonb_build_object(
      'user_names', to_jsonb(names), 'title', v_title, 'body', v_body,
      'tag', 'online-order-' || coalesce(o.order_no, ''),
      'url', 'https://marketing.touktashop.online/#onlineOrders',
      'category', 'online_orders', 'source', 'online-order-new')
  );
exception when others then
  return;
end
$fn$;

revoke all on function public.notify_online_order_push(uuid, boolean) from public, anon, authenticated;

-- 3) fires at COMMIT (deferred) so place_online_order has already inserted the items and the total is final
create or replace function public.trg_online_order_push()
returns trigger
language plpgsql
security definer
set search_path to 'public', 'pg_temp'
as $fn$
begin
  perform public.notify_online_order_push(new.id, false);
  return null;
exception when others then
  return null;
end
$fn$;

revoke all on function public.trg_online_order_push() from public, anon, authenticated;

drop trigger if exists online_order_push_trg on public.online_orders;
create constraint trigger online_order_push_trg
  after insert on public.online_orders
  deferrable initially deferred
  for each row execute function public.trg_online_order_push();

-- 4) Realtime for the menu badge (staff select policy any_session_ok already exists)
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'online_orders') then
    alter publication supabase_realtime add table public.online_orders;
  end if;
end $$;
