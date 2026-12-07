// build-catalog-index.mjs — builds the `catalog-index` workflow.
//
// The host script dev/sync-catalog.mjs fetches the store API, normalizes each
// product and POSTs a batch of docs here. This workflow owns the only secret the
// indexer needs (the Gemini credential) and writes pgvector rows:
//
//   Webhook (JWT) -> Validate -> Embed 3 texts -> Group -> Build SQL
//     -> Upsert (products + facets + terms) -> Respond
//
// Deploy it with dev/sync.mjs (it resolves the credential ids by name).
import fs from 'node:fs';
import { stableId } from './node-id.mjs';

const OUT = 'dev/out';
fs.mkdirSync(OUT, { recursive: true });
let credConfig = {};
try { credConfig = JSON.parse(fs.readFileSync('.n8n-credentials.json', 'utf8')); } catch {}

const WEBHOOK_JWT_CRED = {
  id: process.env.WEBHOOK_JWT_CRED_ID || credConfig.WEBHOOK_JWT_CRED_ID || 'NlmmYmXG8iwr20Rp',
  name: process.env.WEBHOOK_JWT_CRED_NAME || credConfig.WEBHOOK_JWT_CRED_NAME || 'fastmart Webhook JWT',
};
const EMBED_CRED = {
  id: process.env.EMBED_CRED_ID || credConfig.EMBED_CRED_ID || 'NZ6P1UaAuMYlAFa1',
  name: process.env.EMBED_CRED_NAME || credConfig.EMBED_CRED_NAME || 'Gemini API Palm v3',
};
const PG_CRED = {
  id: process.env.PG_CRED_ID || credConfig.PG_CRED_ID || 'REPLACE_WITH_PG_CRED_ID',
  name: process.env.PG_CRED_NAME || credConfig.PG_CRED_NAME || 'fastmart Postgres (fastmart_ai DB)',
};

const node = (o) => ({ id: stableId(o.name), disabled: false, ...o });
const pos = (x, y) => [x, y];

// Inline the shared doc builder so this workflow can also accept a raw
// /api/v3 product (the real-time product-events relay) and build the same
// row/facets/texts that sync-catalog.mjs produces. Keeping the builder in one
// place (catalog-normalize + catalog-ontology) avoids a divergent copy.
const DOC_BUILDER = (() => {
  const strip = (src) => src
    .replace(/^\s*import\s+[^;]+;\s*$/gm, '')
    .replace(/\bexport\s+(?=(?:const|let|function|class)\b)/g, '')
    .replace(/^\s*export\s*\{[^}]*\};?\s*$/gm, '');
  return strip(fs.readFileSync(new URL('./catalog-ontology.mjs', import.meta.url), 'utf8'))
    + '\n' + strip(fs.readFileSync(new URL('./catalog-normalize.mjs', import.meta.url), 'utf8'));
})();

const VALIDATE = `
const crypto = require('crypto');
${DOC_BUILDER}
const body = $input.first().json.body ?? $input.first().json ?? {};
const docs = Array.isArray(body.docs) ? body.docs.slice() : [];
const products = Array.isArray(body.products) ? body.products : [];
for (const p of products) {
  try { docs.push(buildProductDoc(p)); }
  catch (e) { docs.push({ row: { id: p && p.id }, error: 'buildProductDoc: ' + e.message }); }
}
const out = [];
for (let i = 0; i < docs.length; i++) {
  const d = docs[i] || {};
  const row = d.row || {};
  const texts = d.texts || {};
  if (!row.id) { out.push({ json: { docIndex: i, bad: 'missing id' } }); continue; }
  for (const kind of ['search', 'concern', 'ingredients']) {
    const text = String(texts[kind] || '').trim();
    if (!text) continue;
    out.push({ json: { docIndex: i, kind, text: text.slice(0, 8000) } });
  }
}
if (!out.length) out.push({ json: { docIndex: -1, kind: 'search', text: 'empty' } });
return out;
`;

