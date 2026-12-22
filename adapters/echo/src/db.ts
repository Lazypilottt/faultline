import { Pool } from 'pg';

export const makePool = (max: number) => {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max,
    connectionTimeoutMillis: 3000,
    query_timeout: 10_000,
  });
  pool.on('error', (error) => console.error('idle connection lost:', error.message));
  return pool;
};

export const schema = `
create table if not exists echo_jobs (
  id text primary key,
  spec jsonb not null,
  dedup_key text unique,
  priority int not null default 100,
  run_at timestamptz not null,
  attempts int not null default 0,
  state text not null default 'pending'
);
create table if not exists echo_settings (concurrency_limit int);
create index if not exists echo_ready on echo_jobs (priority, run_at) where state = 'pending';
`;
