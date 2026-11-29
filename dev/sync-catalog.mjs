// sync-catalog.mjs — build/refresh the pgvector catalog index from the store API.
//
//   node dev/sync-catalog.mjs                 # fetch, hash-diff, index changed
//   node dev/sync-catalog.mjs --full          # reindex everything
//   node dev/sync-catalog.mjs --limit 50 --dry-run
//   node dev/sync-catalog.mjs --ids 2497,1634
//   node dev/sync-catalog.mjs --no-db         # skip hash diff (reindex all)
//
// The store is only ever read over HTTP. Embeddings happen inside n8n
// (catalog-index webhook) so the Gemini key stays in its credential.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { buildProductDoc } from './catalog-normalize.mjs';

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
if (flag('--verify')) {
  console.error('--verify belongs to setup-catalog: node dev/setup-catalog.mjs --verify');
  process.exit(1);
}

const HERE = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const ROOT = HERE.replace(/\/dev\/$/, '/');

function readEnv(file) {
  const out = {};
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  } catch (e) {}
  return out;
}
const env = readEnv(ROOT + '.env');
const STORE = (opt('--store', process.env.STORE_BASE_URL || env.STORE_BASE_URL || 'http://fastmart-pro.test')).replace(/\/+$/, '');
const WEBHOOK = opt('--webhook', process.env.CATALOG_INDEX_URL || 'http://localhost:5678/webhook/catalog-index');
const CONTAINER = opt('--container', process.env.PG_CONTAINER || 'fastmart-n8n-postgres');
const PGUSER = opt('--user', process.env.PG_USER || 'n8n');

// The catalog lives in the Postgres credential's DB (where chat_memory_fastmart
// lives), which can be fastmart_ai on production even when the n8n app DB is
// fastmart_n8n. Detect it; --db / PG_DATABASE still override.
function queryDb(db, sql) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', PGUSER, '-d', db, '-t', '-A', '-c', sql], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : '';
}
function detectAiDb() {
  // The Postgres credential can point at fastmart_n8n even though chat memory
  // lives in fastmart_ai. The catalog rows are the ground truth: a DB that has
  // them is where the index writer wrote (verified 2026-11-29: sync read
  // fastmart_ai and saw 0 while the tool read 3,060 rows elsewhere).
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
const DB = opt('--db', process.env.PG_DATABASE || env.PG_DATABASE || detectAiDb());
const CONCURRENCY = Math.max(1, Math.min(16, parseInt(opt('--concurrency', '8'), 10) || 8));
const BATCH = Math.max(1, Math.min(50, parseInt(opt('--batch', '25'), 10) || 25));
const LIMIT = parseInt(opt('--limit', '0'), 10) || 0;
const FULL = flag('--full');
const DRY = flag('--dry-run');
const NO_DB = flag('--no-db');
const STRICT = flag('--strict');

function psql(sql) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', PGUSER, '-d', DB, '-t', '-A', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
  return (r.stdout || '').trim();
}

let tokenCache = null;
function jwt() {
  if (tokenCache) return tokenCache;
  const r = spawnSync('docker', ['exec', 'fastmart-n8n', 'printenv', 'N8N_WEBHOOK_JWT_SECRET'], { encoding: 'utf8' });
  const secret = (r.stdout || '').trim();
  if (!secret) throw new Error('N8N_WEBHOOK_JWT_SECRET is empty in the fastmart-n8n container');
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const si = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: 'catalog-sync', iat: now, exp: now + 3600 });
  tokenCache = si + '.' + crypto.createHmac('sha256', secret).update(si).digest('base64url');
  return tokenCache;
}

