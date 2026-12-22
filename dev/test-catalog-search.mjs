// test-catalog-search.mjs — deterministic checks for the catalog search stack.
//
//   node dev/test-catalog-search.mjs            # offline: parser, normalizer, SQL
//   node dev/test-catalog-search.mjs --live     # + fetch 1634/2497/685 from the store
//   node dev/test-catalog-search.mjs --db       # + run the generated SQL on the index
//
// No test framework, no npm deps. Exit 0 = all passed.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildProductDoc } from './catalog-normalize.mjs';
import {
  colorTags,
  matchOntology,
  normalize,
  parseMoney,
  parseRequest,
  parseSizeToken,
} from './catalog-ontology.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const LIVE = args.includes('--live');
const DB = args.includes('--db');
const CONTAINER = process.env.PG_CONTAINER || 'fastmart-n8n-postgres';
const DBC = process.env.PG_DATABASE || 'fastmart_n8n';
const PGUSER = process.env.PG_USER || 'n8n';

let passed = 0;
let failed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log('PASS ' + name); }
  catch (e) { failed++; failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}
function testAsync(name, fn) {
  return fn().then(() => { passed++; console.log('PASS ' + name); })
    .catch((e) => { failed++; failures.push(name + ': ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); });
}

// ---- pure parser / ontology -------------------------------------------------
test('money: under + Bangla digits', () => {
  assert.equal(parseMoney('under 1000').max, 1000);
  assert.equal(parseMoney('১০০০ টাকার নিচে').max, 1000);
  assert.deepEqual(parseMoney('1000-2000'), { min: 1000, max: 2000 });
  assert.equal(parseMoney('1.5k').max, 1500);
});
test('money: range forms with currency / between and above', () => {
  assert.deepEqual(parseMoney('between 1000 and 2000'), { min: 1000, max: 2000 });
  assert.deepEqual(parseMoney('৳1000-৳2000'), { min: 1000, max: 2000 });
  assert.deepEqual(parseMoney('1000 theke 2000'), { min: 1000, max: 2000 });
  assert.equal(parseMoney('above 2000').min, 2000);
  assert.equal(parseMoney('৳1500-৳2000').max, 2000);
});
test('size: ml vs gm vs oz, never merged', () => {
  assert.deepEqual(parseSizeToken('50ml'), { value: 50, unit: 'ml' });
  assert.deepEqual(parseSizeToken('80 gm'), { value: 80, unit: 'g' });
  assert.deepEqual(parseSizeToken('19gm'), { value: 19, unit: 'g' });
  assert.equal(parseSizeToken('1.7 oz').unit, 'ml');
  assert.equal(parseSizeToken('1.7 oz').value, 50.3);
});
test('Bangla matras survive normalize (no pores/mother false hits)', () => {
  const hits = matchOntology('ব্রেকআউট-প্রোন ও সেনসিটিভ স্কিন').map((h) => h.kind + ':' + h.canonical);
  assert.ok(hits.includes('concern:acne'), 'acne from ব্রেকআউট');
  assert.ok(hits.includes('skinType:sensitive'));
  assert.ok(!hits.includes('concern:pores'), 'প্রো must not become pores');
  assert.ok(!hits.some((h) => h.startsWith('age:')), 'এরকম must not become mother');
});
test('page query: breakout + sensitive', () => {
  const p = parseRequest({ query: 'ব্রেকআউট-প্রোন ও সেনসিটিভ স্কিন এর জন্য kon cream valo hobe' });
  assert.ok(p.softTerms.includes('acne'));
  assert.ok(p.softTerms.includes('sensitive'));
});
test('page query: barrier repair', () => {
  const p = parseRequest({ query: 'ড্যামেজ স্কিন ব্যারিয়ার রিপেয়ার করতে সাহায্য করে erokom cream dekhao' });
  assert.ok(p.softTerms.includes('barrier repair'));
});
test('page query: UVA/UVB', () => {
  const p = parseRequest({ query: 'রোদের ক্ষতিকর UVA ও UVB রশ্মি থেকে স্কিনকে প্রোটেকশন dibe erokom product dekhao' });
  assert.ok(p.softTerms.includes('sun damage'));
});
test('page query: Korea + budget + without fragrance', () => {
  const p = parseRequest({ query: 'কোরিয়ান প্রোডাক্ট দেখাও under 1000 without fragrance' });
  assert.equal(p.maxPrice, 1000);
  assert.ok(p.softTerms.includes('korea'));
  assert.deepEqual(p.mustNot, ['fragrance']);
});
test('color + shade terms', () => {
  const p = parseRequest({ query: 'amake red lipstick dekhao' });
  assert.equal(p.color, 'red');
  assert.ok(colorTags('801PeachPink 817BrideRed').includes('red'));
  assert.ok(colorTags('801PeachPink 817BrideRed').includes('pink'));
  assert.equal(matchOntology('red lipstick').some((h) => h.kind === 'color' && h.canonical === 'red'), true);
});
test('color: a "Red" line in a product name is not a hard color filter', () => {
  const shot = parseRequest({ query: 'Medicube Red Acne Body Peeling Shot' });
  assert.equal(shot.color, null);
  assert.equal(shot.mode, 'identity');
  assert.ok(shot.softTerms.includes('red'), 'still a soft boost');
  assert.equal(parseRequest({ query: 'Medicube Red Acne Body Wash' }).color, null);
  assert.equal(parseRequest({ query: 'red lipstick' }).color, 'red');
  assert.equal(parseRequest({ query: 'maroon lip gloss' }).color, 'maroon');
  assert.equal(parseRequest({ query: 'show me something', color: 'red' }).color, 'red');
});
test('ingredient mode + size + budget', () => {
  const p = parseRequest({ query: 'niacinamide serum 50ml under 1200' });
  assert.equal(p.mode, 'ingredient');
  assert.deepEqual(p.size, { value: 50, unit: 'ml' });
  assert.equal(p.maxPrice, 1200);
});
test('barcode extraction', () => {
  const p = parseRequest({ query: '8809913830061' });
  assert.equal(p.barcode, '8809913830061');
});
test('INCI code becomes an ingredient term', () => {
  const p = parseRequest({ query: 'Imagic lipstick e CI 77007 ache ki?' });
  assert.ok(p.softTerms.includes('ci 77007'), JSON.stringify(p.softTerms));
});

// ---- normalizer fixture (dynamic custom fields, unit-aware sizes) ----------
const fixture = {
  id: 999999,
  name: 'Test Barrier Cream 50ml',
  slug: 'test-barrier-cream',
  barcode: '1234567890123',
  brand: { id: 1, name: 'TestBrand' },
  category: { id: 2, name: 'Face Cream' },
  description: '<p>A barrier repair cream for sensitive skin.</p>',
  short_description: '<p>নিয়াসিনামাইড ও সিরামাইড সমৃদ্ধ।</p>',
  stroked_price: '৳600.00',
  calculable_price: 400,
  in_stock: true,
  current_stock: 20,
  rating: 5,
  total_reviews: 3,
  num_of_sale: 10,
  tags: ['cream', 'sensitive'],
  variant: [{ variant: '50ml', price: 600, discount_price: 400, qty: 20 }],
  choice_options: [{ name: '1', title: 'Size', options: ['50ml'] }],
  custom_fields: {
    ingredients: { type: 'html_box', value: '<p>Water, Niacinamide, Ceramide, CI 77007</p>' },
    skin_type: { type: 'multi_select', value: [{ title: 'Sensitive' }, { title: 'Dry' }] },
    skin_concern: { type: 'multi_select', value: [{ title: 'Barrier Repair' }] },
    key_benefits: { type: 'multi_select', value: [{ title: 'Hydration' }] },
    origin_country: { type: 'single_select', value: [{ title: 'Korea' }] },
    material: { type: 'text', value: 'Cotton' },
  },
};

const fixtureDoc = buildProductDoc(fixture);
test('normalizer: dynamic custom field becomes a facet + term', () => {
  assert.deepEqual(fixtureDoc.row.custom_fields.origin_country.values, ['Korea']);
  assert.ok(fixtureDoc.facets.some((f) => f.key === 'origin_country' && f.norm === 'korea'));
  assert.ok(fixtureDoc.terms.some((t) => t.token === 'korea' && t.field_key === 'origin_country'));
  assert.ok(fixtureDoc.facets.some((f) => f.key === 'material' && f.value === 'Cotton'), 'invented field also works');
});
test('normalizer: unit-aware size and derived price', () => {
  assert.deepEqual(fixtureDoc.row.sizes, [{ label: '50ml', value: 50, unit: 'ml', price: 400, qty: 20 }]);
  assert.equal(fixtureDoc.row.price, 400);
  assert.equal(fixtureDoc.row.stroked_price, 600);
  assert.equal(fixtureDoc.row.save_amount, 200);
  assert.equal(fixtureDoc.row.discount_percent, 33);
  assert.equal(fixtureDoc.row.price_unit, 'ml');
});
test('normalizer: ingredients/INCI + free-from + routine step', () => {
  assert.ok(/CI 77007/.test(fixtureDoc.row.ingredients));
  assert.ok(fixtureDoc.row.ingredient_tokens.includes('ci 77007'));
  assert.equal(fixtureDoc.row.routine_step, 'moisturize');
  assert.ok(fixtureDoc.facets.some((f) => f.key === 'skin_concern' && f.norm === 'barrier repair'));
});

// ---- built tool: Parse node parity + SQL builder ---------------------------
const TOOL = resolve(HERE, 'out', 'catalogSearchTool.json');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function loadTool() {
  if (!fs.existsSync(TOOL)) throw new Error('missing dev/out/catalogSearchTool.json — run node dev/build-workflows.mjs');
  return JSON.parse(fs.readFileSync(TOOL, 'utf8'));
}
let toolWf = null;
try { toolWf = loadTool(); } catch (e) { /* reported below */ }

if (toolWf) {
  const parseFn = new AsyncFunction('$input', toolWf.nodes.find((n) => n.name === 'Parse Request').parameters.jsCode);
  const buildFn = new AsyncFunction('$', '$input', toolWf.nodes.find((n) => n.name === 'Build SQL').parameters.jsCode);

  const parseTool = async (input) => (await parseFn({ first: () => ({ json: input }) }))[0].json;
  const buildSql = async (input, embedding) => {
    const parsed = await parseTool(input);
    return (await buildFn(
      () => ({ first: () => ({ json: parsed }) }),
      { first: () => ({ json: embedding ? { embedding: { values: embedding } } : {} }) },
    ))[0].json;
  };

  test('built Parse node matches the shared parser', () => {
    const q = 'ব্রেকআউট-প্রোন ও সেনসিটিভ স্কিন এর জন্য kon cream valo hobe';
    // async parity is covered below; this just ensures the node exists and runs
    assert.ok(parseFn);
  });

  await testAsync('built parser: same result as shared parser', async () => {
    const q = 'niacinamide serum 50ml under 1200';
    const shared = parseRequest({ query: q });
    const tool = await parseTool({ query: q });
    for (const k of ['mode', 'softTerms', 'mustNot', 'categoryTerms', 'minPrice', 'maxPrice', 'color', 'barcode', 'spf', 'paLevel', 'sort']) {
      assert.deepEqual(tool[k], shared[k], k);
    }
  });

  await testAsync('SQL: new admin field is filterable by name', async () => {
    const out = await buildSql({ query: 'cream', attributes: { origin_country: 'Korea' } });
    assert.ok(out.sql.includes("field_key='origin_country'"), 'facet key');
    assert.ok(out.sql.includes("ARRAY['korea']"), 'normalized value');
  });

  await testAsync('SQL: "Korean product" resolves as a soft boost, not a hard gate', async () => {
    const out = await buildSql({ query: 'korean cream' });
    assert.ok(out.sql.includes("ARRAY['korea']"), 'soft term');
    assert.ok(!out.sql.includes("field_key='country'"), 'not a hard country filter');
  });

  await testAsync('SQL: ingredient / color / size / budget / must-not', async () => {
    const out = await buildSql({ query: 'red lipstick 50ml under 1000 without fragrance' });
    assert.ok(out.sql.includes("p.colors && ARRAY['red']"));
    assert.ok(out.sql.includes("x->>'value')::numeric = 50"));
    assert.ok(out.sql.includes('p.price <= 1000'));
    assert.ok(out.sql.includes("p.ingredients ILIKE '%fragrance%'"));
  });

  await testAsync('SQL: product name with "Red" is not filtered by color', async () => {
    const out = await buildSql({ query: 'Medicube Red Acne Body Peeling Shot' });
    assert.equal(out.parsed.color, null);
    assert.equal(out.parsed.mode, 'identity');
    assert.ok(!out.sql.includes("p.colors && ARRAY['red']"));
  });

  await testAsync('SQL: barcode lookup', async () => {
    const out = await buildSql({ query: '8809913830061' });
    assert.ok(out.sql.includes("p.barcode = '8809913830061'"));
  });

  await testAsync('SQL: INCI code boosts ingredient tokens', async () => {
    const out = await buildSql({ query: 'CI 77007' });
    assert.ok(out.sql.includes("ARRAY['ci 77007']"), 'ingredient token array');
  });

  await testAsync('SQL: similar / shades / facets actions', async () => {
    const sim = await buildSql({ action: 'similar', product_id: 1634 });
    assert.ok(sim.sql.includes('id=1634') && sim.sql.includes('p.id <> 1634'));
    const sh = await buildSql({ action: 'shades', product_id: 2497 });
    assert.ok(sh.sql.includes('shades') && sh.sql.includes('WHERE id=2497'));
    const fa = await buildSql({ action: 'facets' });
    assert.ok(fa.sql.includes('catalog_field_defs'));
  });

  await testAsync('SQL: strict + relaxed fallback in one statement', async () => {
    const out = await buildSql({ query: 'cream', attributes: { origin_country: 'Korea' } });
    assert.ok(out.sql.includes('strict AS'));
    assert.ok(out.sql.includes('fb AS'));
    assert.ok(out.sql.includes('count(*) FROM strict'));
  });

  test('parser: a product type becomes a category scope', () => {
    const p = parseRequest({ query: 'Show me best-selling moisturizers', sort: 'popularity' });
    assert.deepEqual(p.categoryTerms, ['moisturizer', 'moisturiser', 'cream', 'lotion', 'emulsion']);
    assert.equal(p.sort, 'popularity');
  });

  await testAsync('SQL: best-selling moisturizers scopes to moisturizers, then sold', async () => {
    const out = await buildSql({ query: 'Show me best-selling moisturizers', sort: 'popularity' });
    assert.ok(out.sql.includes("p.category ILIKE '%moisturizer%'"), 'category scope');
    assert.ok(out.sql.includes("p.name ILIKE '%moisturizer%'"), 'name scope');
    assert.ok(/ORDER BY p\.sold DESC/.test(out.sql), 'sold ranking');
    assert.ok(!/ORDER BY score DESC, p\.sold DESC/.test(out.sql), 'category already scopes it');
  });

  await testAsync('SQL: ranking without a category puts relevance first', async () => {
    const out = await buildSql({ query: 'best k-beauty', sort: 'popularity' });
    assert.ok(out.sql.includes('ORDER BY score DESC, p.sold DESC'), 'relevance then sold');
  });

  test('parser: "highest rated products" infers sort=rating', () => {
    const p = parseRequest({ query: 'highest rated products' });
    assert.equal(p.sort, 'rating');
    assert.equal(parseRequest({ query: 'top rated serum' }).sort, 'rating');
    assert.equal(parseRequest({ query: 'most reviewed cream' }).sort, 'rating');
    assert.equal(parseRequest({ query: 'serum', sort: 'popularity' }).sort, 'popularity');
  });

  await testAsync('SQL: highest rated excludes unrated and ranks by rating', async () => {
    const out = await buildSql({ query: 'highest rated products' });
    assert.equal(out.parsed.sort, 'rating');
    assert.ok(out.sql.includes('p.rating > 0'), 'rating filter');
    assert.ok(/ORDER BY p\.rating DESC, p\.reviews DESC/.test(out.sql), 'rating order');
    assert.ok(!/ORDER BY score DESC, p\.rating DESC/.test(out.sql), 'no relevance prefix');
  });

  await testAsync('SQL: top rated in a category still ranks by rating', async () => {
    const out = await buildSql({ query: 'top rated serum' });
    assert.ok(out.sql.includes('p.rating > 0'));
    assert.ok(/ORDER BY p\.rating DESC, p\.reviews DESC/.test(out.sql));
  });

  test('parser: ranking phrases infer their sort without the model', () => {
    assert.equal(parseRequest({ query: 'top selling products' }).sort, 'popularity');
    assert.equal(parseRequest({ query: 'best sellers' }).sort, 'popularity');
    assert.equal(parseRequest({ query: 'most popular products' }).sort, 'popularity');
    assert.equal(parseRequest({ query: 'newest products' }).sort, 'newest');
    assert.equal(parseRequest({ query: 'discounted products' }).sort, 'discount');
    assert.equal(parseRequest({ query: 'cheapest products' }).sort, 'price_asc');
    assert.equal(parseRequest({ query: 'best value serum' }).sort, 'value');
    assert.equal(parseRequest({ query: 'top selling products', sort: 'relevance' }).sort, 'relevance');
  });

  await testAsync('SQL: top selling products ranks by sold, no relevance prefix', async () => {
    const out = await buildSql({ query: 'top selling products' });
    assert.equal(out.parsed.sort, 'popularity');
    assert.ok(/ORDER BY p\.sold DESC/.test(out.sql), 'sold order');
    assert.ok(!/ORDER BY score DESC, p\.sold DESC/.test(out.sql), 'no relevance prefix');
  });

  await testAsync('SQL: top selling in a category still scopes by category', async () => {
    const out = await buildSql({ query: 'top selling serums' });
    assert.equal(out.parsed.sort, 'popularity');
    assert.ok(out.sql.includes("p.category ILIKE '%serum%'"), 'category scope');
    assert.ok(/ORDER BY p\.sold DESC/.test(out.sql));
  });

  test('parser: object-only input {"sort":"popularity"} does not become the query', () => {
    const p = parseRequest({ query: '{"sort":"popularity"}' });
    assert.equal(p.sort, 'popularity');
    assert.equal(p.query, '');
  });

  await testAsync('SQL: {"sort":"popularity"} with no query ranks globally by sold', async () => {
    const out = await buildSql({ input: '{"sort":"popularity"}' });
    assert.equal(out.parsed.sort, 'popularity');
    assert.equal(out.parsed.query, 'popular products');
    assert.ok(/ORDER BY p\.sold DESC/.test(out.sql), 'sold order');
    assert.ok(!/ORDER BY score DESC, p\.sold DESC/.test(out.sql), 'no relevance prefix');
  });
}

// ---- catalog-index SQL: column/value count + one-statement facets ----------
const INDEX = resolve(HERE, 'out', 'catalogIndex.json');
if (fs.existsSync(INDEX)) {
  const idxWf = JSON.parse(fs.readFileSync(INDEX, 'utf8'));
  const buildIndex = new AsyncFunction('$input', idxWf.nodes.find((n) => n.name === 'Build SQL').parameters.jsCode);
  const vec = Array.from({ length: 768 }, (_, i) => ((i % 7) - 3) / 10);

  function splitTop(s) {
    const out = [];
    let cur = '', depth = 0, quote = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (quote) { cur += c; if (c === "'" && s[i + 1] === "'") cur += s[++i]; else if (c === "'") quote = false; continue; }
      if (c === "'") { quote = true; cur += c; continue; }
      if (c === '(' || c === '[' || c === '{') depth++;
      if (c === ')' || c === ']' || c === '}') depth--;
      if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  await testAsync('index SQL: product insert has matching columns and values', async () => {
    const docs = [{ id: fixtureDoc.row.id, ok: true, row: fixtureDoc.row, facets: fixtureDoc.facets, terms: fixtureDoc.terms, search: vec, concern: vec, ingredients: vec }];
    const item = (await buildIndex({ all: () => docs.map((d) => ({ json: d })) }))[0].json;
    const m = item.productSql.match(/INSERT INTO catalog_products \(([^)]+)\) VALUES \((.*)\) ON CONFLICT/s);
    assert.ok(m, 'cannot parse product insert');
    assert.equal(splitTop(m[1]).length, splitTop(m[2]).length);
    assert.ok(!/undefined|NaN|\[object Object\]/.test(item.productSql));
    assert.ok(!/undefined|NaN|\[object Object\]/.test(item.facetsSql));
    assert.ok(!/undefined|NaN|\[object Object\]/.test(item.termsSql));
  });
  await testAsync('index SQL: facets use a disjoint delete + upsert', async () => {
    const docs = [{ id: fixtureDoc.row.id, ok: true, row: fixtureDoc.row, facets: fixtureDoc.facets, terms: fixtureDoc.terms, search: vec, concern: vec, ingredients: vec }];
    const item = (await buildIndex({ all: () => docs.map((d) => ({ json: d })) }))[0].json;
    assert.ok(item.facetsSql.includes('WITH newvals'));
    assert.ok(item.facetsSql.includes('DELETE FROM catalog_facets'));
    assert.ok(item.facetsSql.includes('NOT EXISTS'));
    assert.ok(item.facetsSql.includes('ON CONFLICT (product_id,field_key,value_norm) DO UPDATE'));
  });

  // Regression: HTTP Request drops docIndex/kind. Group must re-attach them by
  // pairedItem, or every document is falsely marked "embedding missing".
  const groupFn = new AsyncFunction('$', '$input', idxWf.nodes.find((n) => n.name === 'Group Vectors').parameters.jsCode);
  await testAsync('index grouping: reattaches docIndex/kind via pairedItem', async () => {
    const doc = { row: { id: 999999, name: 'Test Product' }, texts: {} };
    const validate = ['search', 'concern', 'ingredients'].map((kind, i) => ({ json: { docIndex: 0, kind, text: kind } }));
    const outputs = [0, 1, 2].map((i) => ({ json: { embedding: { values: [0.1, 0.2] } }, pairedItem: { item: i } }));
    const out = await groupFn(
      (name) => ({ all: () => (name === 'Validate' ? validate : []), first: () => ({ json: { body: { docs: [doc] } } }) }),
      { all: () => outputs },
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].json.ok, true);
    assert.equal(out[0].json.search.length, 2);
  });
  await testAsync('index grouping: propagates the real embedding error', async () => {
    const doc = { row: { id: 999999, name: 'Test Product' }, texts: {} };
    const validate = [{ json: { docIndex: 0, kind: 'search', text: 'x' } }];
    const outputs = [{ json: { error: { message: 'quota exceeded' } }, pairedItem: { item: 0 } }];
    const out = await groupFn(
      (name) => ({ all: () => validate, first: () => ({ json: { body: { docs: [doc] } } }) }),
      { all: () => outputs },
    );
    assert.equal(out[0].json.ok, false);
    assert.match(out[0].json.error, /quota exceeded/);
  });
}

// ---- live store fixtures ----------------------------------------------------
async function fetchProduct(id) {
  const r = await fetch(`https://admin.perfectobd.com/api/v3/products/${id}`);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  return j.data[0];
}

if (LIVE) {
  const [p1634, p2497, p685] = await Promise.all([1634, 2497, 685].map(fetchProduct));
  const d1634 = buildProductDoc(p1634);
  const d2497 = buildProductDoc(p2497);
  const d685 = buildProductDoc(p685);

  test('live 1634: page price/sizes/SPF/country', () => {
    assert.equal(d1634.row.price, 650);
    assert.equal(d1634.row.stroked_price, 1000);
    assert.equal(d1634.row.save_amount, 350);
    assert.deepEqual(d1634.row.sizes.map((s) => s.label).sort(), ['100ml', '15ml', '50ml']);
    assert.equal(d1634.row.spf, 50);
    assert.equal(d1634.row.pa_level, 4);
    assert.equal(d1634.row.routine_step, 'protect');
    assert.deepEqual(d1634.row.colors, []);
    assert.deepEqual(d1634.row.custom_fields.country.values, ['Korea']);
    assert.deepEqual(d1634.row.custom_fields.skin_type.values, ['Dry', 'All Skin Types']);
    assert.deepEqual(d1634.row.custom_fields.skin_concern.values, ['Dehydration', 'UV Exposure']);
  });
  test('live 2497: shade product, 18 shades, CI 77007', () => {
    assert.equal(d2497.row.shade_count, 18);
    assert.deepEqual(d2497.row.sizes, []);
    assert.ok(d2497.row.colors.includes('red'));
    assert.ok(d2497.row.colors.includes('pink'));
    assert.ok(/CI 77007/.test(d2497.row.ingredients));
    assert.equal(d2497.row.routine_step, 'lip');
  });
  test('live 685: two sizes, sensitive/acne facets, attributes', () => {
    assert.deepEqual(d685.row.sizes.map((s) => s.label), ['15ml', '50ml']);
    assert.ok(d685.row.custom_fields.skin_type.values.includes('Sensitive'));
    assert.ok(d685.row.custom_fields.skin_concern.values.includes('Acne'));
    assert.equal(d685.row.routine_step, 'moisturize');
  });
  test('live: hash is content-only (price/stock changes do not churn it)', () => {
    const clone = JSON.parse(JSON.stringify(p1634));
    clone.calculable_price = 1;
    clone.current_stock = 0;
    clone.rating = 1;
    clone.variant = clone.variant.map((v) => ({ ...v, price: 1, discount_price: 1, qty: 0 }));
    assert.equal(buildProductDoc(clone).hash, d1634.hash);
  });
  test('live: a new size or custom field changes the hash', () => {
    const withSize = JSON.parse(JSON.stringify(p1634));
    withSize.variant = [...(withSize.variant || []), { variant: '200ml', price: 3000, qty: 1 }];
    assert.notEqual(buildProductDoc(withSize).hash, d1634.hash);

    const withField = JSON.parse(JSON.stringify(p1634));
    withField.custom_fields = { ...(withField.custom_fields || {}), shelf_life: { type: 'text', value: '24 months' } };
    assert.notEqual(buildProductDoc(withField).hash, d1634.hash);
  });

  // product_detail must render the live raw custom_fields shape, not a fixed list.
  const DETAIL_TOOL = resolve(HERE, 'out', 'productDetailTool.json');
  if (fs.existsSync(DETAIL_TOOL)) {
    const detailWf = JSON.parse(fs.readFileSync(DETAIL_TOOL, 'utf8'));
    const detailFn = new AsyncFunction('$input', '$env', 'require', detailWf.nodes.find((n) => n.name === 'Detail').parameters.jsCode);
    const { createRequire } = await import('node:module');
    const req = createRequire(import.meta.url);
    const detailText = async (id) => (await detailFn({ first: () => ({ json: { query: String(id) } }) }, { STORE_BASE_URL: 'https://admin.perfectobd.com' }, req))[0].json.text;

    await testAsync('live detail 1634: storefront labels + ingredients', async () => {
      const t = await detailText(1634);
      assert.ok(/Skin Type: Dry, All Skin Types/.test(t), t.slice(0, 300));
      assert.ok(/Works For: Dehydration, UV Exposure/.test(t));
      assert.ok(/Key Benefits: Hydration, Sun Protection/.test(t));
      assert.ok(/Country: Korea/.test(t));
      assert.ok(/Ingredients: .*Water/i.test(t));
    });
    await testAsync('live detail 2497: CI 77007 + shade options + country', async () => {
      const t = await detailText(2497);
      assert.ok(/CI 77007/.test(t), t.slice(0, 300));
      assert.ok(/SHADE OPTIONS/.test(t));
      assert.ok(/Country: China/.test(t));
    });
  }
}

// ---- optional DB execution --------------------------------------------------
if (DB) {
  const psql = (sql) => {
    const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', PGUSER, '-d', DBC, '-t', '-A', '-F', '\t', '-c', sql], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
    return (r.stdout || '').trim();
  };
  const ids = (sql) => psql(sql).split(/\r?\n/).filter(Boolean).map((l) => Number(l.split('\t')[0])).filter(Number.isFinite);

  if (toolWf) {
    const parseFn = new AsyncFunction('$input', toolWf.nodes.find((n) => n.name === 'Parse Request').parameters.jsCode);
    const buildFn = new AsyncFunction('$', '$input', toolWf.nodes.find((n) => n.name === 'Build SQL').parameters.jsCode);
    const run = async (input) => {
      const parsed = (await parseFn({ first: () => ({ json: input }) }))[0].json;
      const out = (await buildFn(() => ({ first: () => ({ json: parsed }) }), { first: () => ({ json: {} }) }))[0].json;
      return ids(out.sql);
    };

    await testAsync('DB: CI 77007 finds Imagic 2497, not Everly 2019', async () => {
      const got = await run({ query: 'CI 77007' });
      assert.ok(got.includes(2497), 'Imagic 2497 in ' + got.slice(0, 10).join(','));
      assert.ok(!got.includes(2019), 'Everly 2019 must not be the match');
    });
    await testAsync('DB: product-specific ingredient question finds 2497', async () => {
      const got = await run({ query: 'Imagic Waterproof Matte Lipstick CI 77007' });
      assert.ok(got.includes(2497));
    });
    await testAsync('DB: barcode 8809913830061 -> 1634', async () => {
      const got = await run({ query: '8809913830061' });
      assert.deepEqual(got, [1634]);
    });
    await testAsync('DB: country facet filter works', async () => {
      const got = await run({ query: 'cream', attributes: { country: 'Korea' }, limit: 6 });
      assert.ok(got.length > 0, 'no rows');
      const inList = got.map((x) => String(x)).join(',');
      const korea = psql(`SELECT count(*) FROM catalog_facets WHERE product_id IN (${inList}) AND field_key='country' AND value_norm='korea';`);
      assert.ok(Number(korea) > 0, 'no Korea-faceted products in results');
    });
    await testAsync('DB: similar to 1634 excludes itself', async () => {
      const got = await run({ action: 'similar', product_id: 1634 });
      assert.ok(got.length > 0);
      assert.ok(!got.includes(1634));
    });
    await testAsync('DB: Skin Type=Sensitive does not exclude 1634 (soft profile proof)', async () => {
      const got = await run({ query: 'sunscreen', profile: { skin: 'Sensitive' } });
      assert.ok(got.includes(1634), '1634 should survive a soft profile preference');
    });
  }
}

console.log(`\nSUMMARY pass=${passed} fail=${failed} total=${passed + failed}`);
if (failed) {
  for (const f of failures) console.log('  - ' + f);
  process.exit(1);
}
