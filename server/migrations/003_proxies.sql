create table bot_proxies (
  bot_id bigint primary key references bots(id) on delete cascade,
  server text not null,
  username text not null default '',
  password_enc text not null default '',
  updated_at timestamptz not null default now()
);
