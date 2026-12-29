create table if not exists moderators (
  id serial primary key,
  login text unique not null,
  password_hash text not null,
  role text not null default 'moderator' check (role in ('owner','moderator')),
  created_at timestamptz not null default now()
);

create table if not exists settings (
  key text primary key,
  value jsonb not null
);

-- id задаёт пульт (может быть большим числом), поэтому bigint без автонумерации
create table if not exists bots (
  id bigint primary key,
  position int not null default 0,
  name text not null,
  login text not null,
  password_enc text not null,
  grp text not null check (grp in ('auto','manual')),
  trait text not null default '',
  status text not null default 'offline' check (status in ('online','paused','error','offline')),
  activity int not null default 50,
  length text not null default 'short' check (length in ('short','medium','long')),
  delay_min int not null default 1,
  delay_max int not null default 6,
  error text
);

create table if not exists topics (
  id bigint primary key,
  position int not null default 0,
  code text not null,
  label text not null default '',
  color text not null default '',
  wave text not null default 'std' check (wave in ('small','std','big')),
  pinned boolean not null default false
);

create table if not exists subtopics (
  id bigint primary key,
  topic_id bigint not null references topics(id) on delete cascade,
  position int not null default 0,
  code text not null
);

create table if not exists messages (
  id bigserial primary key,
  subtopic_id bigint not null references subtopics(id) on delete cascade,
  position int not null default 0,
  text text not null
);

create table if not exists questions (
  id bigint primary key,
  position int not null default 0,
  text text not null,
  approved boolean not null default false,
  used int not null default 0,
  last_sent_at timestamptz
);

create table if not exists hotkeys (
  id text primary key,
  position int not null default 0,
  grp text not null,
  label text not null,
  combo text not null,
  enabled boolean not null default true
);

create table if not exists log (
  id bigserial primary key,
  at timestamptz not null default now(),
  type text not null,
  text text not null,
  bot_id bigint
);
create index if not exists log_at_idx on log(at desc);