const GROUP = `
const docs = (() => {
  try { const b = $('Webhook').first().json.body ?? $('Webhook').first().json; return Array.isArray(b.docs) ? b.docs : []; }
  catch (e) { return []; }
})();
// The HTTP Request node returns ONLY the response body; it does not preserve
// docIndex/kind from its input. Re-attach them via pairedItem (falling back to
// output order), otherwise every doc is marked "embedding missing" even though
// the embeddings are right there.
const meta = $('Validate').all().map((x) => x.json || {});
const outputs = $input.all();
const vec = new Map();
const embErrors = new Map();
for (let idx = 0; idx < outputs.length; idx++) {
  const item = outputs[idx] || {};
  const j = item.json || {};
  const paired = item.pairedItem && typeof item.pairedItem.item === 'number' ? item.pairedItem.item : idx;
  const m = meta[paired] || meta[idx] || {};
  const docIndex = j.docIndex != null ? j.docIndex : m.docIndex;
  const kind = j.kind || m.kind;
  if (docIndex == null || docIndex < 0 || !kind) continue;
  const values = j.embedding && Array.isArray(j.embedding.values) ? j.embedding.values : null;
  if (values && values.length) vec.set(docIndex + ':' + kind, values);
  else if (j.error) embErrors.set(docIndex + ':' + kind, typeof j.error === 'string' ? j.error : (j.error.message || JSON.stringify(j.error)));
}
const out = [];
for (let i = 0; i < docs.length; i++) {
  const d = docs[i] || {};
  if (!d.row || !d.row.id) continue;
  const search = vec.get(i + ':search') || null;
  if (!search) {
    out.push({ json: { id: d.row.id, ok: false, error: embErrors.get(i + ':search') || 'search embedding missing' } });
    continue;
  }
  out.push({ json: {
    id: d.row.id,
    ok: true,
    row: d.row,
    facets: Array.isArray(d.facets) ? d.facets : [],
    terms: Array.isArray(d.terms) ? d.terms : [],
    search,
    concern: vec.get(i + ':concern') || null,
    ingredients: vec.get(i + ':ingredients') || null,
  } });
}
return out;
`;

