-- Tavelya database. Run this whole file once in Supabase: SQL Editor > New query > paste > Run.

create table if not exists public.profiles(
  id uuid primary key references auth.users on delete cascade,
  name text, email text,
  type text not null default 'customer' check (type in ('customer','affiliate','admin')),
  status text not null default 'pending' check (status in ('pending','approved','rejected')),
  code text unique, rate numeric default 0, pay text, details text,
  created_at timestamptz default now());

create table if not exists public.site_data(
  key text primary key, value jsonb not null, updated_at timestamptz default now());

create table if not exists public.reviews(
  id uuid primary key default gen_random_uuid(),
  product_id text not null, product text,
  rating int check (rating between 1 and 5), body text,
  user_id uuid references auth.users on delete set null,
  status text not null default 'published' check (status in ('published','hidden')),
  created_at timestamptz default now());

create table if not exists public.messages(
  id uuid primary key default gen_random_uuid(),
  to_user uuid references auth.users on delete cascade,
  body text not null, created_at timestamptz default now());

create or replace function public.is_admin() returns boolean language sql security definer stable set search_path=public as
$$ select exists(select 1 from public.profiles where id=auth.uid() and type='admin' and status='approved') $$;

create or replace function public.is_affiliate() returns boolean language sql security definer stable set search_path=public as
$$ select exists(select 1 from public.profiles where id=auth.uid() and type='affiliate' and status='approved') $$;

-- A new signup becomes a customer (approved) or an affiliate (pending). Nobody can sign up as admin.
create or replace function public.handle_new_user() returns trigger language plpgsql security definer set search_path=public as $$
declare t text := case when new.raw_user_meta_data->>'type'='affiliate' then 'affiliate' else 'customer' end;
begin
  insert into public.profiles(id,name,email,type,status,code)
  values(new.id, coalesce(new.raw_user_meta_data->>'name',''), new.email, t,
         case when t='affiliate' then 'pending' else 'approved' end,
         case when t='affiliate' then 'AFF-'||upper(substr(md5(random()::text||new.id::text),1,6)) end);
  return new;
end $$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- Members edit only their own name and payout details, through this function (they cannot change status or type).
create or replace function public.save_profile(p_name text,p_pay text,p_details text) returns void language sql security definer set search_path=public as
$$ update public.profiles set name=p_name, pay=p_pay, details=p_details where id=auth.uid() $$;

alter table public.profiles  enable row level security;
alter table public.site_data enable row level security;
alter table public.reviews   enable row level security;
alter table public.messages  enable row level security;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select using (id=auth.uid() or public.is_admin());
drop policy if exists profiles_admin_update on public.profiles;
create policy profiles_admin_update on public.profiles for update using (public.is_admin()) with check (public.is_admin());

drop policy if exists site_read on public.site_data;
create policy site_read on public.site_data for select using (true);
drop policy if exists site_admin_write on public.site_data;
create policy site_admin_write on public.site_data for all using (public.is_admin()) with check (public.is_admin());

drop policy if exists reviews_read on public.reviews;
create policy reviews_read on public.reviews for select using (status='published' or public.is_admin() or user_id=auth.uid());
drop policy if exists reviews_insert on public.reviews;
create policy reviews_insert on public.reviews for insert to authenticated with check (user_id=auth.uid() and status='published');
drop policy if exists reviews_admin on public.reviews;
create policy reviews_admin on public.reviews for update using (public.is_admin()) with check (public.is_admin());
drop policy if exists reviews_admin_delete on public.reviews;
create policy reviews_admin_delete on public.reviews for delete using (public.is_admin());

drop policy if exists msg_read on public.messages;
create policy msg_read on public.messages for select using (public.is_admin() or (public.is_affiliate() and (to_user is null or to_user=auth.uid())));
drop policy if exists msg_admin on public.messages;
create policy msg_admin on public.messages for all using (public.is_admin()) with check (public.is_admin());


-- Explicit permissions (Row Level Security above still decides who sees or changes which rows).
grant usage on schema public to anon, authenticated;
grant select on public.site_data, public.reviews to anon, authenticated;
grant insert, update, delete on public.site_data to authenticated;
grant insert, update, delete on public.reviews to authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.messages to authenticated;
grant execute on function public.is_admin(), public.is_affiliate() to anon, authenticated;
grant execute on function public.save_profile(text,text,text) to authenticated;

