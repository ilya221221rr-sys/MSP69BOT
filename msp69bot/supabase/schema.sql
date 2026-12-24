-- Схема Supabase для msp69bot (проект brunstdvjlpgzmctgxqz, eu-central-1).
-- Применена автоматически при разработке v2; файл лежит в репозитории для истории.

-- Конфиг бота (панель + Node-бот синхронизируются через эту строку id='main')
create table if not exists public.bot_config (
  id text primary key,
  config jsonb not null,
  updated_at timestamptz not null default now()
);

-- Состояние бота: очки зрителей, страйки, счётчики команд, приветствия
create table if not exists public.bot_state (
  id text primary key,
  state jsonb not null,
  updated_at timestamptz not null default now()
);

-- Журнал модерации (кто, за что, какое наказание)
create table if not exists public.bot_logs (
  id bigint generated always as identity primary key,
  channel text,
  username text,
  action text,
  kind text,
  reason text,
  message text,
  strikes int,
  created_at timestamptz not null default now()
);

alter table public.bot_config enable row level security;
alter table public.bot_state enable row level security;
alter table public.bot_logs enable row level security;

-- ВНИМАНИЕ: политики ниже разрешают анониму чтение/запись (как задумано в исходной панели:
-- панель на GitHub Pages и бот работают на publishable/anon-ключе).
-- Для продакшена рекомендуется ужесточить (отдельная роль для бота / service_role только на сервере).
drop policy if exists "anon_all_bot_config" on public.bot_config;
create policy "anon_all_bot_config" on public.bot_config for all to anon using (true) with check (true);
drop policy if exists "anon_all_bot_state" on public.bot_state;
create policy "anon_all_bot_state" on public.bot_state for all to anon using (true) with check (true);
drop policy if exists "anon_insert_logs" on public.bot_logs;
create policy "anon_insert_logs" on public.bot_logs for insert to anon with check (true);
drop policy if exists "anon_select_logs" on public.bot_logs;
create policy "anon_select_logs" on public.bot_logs for select to anon using (true);