// SQL builder. Everything is our own data (store API + embeddings); values are
// still escaped, numbers validated and vector literals checked component-wise.
const BUILD_SQL = `
function q(v) {
  if (v == null) return 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}
function n(v) {
  if (v == null || v === '') return 'NULL';
  const x = Number(v);
  return Number.isFinite(x) ? String(x) : 'NULL';
}
function b(v) { return v ? 'true' : 'false'; }
function ts(v) { return v ? q(v) : 'NULL'; }
function textArr(a) {
  const arr = Array.isArray(a) ? a.map(String).filter((x) => x !== '') : [];
  if (!arr.length) return "'{}'::text[]";
  return 'ARRAY[' + arr.map(q).join(',') + ']::text[]';
}
function numArr(a) {
  const arr = Array.isArray(a) ? a.map(Number).filter(Number.isFinite) : [];
  if (!arr.length) return "'{}'::numeric[]";
  return 'ARRAY[' + arr.join(',') + ']::numeric[]';
}
function jsonb(v) { return q(JSON.stringify(v == null ? null : v)) + '::jsonb'; }
function vec(a) {
  if (!Array.isArray(a) || !a.length) return 'NULL';
  const nums = a.map(Number);
  if (nums.some((x) => !Number.isFinite(x))) return 'NULL';
  return q('[' + nums.join(',') + ']') + '::vector(768)';
}

const cols = [
  'id','name','slug','barcode','brand_id','brand','category_id','category','category_path',
  'product_type','routine_step','form','finish','price','stroked_price','discount_percent',
  'save_amount','price_per_unit','price_unit','in_stock','stock','pre_order','allow_stock_out',
  'rating','reviews','sold','is_new','created_at','flash_deal','flash_deal_title','flash_deal_ends_at',
  'custom_size','sizes','size_values','size_units','colors','shades','shade_count','tags','spf',
  'pa_level','description','short_description','meta_description','custom_fields','custom_search',
  'free_from','ingredients','ingredient_tokens','search_text','content_hash',
  'embedding','concern_embedding','ingredients_embedding','updated_at',
];

const out = [];
for (const item of $input.all()) {
  const j = item.json || {};
  if (j.ok === false) {
    // Keep the pipeline shape valid; a no-op SQL means the failure is reported
    // without making the Postgres nodes throw on undefined.
    out.push({ json: { id: j.id, ok: false, error: j.error, productSql: 'SELECT 1;', facetsSql: 'SELECT 1;', termsSql: 'SELECT 1;' } });
    continue;
  }
  const r = j.row || {};
  const values = [
    n(r.id), q(r.name), q(r.slug), q(r.barcode), n(r.brand_id), q(r.brand), n(r.category_id), q(r.category), q(r.category_path),
    q(r.product_type), q(r.routine_step), textArr(r.form), textArr(r.finish), n(r.price), n(r.stroked_price), n(r.discount_percent),
    n(r.save_amount), n(r.price_per_unit), q(r.price_unit), b(r.in_stock), n(r.stock), b(r.pre_order), b(r.allow_stock_out),
    n(r.rating), n(r.reviews), n(r.sold), b(r.is_new), ts(r.created_at), b(r.flash_deal), q(r.flash_deal_title), ts(r.flash_deal_ends_at),
    q(r.custom_size), jsonb(r.sizes || []), numArr(r.size_values), textArr(r.size_units), textArr(r.colors), textArr(r.shades), n(r.shade_count), textArr(r.tags), n(r.spf),
    n(r.pa_level), q(r.description), q(r.short_description), q(r.meta_description), jsonb(r.custom_fields || {}), q(r.custom_search),
    textArr(r.free_from), q(r.ingredients), textArr(r.ingredient_tokens), q(r.search_text), q(r.content_hash),
    vec(j.search), vec(j.concern), vec(j.ingredients), 'now()',
  ];
  const updates = cols.filter((c) => c !== 'id').map((c) => c + '=EXCLUDED.' + c).join(', ');
  const productSql = 'INSERT INTO catalog_products (' + cols.join(',') + ') VALUES (' + values.join(',') + ') ON CONFLICT (id) DO UPDATE SET ' + updates + ';';

  const facets = Array.isArray(j.facets) ? j.facets : [];
  const facetVals = facets.map((f) => '(' + q(f.key) + ',' + q(f.label) + ',' + q(f.value) + ',' + q(f.norm) + ')');
  // One statement, no multi-statement string. The DELETE only removes rows that
  // are NOT in the new value set (disjoint from the INSERT), so an unchanged
  // facet can never be deleted-and-skipped; ON CONFLICT updates it in place.
  const facetsSql = facetVals.length
    ? 'WITH newvals(field_key,field_label,value,value_norm) AS (VALUES ' + facetVals.join(',') + '), ' +
      'del AS (DELETE FROM catalog_facets f WHERE f.product_id=' + n(r.id) +
      ' AND NOT EXISTS (SELECT 1 FROM newvals n WHERE n.field_key=f.field_key AND n.value_norm=f.value_norm)) ' +
      'INSERT INTO catalog_facets (product_id,field_key,field_label,value,value_norm) ' +
      'SELECT ' + n(r.id) + ',field_key,field_label,value,value_norm FROM newvals ' +
      'ON CONFLICT (product_id,field_key,value_norm) DO UPDATE SET value=EXCLUDED.value, field_label=EXCLUDED.field_label;'
    : 'DELETE FROM catalog_facets WHERE product_id=' + n(r.id) + ';';

  const terms = Array.isArray(j.terms) ? j.terms : [];
  // PK columns must not be NULL; empty strings are valid and never collide.
  const termRows = terms.map((t) => '(' + q(t.token) + ',' + q(t.kind) + ',' + q(t.field_key || '') + ',' + q(t.value || '') + ',' + n(t.weight || 1) + ')');
  const termsSql = termRows.length
    ? 'INSERT INTO catalog_terms (token_norm,kind,field_key,value,weight) VALUES ' + termRows.join(',') + ' ON CONFLICT DO NOTHING;'
    : 'SELECT 1;';

  out.push({ json: { id: r.id, ok: true, productSql, facetsSql, termsSql } });
}
return out;
`;