-- ===== PAYMENTS (orders, access links, downloads). Safe to run again. =====
create table if not exists public.orders(
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users on delete set null,
  product_key text not null, product_title text,
  amount numeric, method text, reference text, ref_code text,
  status text not null default 'pending' check (status in ('pending','awaiting_confirmation','paid','cancelled','refunded')),
  created_at timestamptz default now());
create table if not exists public.product_access(product_key text primary key, url text not null);

alter table public.orders enable row level security;
alter table public.product_access enable row level security;

drop policy if exists orders_insert on public.orders;
create policy orders_insert on public.orders for insert to authenticated with check (user_id=auth.uid() and status in ('pending','awaiting_confirmation'));
drop policy if exists orders_read on public.orders;
create policy orders_read on public.orders for select to authenticated using (user_id=auth.uid() or public.is_admin());
drop policy if exists orders_admin_update on public.orders;
create policy orders_admin_update on public.orders for update to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists orders_admin_delete on public.orders;
create policy orders_admin_delete on public.orders for delete to authenticated using (public.is_admin());
drop policy if exists access_admin on public.product_access;
create policy access_admin on public.product_access for all to authenticated using (public.is_admin()) with check (public.is_admin());

grant select, insert, update, delete on public.orders to authenticated;
grant select, insert, update, delete on public.product_access to authenticated;

-- Buyers get an access link only for products they have a PAID order for.
create or replace function public.my_downloads() returns table(product_key text, url text)
language sql security definer stable set search_path=public as
$$ select a.product_key, a.url from public.product_access a
   where exists(select 1 from public.orders o where o.user_id=auth.uid() and o.status='paid' and o.product_key=a.product_key) $$;
grant execute on function public.my_downloads() to authenticated;

-- ===== READING, PLUS PLAN, COVERS (added). Safe to run again. =====
insert into storage.buckets(id,name,public) values('covers','covers',true) on conflict (id) do nothing;
insert into storage.buckets(id,name,public) values('books','books',false) on conflict (id) do nothing;

create table if not exists public.subscriptions(
  user_id uuid primary key references auth.users on delete cascade,
  started_at timestamptz default now(), expires_at timestamptz not null);
create table if not exists public.reading_progress(
  user_id uuid references auth.users on delete cascade, product_key text,
  kind text check (kind in ('book','audio')), position numeric default 0, total numeric default 0,
  updated_at timestamptz default now(), primary key(user_id,product_key,kind));
alter table public.subscriptions enable row level security;
alter table public.reading_progress enable row level security;

drop policy if exists subs_read on public.subscriptions;
create policy subs_read on public.subscriptions for select to authenticated using (user_id=auth.uid() or public.is_admin());
drop policy if exists subs_admin on public.subscriptions;
create policy subs_admin on public.subscriptions for all to authenticated using (public.is_admin()) with check (public.is_admin());
drop policy if exists prog_own on public.reading_progress;
create policy prog_own on public.reading_progress for all to authenticated using (user_id=auth.uid()) with check (user_id=auth.uid());
grant select, insert, update, delete on public.subscriptions to authenticated;
grant select, insert, update, delete on public.reading_progress to authenticated;

-- Can this signed-in user read this product's file? Free, bought, in Plus with an active plan, or admin.
create or replace function public.can_access_book(p_key text) returns boolean language plpgsql security definer stable set search_path=public as $$
declare pr jsonb;
begin
  if public.is_admin() then return true; end if;
  select e into pr from public.site_data s, jsonb_array_elements(s.value) e where s.key='products' and e->>'id'=p_key limit 1;
  if pr is null then return false; end if;
  if coalesce((pr->>'price')::numeric,1)=0 then return true; end if;
  if exists(select 1 from public.orders where user_id=auth.uid() and product_key=p_key and status='paid') then return true; end if;
  if coalesce((pr->>'plus')::boolean,false) and exists(select 1 from public.subscriptions where user_id=auth.uid() and expires_at>now()) then return true; end if;
  return false;
end $$;
grant execute on function public.can_access_book(text) to authenticated;

create or replace function public.my_entitlements() returns jsonb language sql security definer stable set search_path=public as $$
  select jsonb_build_object(
    'owned',(select coalesce(jsonb_agg(distinct product_key),'[]'::jsonb) from public.orders where user_id=auth.uid() and status='paid'),
    'plus_until',(select expires_at from public.subscriptions where user_id=auth.uid())) $$;
grant execute on function public.my_entitlements() to authenticated;

