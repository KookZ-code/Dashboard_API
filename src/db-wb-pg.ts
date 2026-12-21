// PostgreSQL pool for WB-UPH (uph_central.public.uph_records).
// Connection string from WB_PG_URL env var.
// Returns null if env var unset — wb-uph routes return 503 gracefully.
//
// sslmode is stripped from the URL and TLS is controlled by WB_PG_SSL=1 instead.
// The pg driver treats sslmode=prefer as verify-full, which fails against the
// current server (it does not offer SSL).

import pg from 'pg';

const { Pool } = pg;

let _pool: pg.Pool | null = null;

export function getWbPgPool(): pg.Pool | null {
  const raw = process.env.WB_PG_URL?.trim();
  if (!raw) return null;
  if (!_pool) {
    const url = new URL(raw);
    url.searchParams.delete('sslmode');
    _pool = new Pool({
      connectionString: url.toString(),
      ssl: process.env.WB_PG_SSL === '1',
      max: 5,
      statement_timeout: 20_000,
    });
  }
  return _pool;
}
