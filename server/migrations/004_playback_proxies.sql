-- One versioned, encrypted snapshot. Never expose it via /data/settings/:key.
create table playback_proxy_settings (
  singleton boolean primary key default true check (singleton),
  version integer not null default 0 check (version >= 0),
  config_enc text,
  updated_at timestamptz not null default now(),
  check ((version = 0) = (config_enc is null))
);
insert into playback_proxy_settings default values;
