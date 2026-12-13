-- Пользователи рабочего места и мини-аппа, их группы, заявки и журнал доступа.
--
-- Применять ПОСЛЕ schema.sql и миграций 20261212210000, 20261212230000.
-- Идемпотентно: повторный запуск ничего не удаляет.
--
-- Модель доступа:
--   • admin       — все группы (SV1…SVn);
--   • supervisor  — только группы из account_groups. Несколько строк = объединённые группы (например SV1 + SV3);
--   • ТП (rep)    — по-прежнему таблица tg_users (привязка Telegram → ТП), здесь не хранится.
-- Telegram-аккаунт супервайзера/администратора — app_accounts.telegram_id (мини-апп узнаёт роль по initData).
--
-- Все таблицы читает и пишет только сервер (service_role). Браузер и publishable-ключ доступа не имеют.

begin;

create table if not exists public.app_accounts (
  login            text primary key check (login ~ '^[a-z0-9._-]{2,40}$'),
  role             text not null check (role in ('admin', 'supervisor')),
  display_name     text check (display_name is null or char_length(display_name) <= 80),
  password_hash    text check (password_hash is null or password_hash like 'scrypt:%'),  -- null = вход на сайт выключен
  telegram_id      bigint unique check (telegram_id is null or telegram_id > 0),
  status           text not null default 'active' check (status in ('active', 'disabled')),
  created_by       text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- Объединение групп = несколько строк для одного логина
create table if not exists public.account_groups (
  login            text not null references public.app_accounts (login) on update cascade on delete cascade,
  supervisor_id    text not null references public.supervisors (supervisor_id) on update cascade,
  granted_by       text,
  granted_at       timestamptz not null default now(),
  primary key (login, supervisor_id)
);
create index if not exists account_groups_sv_idx on public.account_groups (supervisor_id);

create table if not exists public.team_requests (
  id                uuid primary key,
  kind              text not null check (kind in ('access', 'create', 'transfer')),
  status            text not null check (status in ('pending', 'approved', 'rejected', 'review')),
  requested_by      text not null,
  requested_role    text not null check (requested_role in ('admin', 'supervisor')),
  payload           jsonb not null default '{}'::jsonb,
  reason            text not null check (char_length(reason) between 3 and 1000),
  decision_by       text,
  decision_at       timestamptz,
  decision_comment  text check (decision_comment is null or char_length(decision_comment) <= 1000),
  created_at        timestamptz not null default now()
);
create index if not exists team_requests_status_idx on public.team_requests (status, created_at desc);
create index if not exists team_requests_by_idx on public.team_requests (requested_by, created_at desc);

create table if not exists public.access_audit (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  actor     text not null,
  action    text not null,
  target    text,
  details   jsonb not null default '{}'::jsonb
);
create index if not exists access_audit_at_idx on public.access_audit (at desc);

-- Закрыто для браузера: только service_role (сервер). Политик нет → anon/authenticated ничего не видят.
alter table public.app_accounts   enable row level security;
alter table public.account_groups enable row level security;
alter table public.team_requests  enable row level security;
alter table public.access_audit   enable row level security;
revoke all on public.app_accounts, public.account_groups, public.team_requests, public.access_audit from anon, authenticated;
revoke all on sequence public.access_audit_id_seq from anon, authenticated;

commit;