-- When a Plus order is marked paid, start or extend the customer's plan.
create or replace function public.on_order_paid() returns trigger language plpgsql security definer set search_path=public as $$
declare d int;
begin
  if new.status='paid' and old.status is distinct from 'paid' and new.product_key='plus' and new.user_id is not null then
    select coalesce((value->>'days')::int,30) into d from public.site_data where key='plus';
    d:=coalesce(d,30);
    insert into public.subscriptions(user_id,started_at,expires_at) values(new.user_id,now(),now()+make_interval(days=>d))
    on conflict (user_id) do update set
      started_at=case when public.subscriptions.expires_at<now() then now() else public.subscriptions.started_at end,
      expires_at=greatest(public.subscriptions.expires_at,now())+make_interval(days=>d);
  end if;
  return new;
end $$;
drop trigger if exists orders_paid on public.orders;
create trigger orders_paid after update on public.orders for each row execute function public.on_order_paid();

-- Storage rules: anyone can see covers; only the admin uploads; book files are private and follow can_access_book.
drop policy if exists covers_read on storage.objects;
create policy covers_read on storage.objects for select using (bucket_id='covers');
drop policy if exists files_admin_insert on storage.objects;
create policy files_admin_insert on storage.objects for insert to authenticated with check (bucket_id in ('covers','books') and public.is_admin());
drop policy if exists files_admin_update on storage.objects;
create policy files_admin_update on storage.objects for update to authenticated using (bucket_id in ('covers','books') and public.is_admin());
drop policy if exists files_admin_delete on storage.objects;
create policy files_admin_delete on storage.objects for delete to authenticated using (bucket_id in ('covers','books') and public.is_admin());
drop policy if exists books_read on storage.objects;
create policy books_read on storage.objects for select to authenticated using (bucket_id='books' and public.can_access_book(split_part(name,'/',1)));

-- ===== AFFILIATE COMMISSIONS (added). Safe to run again. =====
alter table public.orders add column if not exists aff_status text not null default 'none';
alter table public.orders add column if not exists aff_amount numeric not null default 0;
do $$ begin
  alter table public.orders add constraint orders_aff_status_chk check (aff_status in ('none','approved','rejected','paid'));
exception when duplicate_object then null; end $$;
-- Customers cannot set commission fields; only the admin does.
drop policy if exists orders_insert on public.orders;
create policy orders_insert on public.orders for insert to authenticated
  with check (user_id=auth.uid() and status in ('pending','awaiting_confirmation') and aff_status='none' and aff_amount=0);
-- An affiliate sees only their own referred, paid orders (no customer details).
create or replace function public.my_commissions() returns table(created_at timestamptz, product_title text, amount numeric, aff_status text, aff_amount numeric)
language sql security definer stable set search_path=public as
$$ select o.created_at, o.product_title, o.amount, o.aff_status, o.aff_amount
   from public.orders o join public.profiles p on p.code=o.ref_code
   where p.id=auth.uid() and o.status='paid' and o.user_id is distinct from auth.uid()
   order by o.created_at desc $$;
grant execute on function public.my_commissions() to authenticated;

-- ===== SERVER PERMISSIONS (needed by the Paystack functions). Safe to run again. =====
grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;
grant execute on all functions in schema public to service_role;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to service_role;

-- ===== CHARGE CURRENCY (added). Safe to run again. =====
alter table public.orders add column if not exists charge_amount numeric;
alter table public.orders add column if not exists charge_currency text;

-- STEP 2 (after you create your own account on the site): make yourself the admin.
-- Replace the text in quotes with the email you signed up with, then run this line alone.
-- update public.profiles set type='admin', status='approved' where email='YOUR_EMAIL_HERE';
-- Tavelya update: pay without an account, link purchases to an account by email. Safe to run again.
alter table public.orders add column if not exists guest_email text;
create index if not exists orders_guest_email_idx on public.orders (lower(guest_email)) where user_id is null;

-- When a customer signs in (with a confirmed email), purchases made earlier as a guest with that same email join their library.
create or replace function public.claim_my_orders() returns int
language plpgsql security definer set search_path=public,auth as $$
declare n int; em text; ok boolean;
begin
  if auth.uid() is null then return 0; end if;
  select lower(email), (email_confirmed_at is not null) into em, ok from auth.users where id=auth.uid();
  if em is null or not coalesce(ok,false) then return 0; end if;
  update public.orders set user_id=auth.uid()
   where user_id is null and guest_email is not null and lower(guest_email)=em and status in ('pending','paid');
  get diagnostics n = row_count;
  return n;
end $$;
grant execute on function public.claim_my_orders() to authenticated;