const RESPOND = `
let total = 0;
try { const b = $('Webhook').first().json.body ?? $('Webhook').first().json; total = Array.isArray(b.docs) ? b.docs.length : 0; } catch (e) {}
let rows = [];
try { rows = $('Build SQL').all().map((x) => x.json); } catch (e) {}
const ok = rows.filter((r) => r && r.ok).length;
const failed = rows.filter((r) => r && r.ok === false).map((r) => ({ id: r.id, error: r.error }));
return [{ json: { received: total, indexed: ok, failed } }];
`;

const nodes = [
  node({
    parameters: {
      path: 'catalog-index',
      httpMethod: 'POST',
      responseMode: 'lastNode',
      authentication: 'jwtAuth',
      options: {},
    },
    name: 'Webhook',
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position: pos(0, 0),
    webhookId: 'c1a7c0de-0000-4000-8000-000000000001',
    credentials: { jwtAuth: WEBHOOK_JWT_CRED },
  }),
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: VALIDATE },
    name: 'Validate',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(220, 0),
  }),
  node({
    parameters: {
      method: 'POST',
      url: '=https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
      authentication: 'predefinedCredentialType',
      nodeCredentialType: 'googlePalmApi',
      sendBody: true,
      specifyBody: 'json',
      jsonBody: '={{ JSON.stringify({ content: { parts: [{ text: $json.text }] }, taskType: "RETRIEVAL_DOCUMENT", outputDimensionality: 768 }) }}',
      options: { timeout: 15000, batching: { batch: { batchSize: 20, batchInterval: 200 } } },
    },
    name: 'Embed Texts',
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position: pos(440, 0),
    retryOnFail: true,
    maxTries: 2,
    waitBetweenTries: 500,
    onError: 'continueRegularOutput',
    credentials: { googlePalmApi: EMBED_CRED },
  }),
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: GROUP },
    name: 'Group Vectors',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(660, 0),
  }),
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: BUILD_SQL },
    name: 'Build SQL',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(880, 0),
  }),
  node({
    parameters: { operation: 'executeQuery', query: '={{ $json.productSql }}', options: {} },
    name: 'Upsert Products',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(1100, 0),
    onError: 'continueRegularOutput',
    credentials: { postgres: PG_CRED },
  }),
  node({
    parameters: { operation: 'executeQuery', query: "={{ $('Build SQL').item.json.facetsSql }}", options: {} },
    name: 'Replace Facets',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(1320, 0),
    onError: 'continueRegularOutput',
    credentials: { postgres: PG_CRED },
  }),
  node({
    parameters: { operation: 'executeQuery', query: "={{ $('Build SQL').item.json.termsSql }}", options: {} },
    name: 'Upsert Terms',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(1540, 0),
    onError: 'continueRegularOutput',
    credentials: { postgres: PG_CRED },
  }),
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: RESPOND },
    name: 'Respond',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(1760, 0),
  }),
];

const connections = {
  Webhook: { main: [[{ node: 'Validate', type: 'main', index: 0 }]] },
  Validate: { main: [[{ node: 'Embed Texts', type: 'main', index: 0 }]] },
  'Embed Texts': { main: [[{ node: 'Group Vectors', type: 'main', index: 0 }]] },
  'Group Vectors': { main: [[{ node: 'Build SQL', type: 'main', index: 0 }]] },
  'Build SQL': { main: [[{ node: 'Upsert Products', type: 'main', index: 0 }]] },
  'Upsert Products': { main: [[{ node: 'Replace Facets', type: 'main', index: 0 }]] },
  'Replace Facets': { main: [[{ node: 'Upsert Terms', type: 'main', index: 0 }]] },
  'Upsert Terms': { main: [[{ node: 'Respond', type: 'main', index: 0 }]] },
};

const wf = { name: 'catalog-index', nodes, connections, settings: { executionOrder: 'v1' } };
fs.writeFileSync(`${OUT}/catalogIndex.json`, JSON.stringify(wf, null, 2));
console.log('built catalog-index ->', `${OUT}/catalogIndex.json`);
console.log('embed credential:', EMBED_CRED.name, '| pg credential:', PG_CRED.name);
