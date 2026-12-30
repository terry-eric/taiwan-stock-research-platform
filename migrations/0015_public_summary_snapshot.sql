-- Additive, initially disabled. The mode is separate from the snapshot so an
-- activated-but-missing payload fails closed instead of recomputing on GET.
create table if not exists public_summary_config (
  id integer primary key check(id=1),
  enabled integer not null default 0 check(enabled in (0,1)),
  mutation_generation integer not null default 0,
  seed_requested_at text,
  seed_claimed_at text,
  seed_claim_id text,
  seed_state text not null default 'idle' check(seed_state in ('idle','requested','claimed','published','failed'))
);
insert into public_summary_config(id,enabled) values(1,0) on conflict(id) do nothing;
create table if not exists public_summary_snapshot (
  id integer primary key check(id=1),
  build_started_at text not null,
  published_at text not null,
  revision text not null,
  dirty_since text,
  mutation_generation integer not null,
  payload text not null check(json_valid(payload) and length(cast(payload as blob))<=1000000)
);
create table if not exists public_summary_mutations (
  token text primary key,
  started_at text not null
);
