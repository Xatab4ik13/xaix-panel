-- NULL means the initial environment list. An empty array explicitly disables playback.
create table playback_origin_settings (
  singleton boolean primary key default true check (singleton),
  version integer not null default 0 check (version >= 0),
  allowed_origins text[],
  updated_at timestamptz not null default now(),
  check ((version = 0) = (allowed_origins is null))
);
insert into playback_origin_settings default values;
