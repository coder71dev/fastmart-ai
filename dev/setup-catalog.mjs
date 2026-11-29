// setup-catalog.mjs — create/verify the pgvector catalog tables.
//
//   node dev/setup-catalog.mjs            # apply dev/catalog-schema.sql
//   node dev/setup-catalog.mjs --verify   # show extension + row counts
//   node dev/setup-catalog.mjs --reset    # DROP the catalog tables (asks nothing)
//
// The Postgres image must be pgvector/pgvector:pg16 (docker-compose.yml).
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const CONTAINER = value('--container', process.env.PG_CONTAINER || 'fastmart-n8n-postgres');
const USER = value('--user', process.env.PG_USER || 'n8n');

// The catalog must live in the database the Postgres credential uses (where
// chat_memory_fastmart lives), which can differ from the n8n app DB. Detect it
// instead of assuming fastmart_n8n: on production the credential is
// "fastmart Postgres (fastmart_ai DB)".
function queryDb(db, sql) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', USER, '-d', db, '-t', '-A', '-c', sql], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : '';
}
function detectAiDb() {
  // Prefer the DB that actually holds catalog rows; the credential may point at
  // fastmart_n8n even when chat memory is in fastmart_ai (verified 2026-11-29).
  let best = null;
  for (const db of ['fastmart_ai', 'fastmart_n8n']) {
    if (!queryDb(db, "SELECT to_regclass('public.catalog_products');")) continue;
    const n = Number(queryDb(db, 'SELECT count(*) FROM catalog_products;')) || 0;
    if (!best || n > best.n) best = { db, n };
  }
  if (best && best.n > 0) return best.db;
  for (const db of ['fastmart_ai', 'fastmart_n8n']) {
    if (queryDb(db, "SELECT to_regclass('public.chat_memory_fastmart');")) return db;
  }
  if (queryDb('postgres', "SELECT 1 FROM pg_database WHERE datname='fastmart_ai';")) return 'fastmart_ai';
  return best ? best.db : 'fastmart_n8n';
}
const DB = value('--db', process.env.PG_DATABASE || detectAiDb());

function psql(sql, { input, quiet = false } = {}) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', USER, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-t', '-A', '-F', '\u0001', '-c', sql], {
    encoding: 'utf8',
    input,
  });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
  return quiet ? '' : (r.stdout || '').trim();
}

function psqlFile(file) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', USER, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-f', '-'], {
    encoding: 'utf8',
    input: fs.readFileSync(file, 'utf8'),
  });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
  return (r.stdout || '').trim();
}

function verify() {
  const ext = psql("SELECT extname FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY 1;")
    .split(/\r?\n/).filter(Boolean);
  console.log('extensions:', ext.join(', ') || '(none)');
  const counts = psql(`SELECT
      (SELECT count(*) FROM catalog_products),
      (SELECT count(*) FROM catalog_facets),
      (SELECT count(*) FROM catalog_terms),
      (SELECT count(*) FROM catalog_field_defs);`)
    .split('\u0001');
  console.log(`db=${DB} products=${counts[0]} facets=${counts[1]} terms=${counts[2]} field_defs=${counts[3]}`);
  const missing = psql(`SELECT count(*) FROM catalog_products WHERE embedding IS NULL;`);
  console.log('missing descriptive embeddings:', missing);
  const defs = psql(`SELECT field_key, field_label, value_count FROM catalog_field_defs ORDER BY field_key;`)
    .split(/\r?\n/).filter(Boolean).slice(0, 40);
  if (defs.length) {
    console.log('admin fields:');
    for (const line of defs) console.log('  ' + line.split('\u0001').join(' | '));
  }
}

function reset() {
  psql(`DROP TABLE IF EXISTS catalog_search_log, catalog_field_defs, catalog_terms, catalog_facets, catalog_products CASCADE;`);
  console.log('dropped catalog tables');
}

try {
  if (flag('--help') || flag('-h')) {
    console.log('usage: node dev/setup-catalog.mjs [--verify|--reset] [--container NAME] [--db NAME] [--user NAME]');
    process.exit(0);
  }
  if (flag('--reset')) reset();
  if (!flag('--verify')) {
    const out = psqlFile(resolve(HERE, 'catalog-schema.sql'));
    if (out) console.log(out.split('\n').slice(-6).join('\n'));
    console.log(`catalog schema applied to ${DB} on ${CONTAINER}`);
  }
  verify();
} catch (e) {
  console.error('ERR', e.message);
  console.error('hint: is the pgvector Postgres container running? docker compose up -d postgres');
  process.exit(1);
}
