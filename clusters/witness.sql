-- The witness ledger. Workers write here directly, and the nemesis never
-- touches this server, so its clock and contents are the reference.
create table effects (
  effect_id      uuid primary key,
  job_or_step_id text not null,
  kind           text not null,
  worker         text not null,
  started_at     timestamptz not null default clock_timestamp(),
  finished_at    timestamptz,
  attempt        integer not null,
  payload_hash   text not null,
  outcome        text check (outcome in ('ok', 'error')),
  -- The worker's CLOCK_MONOTONIC, in microseconds.
  mono_start     bigint not null,
  mono_end       bigint,
  data           jsonb
);
create index on effects (job_or_step_id);

create table observations (
  observation_id bigint generated always as identity primary key,
  at             timestamptz not null default clock_timestamp(),
  worker         text not null,
  kind           text not null,
  job_or_step_id text,
  data           jsonb
);
