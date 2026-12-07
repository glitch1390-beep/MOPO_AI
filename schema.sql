-- MOPO AI: جدول‌های مستقل با پیشوند mopo_ai_؛ جدول‌های پروژه‌های دیگر را تغییر نمی‌دهد.
create table if not exists public.mopo_ai_chats (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null default 'گفت‌وگوی جدید',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.mopo_ai_messages (
  id uuid primary key default gen_random_uuid(),
  chat_id uuid not null references public.mopo_ai_chats(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('user','assistant')),
  content text not null,
  created_at timestamptz not null default now()
);
create index if not exists mopo_ai_chats_user_updated on public.mopo_ai_chats(user_id, updated_at desc);
create index if not exists mopo_ai_messages_chat_created on public.mopo_ai_messages(chat_id, created_at);

alter table public.mopo_ai_chats enable row level security;
alter table public.mopo_ai_messages enable row level security;

drop policy if exists "mopo_ai_read_own_chats" on public.mopo_ai_chats;
create policy "mopo_ai_read_own_chats" on public.mopo_ai_chats for select to authenticated using (auth.uid() = user_id);
drop policy if exists "mopo_ai_create_own_chats" on public.mopo_ai_chats;
create policy "mopo_ai_create_own_chats" on public.mopo_ai_chats for insert to authenticated with check (auth.uid() = user_id);
drop policy if exists "mopo_ai_update_own_chats" on public.mopo_ai_chats;
create policy "mopo_ai_update_own_chats" on public.mopo_ai_chats for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "mopo_ai_read_own_messages" on public.mopo_ai_messages;
create policy "mopo_ai_read_own_messages" on public.mopo_ai_messages for select to authenticated using (auth.uid() = user_id);
drop policy if exists "mopo_ai_insert_own_messages" on public.mopo_ai_messages;
create policy "mopo_ai_insert_own_messages" on public.mopo_ai_messages for insert to authenticated with check (auth.uid() = user_id and exists (select 1 from public.mopo_ai_chats c where c.id = chat_id and c.user_id = auth.uid()));

-- دسترسی API فقط برای کاربران واردشده؛ RLS همچنان دسترسی هر ردیف را محدود می‌کند.
grant usage on schema public to authenticated;
grant select, insert, update on public.mopo_ai_chats to authenticated;
grant select, insert on public.mopo_ai_messages to authenticated;


-- MOPO AI 2.0: quota ledger. Existing chat/message tables and rows are preserved.
create table if not exists public.mopo_ai_usage_daily (
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_day date not null default current_date,
  request_count integer not null default 0 check (request_count >= 0),
  primary key (user_id, usage_day)
);
alter table public.mopo_ai_usage_daily enable row level security;
revoke all on public.mopo_ai_usage_daily from anon, authenticated, public;
grant all on public.mopo_ai_usage_daily to service_role;

create or replace function public.mopo_ai_consume_quota(
  p_user_id uuid,
  p_daily_limit integer default 80
) returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  allowed boolean := false;
begin
  if p_user_id is null or p_daily_limit < 1 or p_daily_limit > 500 then
    return false;
  end if;

  insert into public.mopo_ai_usage_daily(user_id, usage_day, request_count)
  values (p_user_id, current_date, 1)
  on conflict (user_id, usage_day)
  do update set request_count = public.mopo_ai_usage_daily.request_count + 1
    where public.mopo_ai_usage_daily.request_count < p_daily_limit
  returning true into allowed;

  return coalesce(allowed, false);
end;
$$;

revoke all on function public.mopo_ai_consume_quota(uuid, integer) from public, anon, authenticated;
grant execute on function public.mopo_ai_consume_quota(uuid, integer) to service_role;