async function getJson(url, timeout = 25000) {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) {}
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url} ${text.slice(0, 160)}`);
  return json;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function listProductIds() {
  const ids = [];
  let page = 1;
  let perPage = 200;
  for (;;) {
    let url = `${STORE}/api/v4/products?type=all&limit=${perPage}&page=${page}&show_stock_out=1`;
    let json;
    try {
      json = await getJson(url);
    } catch (e) {
      if (page === 1 && perPage > 100) { perPage = 100; continue; }
      throw e;
    }
    const data = Array.isArray(json && json.data) ? json.data : [];
    for (const p of data) if (p && p.id != null) ids.push(Number(p.id));
    const meta = (json && json.meta) || {};
    const last = Number(meta.last_page) || page;
    const total = Number(meta.total) || ids.length;
    if (flag('--verbose')) console.error(`  list page ${page}/${last} (${ids.length}/${total})`);
    if (!data.length || page >= last) break;
    page++;
    if (LIMIT && ids.length >= LIMIT) break;
  }
  return [...new Set(ids)];
}

async function fetchDoc(id) {
  const json = await getJson(`${STORE}/api/v3/products/${encodeURIComponent(id)}`);
  const p = Array.isArray(json && json.data) ? json.data[0] : (json && json.data);
  if (!p) throw new Error('no product in response');
  return buildProductDoc(p);
}

async function postBatch(docs) {
  const res = await fetch(WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt()}` },
    body: JSON.stringify({ docs }),
    signal: AbortSignal.timeout(300000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) {}
  if (!res.ok) throw new Error(`catalog-index HTTP ${res.status}: ${text.slice(0, 300)}`);
  return json || {};
}

function existingHashes() {
  try {
    const out = psql('SELECT id, content_hash FROM catalog_products;');
    const map = new Map();
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const [id, hash] = line.split('\t');
      if (id) map.set(Number(id), hash || '');
    }
    return map;
  } catch (e) {
    if (/does not exist/i.test(e.message)) {
      throw new Error(`catalog_products does not exist. Run: node dev/setup-catalog.mjs\n(${e.message})`);
    }
    throw e;
  }
}

function deleteIds(ids) {
  if (!ids.length) return;
  const list = ids.map((x) => Number(x)).filter(Number.isFinite).join(',');
  if (!list) return;
  psql(`DELETE FROM catalog_products WHERE id IN (${list});`);
}

function refreshFieldDefs() {
  const rows = psql(`
    SELECT f.field_key, min(f.field_label) AS label,
           count(DISTINCT f.product_id) AS n,
           max(p.custom_fields->f.field_key->>'type') AS type,
           (SELECT jsonb_agg(v) FROM (SELECT DISTINCT value v FROM catalog_facets f2 WHERE f2.field_key = f.field_key ORDER BY v LIMIT 20) s) AS samples
    FROM catalog_facets f
    JOIN catalog_products p ON p.id = f.product_id
    GROUP BY f.field_key
    ORDER BY f.field_key;`);
  if (!rows) return [];
  const values = [];
  for (const line of rows.split(/\r?\n/).filter(Boolean)) {
    const [key, label, n, type, samples] = line.split('\t');
    if (!key) continue;
    const safe = (s) => `'${String(s == null ? '' : s).replace(/'/g, "''")}'`;
    values.push(`(${safe(key)},${safe(label)},${safe(type || '')},${Number(n) || 0},${safe(samples || '[]')}::jsonb,now())`);
  }
  if (values.length) {
    psql(`INSERT INTO catalog_field_defs (field_key,field_label,field_type,value_count,sample_values,refreshed_at)
          VALUES ${values.join(',')}
          ON CONFLICT (field_key) DO UPDATE SET
            field_label=EXCLUDED.field_label, value_count=EXCLUDED.value_count,
            sample_values=EXCLUDED.sample_values, refreshed_at=now();`);
  }
  return values.length;
}

