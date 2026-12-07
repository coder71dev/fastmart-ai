// Runs a SQL query against the n8n Postgres container. Server-only helpers
// (cost-report, cache-prefix) use this; it shells out to docker exactly like
// dev/sync.mjs, so it works from the deployment host without credentials.
import { spawnSync } from 'node:child_process';

export function psql(sql, { tuplesOnly = true, fieldSep = '\t' } = {}) {
  const container = process.env.N8N_PG_CONTAINER || 'fastmart-n8n-postgres';
  const user = process.env.N8N_PG_USER || 'n8n';
  const db = process.env.N8N_DB || 'fastmart_n8n';
  const args = ['exec', container, 'psql', '-U', user, '-d', db];
  if (tuplesOnly) args.push('-t', '-A', '-F', fieldSep);
  args.push('-c', sql);
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  if (r.error) throw new Error(`docker not available: ${r.error.message}`);
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
  return r.stdout.trim();
}