async function main() {
  console.log(`store: ${STORE}`);
  console.log(`index webhook: ${WEBHOOK}`);
  console.log(`db: ${DB} on ${CONTAINER} | concurrency=${CONCURRENCY} batch=${BATCH}${DRY ? ' | DRY RUN' : ''}`);

  const onlyIds = opt('--ids', '') ? opt('--ids', '').split(',').map((x) => Number(x.trim())).filter(Number.isFinite) : null;
  let ids = onlyIds || await listProductIds();
  if (LIMIT) ids = ids.slice(0, LIMIT);
  if (!ids.length) throw new Error('no product ids returned by the store');
  console.log(`products: ${ids.length}`);

  let existing = new Map();
  if (!NO_DB) {
    // Read the current ids even on --full, so removed products still get deleted.
    existing = existingHashes();
    console.log(`already indexed: ${existing.size}`);
  }

  const docs = [];
  const failures = [];
  let done = 0;
  await mapLimit(ids, CONCURRENCY, async (id) => {
    try {
      const doc = await fetchDoc(id);
      if (FULL || NO_DB || existing.get(id) !== doc.hash) docs.push(doc);
    } catch (e) {
      failures.push({ id, error: e.message });
    }
    done++;
    if (done % 100 === 0 || done === ids.length) console.error(`  fetched ${done}/${ids.length} (changed ${docs.length}, failed ${failures.length})`);
  });

  // New products are "changed"; removed products are deleted — but only on a
  // COMPLETE run. A --limit/--ids run sees a subset and must never delete the
  // rest of the catalog.
  const current = new Set(ids);
  const partial = !!LIMIT || !!onlyIds || NO_DB;
  const removed = partial ? [] : [...existing.keys()].filter((id) => !current.has(id));

  console.log(`changed/new: ${docs.length} | removed: ${removed.length} | fetch errors: ${failures.length}`);
  if (DRY) {
    const sample = docs.slice(0, 3).map((d) => ({ id: d.row.id, name: d.row.name, hash: d.hash.slice(0, 8), facets: d.facets.length, terms: d.terms.length }));
    console.log('dry run; sample:', JSON.stringify(sample, null, 2));
    if (failures.length) console.log('failures:', failures.slice(0, 10));
    return;
  }

  if (removed.length) {
    deleteIds(removed);
    console.log(`deleted ${removed.length} removed product(s)`);
  }

  let indexed = 0;
  let failed = [];
  for (let i = 0; i < docs.length; i += BATCH) {
    const batch = docs.slice(i, i + BATCH);
    try {
      const r = await postBatch(batch);
      indexed += Number(r.indexed) || 0;
      if (Array.isArray(r.failed)) failed.push(...r.failed);
    } catch (e) {
      failed.push(...batch.map((d) => ({ id: d.row.id, error: e.message })));
    }
    console.error(`  indexed ${Math.min(i + batch.length, docs.length)}/${docs.length}`);
  }

  // one retry for failed docs (transient embedding/rate errors)
  if (failed.length) {
    const retryIds = new Set(failed.map((f) => Number(f.id)));
    const retryDocs = docs.filter((d) => retryIds.has(d.row.id));
    if (retryDocs.length) {
      try {
        const r = await postBatch(retryDocs);
        indexed += Number(r.indexed) || 0;
        failed = Array.isArray(r.failed) ? r.failed : [];
      } catch (e) {
        failed = retryDocs.map((d) => ({ id: d.row.id, error: e.message }));
      }
    }
  }

  let fieldCount = 0;
  try { fieldCount = refreshFieldDefs(); } catch (e) { console.warn('WARN: field_defs refresh failed:', e.message); }

  console.log(`\nindexed=${indexed} failed=${failed.length} field_defs=${fieldCount}`);
  if (failed.length) {
    console.log('failed ids:', failed.slice(0, 20).map((f) => f.id).join(', '));
    console.log('first errors:');
    for (const f of failed.slice(0, 5)) console.log('  - ' + f.id + ': ' + String(f.error || '').slice(0, 300));
    if (STRICT) process.exit(1);
    console.log('rerun with --ids=<failed ids> to retry');
  }
  if (fieldCount) console.log('run node dev/setup-catalog.mjs --verify to inspect counts');
}

main().catch((e) => { console.error('\nERR', e.message); process.exit(1); });
