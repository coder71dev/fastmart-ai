// catalog-search-tool-code.mjs — the self-contained JS that becomes the
// search_catalog n8n Code nodes. Kept out of build-workflows.mjs so it reads
// like code, and shared as String.raw so regex escapes survive verbatim.
//
// PARSE_CODE gets the ontology injected at build time (see build-workflows.mjs).
// The runtime is deliberately dependency-free: it only uses $input/$/require.

export const PARSE_CODE = String.raw`
const ONTOLOGY = __ONTOLOGY__;
const LABEL_MAP = __LABEL_MAP__;

function normalize(s) {
  return String(s == null ? '' : s)
    .replace(/[০-৯]/g, function (d) { return ({'০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9'})[d] || d; })
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}+.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function splitWords(s) {
  return String(s == null ? '' : s).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Za-z])(\d)/g, '$1 $2').replace(/(\d)([A-Za-z])/g, '$1 $2');
}
function stripHtml(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}
function toNumber(n, suffix) {
  var v = parseFloat(String(n).replace(/[^\d.]/g, ''));
  if (!isFinite(v)) return null;
  if (suffix && /^(k|হাজার|thousand)$/i.test(suffix)) v *= 1000;
  return v;
}
function parseMoney(text) {
  var raw = String(text == null ? '' : text).replace(/[০-৯]/g, function (d) { return ({'০':'0','১':'1','২':'2','৩':'3','৪':'4','৫':'5','৬':'6','৭':'7','৮':'8','৯':'9'})[d] || d; });
  var norm = raw.replace(/(\d),(\d)/g, '$1$2').replace(/(\d),(\d)/g, '$1$2');
  var min = null, max = null;
  var range = norm.match(/(?:between\s+)?(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(?:k|হাজার|thousand)?\s*(?:-|–|to|theke|and)\s*(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i);
  if (range) { var a = toNumber(range[1], range[3]); var b = toNumber(range[2], range[3]); if (a && b) { min = Math.min(a,b); max = Math.max(a,b); } }
  if (max == null) { var after = norm.match(/(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?\s*(?:taka|টাকা|৳)?(?:র)?\s*(?:er\s+)?(?:niche|নিচে|kom|কম)/i); if (after) max = toNumber(after[1], after[2]); }
  if (max == null) { var u = norm.match(/(?:under|below|less than|niche|নিচে|কম|within)\s*(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i); if (u) max = toNumber(u[1], u[2]); }
  if (min == null && max == null) { var singleK = norm.match(/(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)\b/i); if (singleK) { var kv = toNumber(singleK[1], singleK[2]); if (kv) { min = kv; max = kv; } } }
  if (max == null) { var o = norm.match(/(?:over|above|more than|beshi|বেশি)\s*(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i); if (o) min = toNumber(o[1], o[2]); }
  if (min == null && max == null) { var s = norm.match(/(?:৳|bdt|taka|tk)\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i) || norm.match(/(\d+(?:\.\d+)?)\s*(?:৳|bdt|taka|tk)/i); if (s) { var v = toNumber(s[1], s[2]); if (v) { min = v; max = v; } } }
  return { min: min, max: max };
}
function parseSizeToken(text) {
  var m = String(text == null ? '' : text).match(/(\d+(?:\.\d+)?)\s*(ml|m\s*l|millilit(?:er|re)s?|g|gm|gms|gram(?:s)?|oz|ounce(?:s)?|pc|pcs|piece(?:s)?)\b/i);
  if (!m) return null;
  var unit = m[2].toLowerCase().replace(/\s+/g, '');
  if (/^(ml|millilit)/.test(unit)) unit = 'ml';
  else if (/^(g|gm|gms|gram)/.test(unit)) unit = 'g';
  else if (/^oz|ounce/.test(unit)) unit = 'oz';
  else unit = 'pc';
  var value = parseFloat(m[1]);
  if (unit === 'oz') { value = Math.round(value * 29.5735 * 10) / 10; unit = 'ml'; }
  return { value: value, unit: unit };
}
function parseSpfPa(text) {
  var s = String(text == null ? '' : text);
  var spf = s.match(/\bspf\s*(\d{1,2})\+?/i);
  var pa = s.match(/\bpa\s*(\+{1,4})/i);
  return { spf: spf ? parseInt(spf[1], 10) : null, pa: pa ? pa[1].length : null };
}
function colorTags(text) {
  var hay = ' ' + normalize(splitWords(text)) + ' ';
  var out = [];
  for (var canonical in ONTOLOGY.color) {
    var phrases = ONTOLOGY.color[canonical];
    for (var i = 0; i < phrases.length; i++) {
      if (hay.indexOf(' ' + normalize(phrases[i]) + ' ') >= 0) { out.push(canonical); break; }
    }
  }
  return out;
}

var ONT_INDEX = (function () {
  var out = [];
  for (var kind in ONTOLOGY) {
    if (kind === 'negation') continue;
    var group = ONTOLOGY[kind];
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    for (var canonical in group) {
      var phrases = group[canonical];
      if (!Array.isArray(phrases)) continue;
      for (var i = 0; i < phrases.length; i++) out.push({ kind: kind, canonical: canonical, phrase: normalize(phrases[i]) });
    }
  }
  out.sort(function (a, b) { return b.phrase.length - a.phrase.length; });
  return out;
})();

function matchOntology(text) {
  var hay = ' ' + normalize(text) + ' ';
  var hits = [], seen = {};
  for (var i = 0; i < ONT_INDEX.length; i++) {
    var e = ONT_INDEX[i];
    if (!e.phrase) continue;
    var key = e.kind + ':' + e.canonical;
    if (seen[key]) continue;
    if (hay.indexOf(' ' + e.phrase + ' ') >= 0 || (e.phrase.length >= 8 && hay.indexOf(e.phrase) >= 0)) {
      seen[key] = 1;
      hits.push({ kind: e.kind, canonical: e.canonical });
    }
  }
  return hits;
}

function normalizeKey(k) {
  return String(k == null ? '' : k).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function resolveOntology(p) {
  var hits = matchOntology(p.query);
  var terms = [];
  var seen = {};
  var qColors = colorTags(p.query);
  // A color word inside a product/line name ("Medicube Red Acne Body Peeling
  // Shot") is not a color filter. Only treat an inferred color as a hard
  // filter when the customer is shopping a color-variable category.
  var colorShopping = /\bcolou?r\b|\b(?:lipsticks?|lip gloss(?:es)?|lip liners?|lip tints?|lip oils?|lip balms?|liquid lips?|blush(?:es)?|eyeshadow|eye shadow|eyeliners?|mascara|foundations?|concealers?|primers?|highlighters?|bronzers?|contours?|nail polish|nail paint|kajal|kohl|লিপস্টিক|লিপ গ্লস|ব্লাশ|আইশ্যাডো)\b/i.test(p.query);
  function add(t) { var n = normalize(t); if (n && !seen[n]) { seen[n] = 1; terms.push(n); } }
  for (var i = 0; i < hits.length; i++) {
    var h = hits[i];
    if (h.kind === 'freeFrom' || h.kind === 'negation' || h.kind === 'color') continue;
    if (h.canonical === 'redness' && qColors.indexOf('red') >= 0) continue;
    if (h.kind === 'concern' || h.kind === 'skinType' || h.kind === 'ingredient' || h.kind === 'country') add(h.canonical);
  }
  if (p.profile && typeof p.profile === 'object') {
    var profHits = matchOntology([p.profile.skin, p.profile.concern].filter(Boolean).join(' '));
    for (var j = 0; j < profHits.length; j++) {
      var ph = profHits[j];
      if (ph.kind === 'skinType' || ph.kind === 'concern' || ph.kind === 'ingredient') add(ph.canonical);
    }
    var budget = parseMoney(String(p.profile.budget || ''));
    if (p.minPrice == null && budget.min != null) p.minPrice = budget.min;
    if (p.maxPrice == null && budget.max != null) p.maxPrice = budget.max;
  }
  var inci = p.query.match(/\bCI\s*\d{3,6}\b/gi) || [];
  for (var ci = 0; ci < inci.length; ci++) add(normalize(inci[ci]));
  if (p.color) add(p.color);
  for (var c = 0; c < qColors.length; c++) { add(qColors[c]); if (!p.color && (p.explicitColor || colorShopping)) p.color = qColors[c]; }
  for (var k = 0; k < hits.length; k++) {
    var fh = hits[k];
    if (fh.kind !== 'freeFrom') continue;
    add(fh.canonical);
    var excluded = { 'fragrance-free': 'fragrance', 'alcohol-free': 'alcohol', 'paraben-free': 'paraben', 'sulfate-free': 'sulfate', 'oil-free': 'oil', 'silicone-free': 'silicone' }[fh.canonical];
    if (excluded) p.mustNot.push(excluded);
  }
  var negRe = /(?:without|no|not|free from|free of|ছাড়া|ছারা)\s+([\p{L}\p{N}][\p{L}\p{N}\s-]{1,40})/giu;
  var m;
  while ((m = negRe.exec(p.query))) {
    var term = m[1].trim().replace(/\s+(?:please|pls|diyo|dao|chai|lagbe)$/i, '').trim();
    if (term) p.mustNot.push(term);
  }
  if (!p.size) p.size = parseSizeToken(p.query);
  p.mustNot = p.mustNot.map(function (x) { return String(x).trim(); }).filter(function (x, idx, arr) { return x && arr.indexOf(x) === idx; });
  p.softTerms = terms;
  var productNameLike = /(?:^|\s)(?:[A-Z0-9][\w&'’.-]*)(?:\s+[A-Z0-9][\w&'’.-]*){2,}/.test(p.query);
  var mode = 'generic';
  if (p.action === 'similar') mode = 'similar';
  else if (hits.some(function (h) { return h.kind === 'ingredient'; })) mode = 'ingredient';
  else if (/\b(best|top|new|cheap|popular|discount|deal|offer)\b/i.test(p.query)) mode = 'ranking';
  else if (productNameLike) mode = 'identity';
  else if (p.category) mode = 'category';
  p.mode = mode;
  var expanded = [p.query].concat(terms);
  p.embedText = expanded.join(' ').replace(/\s+/g, ' ').trim();
  return p;
}

function parseRequest(raw) {
  var obj = raw;
  if (typeof raw === 'string') {
    var s = raw.trim();
    if (s.charAt(0) === '{' || s.charAt(0) === '[') { try { obj = JSON.parse(s); } catch (e) { obj = { query: s }; } }
    else obj = { query: s };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = { query: String(obj == null ? '' : obj) };
  if (typeof obj.query === 'string' && /^[\[{]/.test(obj.query.trim())) {
    var rawQ = obj.query;
    try {
      var inner = JSON.parse(rawQ);
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        // If the inner JSON carries no text field (e.g. {"sort":"popularity"}),
        // do NOT keep the JSON text as the search query — that turned a pure
        // ranking into a semantic search and returned non-top-sellers (live
        // 2026-12-17: search_catalog({"sort":"popularity"}) gave sold=10 items).
        var hasText = ['query', 'input', 'message', 'task', 'request'].some(function (k) { return inner[k] != null && inner[k] !== ''; });
        obj = Object.assign({}, obj, inner);
        if (!hasText) {
          obj.query = '';
          ['input', 'message', 'task', 'request'].forEach(function (k) {
            if (typeof obj[k] === 'string' && obj[k].trim() === String(rawQ).trim()) obj[k] = '';
          });
        }
      }
    } catch (e) {}
  }
  function pick() {
    for (var i = 0; i < arguments.length; i++) { var v = obj[arguments[i]]; if (v != null && v !== '') return v; }
    return null;
  }
  var query = String(pick('query', 'input', 'message', 'task', 'request') || '').trim();
  var action = String(pick('action') || 'search').toLowerCase();
  // Ranking wording carries the sort intent in the query itself — don't rely
  // on the model passing sort. An explicit sort still wins below.
  var inferredSort = 'relevance';
  if (/\b(?:highest|top|best|most)[\s-]+(?:rated|rating|reviewed|reviews?)\b|\bsort(?:ed)?\s+by\s+rating\b/i.test(query)) inferredSort = 'rating';
  else if (/\b(?:best|top|most)[\s-]*(?:sell(?:ing|ers?)|sold)\b|\b(?:most|top)\s+popular\b|\bpopular\s+(?:products?|items?)\b|\btrending\b/i.test(query)) inferredSort = 'popularity';
  else if (/\b(?:newest|latest|new arrivals?|just arrived|new products?)\b/i.test(query)) inferredSort = 'newest';
  else if (/\b(?:discounted|discount|on sale|flash sale|sale (?:products?|items?|ones?))\b/i.test(query)) inferredSort = 'discount';
  else if (/\b(?:cheapest|lowest price|lowest priced)\b/i.test(query)) inferredSort = 'price_asc';
  else if (/\b(?:best value|value for money)\b/i.test(query)) inferredSort = 'value';
  // A product-type word in the query is a real scope, not just a ranking hint.
  // Without this, sort=popularity returns the store's best-selling cosmetics
  // regardless of "moisturizer" (verified live 2026-11-29).
  var CATEGORY_HINTS = [
    [/\b(moisturi[sz]ers?|moisturi[sz]ing|cream|lotions?|emulsions?)\b/i, ['moisturizer', 'moisturiser', 'cream', 'lotion', 'emulsion']],
    [/\b(cleansers?|face wash|facewash|cleansing foam)\b/i, ['cleanser', 'face wash', 'facewash', 'cleansing']],
    [/\btoners?\b/i, ['toner']],
    [/\b(serums?|essences?|ampoules?)\b/i, ['serum', 'essence', 'ampoule']],
    [/\b(sunscreens?|sunblocks?|sun cream|spf)\b/i, ['sunscreen', 'sunblock', 'sun cream']],
    [/\b(eye cream|eye serum|eye care)\b/i, ['eye cream', 'eye serum', 'eye care']],
    [/\blipsticks?\b/i, ['lipstick']],
    [/\blip gloss\b/i, ['lip gloss']],
    [/\blip balm\b/i, ['lip balm']],
    [/\blip liner\b/i, ['lip liner']],
    [/\blip tint\b/i, ['lip tint']],
    [/\b(shampoos?|conditioners?)\b/i, ['shampoo', 'conditioner']],
    [/\b(body lotion|body wash|body cream|body butter)\b/i, ['body lotion', 'body wash', 'body cream', 'body butter']],
    [/\b(sheet mask|face mask)\b/i, ['sheet mask', 'face mask']],
    [/\b(foundation|concealer|primer|blush|highlighter|eyeliner|mascara|eyeshadow)\b/i, ['foundation', 'concealer', 'primer', 'blush', 'highlighter', 'eyeliner', 'mascara', 'eyeshadow']],
    [/\bpowders?\b/i, ['powder']],
    [/\b(fragrance|perfume)\b/i, ['fragrance', 'perfume']],
  ];
  var categoryTerms = [];
  var seenCat = {};
  for (var ci = 0; ci < CATEGORY_HINTS.length; ci++) {
    if (!CATEGORY_HINTS[ci][0].test(query)) continue;
    for (var cj = 0; cj < CATEGORY_HINTS[ci][1].length; cj++) {
      var ct = CATEGORY_HINTS[ci][1][cj];
      if (!seenCat[ct]) { seenCat[ct] = 1; categoryTerms.push(ct); }
    }
  }
  var attributes = {};
  var rawAttrs = obj.attributes && typeof obj.attributes === 'object' ? obj.attributes : {};
  for (var key in rawAttrs) {
    var k = normalizeKey(key);
    var v = rawAttrs[key];
    if (!k || v == null || v === '') continue;
    attributes[k] = Array.isArray(v) ? v.map(String) : [String(v)];
  }
  ['skin_type', 'skin_concern', 'key_benefits', 'country'].forEach(function (k) {
    if (obj[k] != null && obj[k] !== '') attributes[k] = Array.isArray(obj[k]) ? obj[k].map(String) : [String(obj[k])];
  });
  if (obj.benefit) attributes.key_benefits = Array.isArray(obj.benefit) ? obj.benefit.map(String) : [String(obj.benefit)];
  var mustNot = [].concat(obj.must_not || obj.mustNot || []).filter(function (x) { return x != null && x !== ''; }).map(String);
  var profile = obj.profile && typeof obj.profile === 'object' ? obj.profile : {};
  var money = parseMoney(query);
  var minPrice = obj.min_price != null && obj.min_price !== '' ? Number(obj.min_price) : money.min;
  var maxPrice = obj.max_price != null && obj.max_price !== '' ? Number(obj.max_price) : money.max;
  var spfpa = parseSpfPa(query);
  var digits = query.replace(/\s+/g, '');
  var barcode = obj.barcode ? String(obj.barcode) : (/^\d{8,14}$/.test(digits) ? digits : null);
  var p = {
    action: action,
    query: query,
    categoryTerms: action === 'search' ? categoryTerms : [],
    attributes: attributes,
    hardAttributes: attributes,
    mustNot: mustNot,
    category: obj.category ? String(obj.category).trim() : null,
    brand: obj.brand ? String(obj.brand).trim() : null,
    color: obj.color ? String(obj.color).trim().toLowerCase() : null,
    explicitColor: !!obj.color,
    size: obj.size ? parseSizeToken(obj.size) : parseSizeToken(query),
    minPrice: isFinite(minPrice) ? minPrice : null,
    maxPrice: isFinite(maxPrice) ? maxPrice : null,
    inStockOnly: !(obj.in_stock_only === false || obj.in_stock_only === 'false' || obj.in_stock_only === 0 || obj.in_stock_only === '0'),
    sort: String(obj.sort || inferredSort).toLowerCase(),
    limit: Math.max(1, Math.min(20, parseInt(obj.limit, 10) || 6)),
    productId: obj.product_id != null ? parseInt(obj.product_id, 10) : (obj.productId != null ? parseInt(obj.productId, 10) : (obj.id != null ? parseInt(obj.id, 10) : null)),
    barcode: barcode,
    spf: spfpa.spf,
    paLevel: spfpa.pa,
    profile: profile,
    softTerms: [],
    hardAttributes: attributes,
    embedText: query,
    queryText: query
  };
  return resolveOntology(p);
}

var raw = $input.first().json;
var input = raw;
if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
  var cand = raw.request != null ? raw.request : (raw.query != null ? raw.query : (raw.input != null ? raw.input : raw.message));
  if (raw.action || raw.attributes || raw.must_not || raw.mustNot || raw.category || raw.brand || raw.product_id) input = raw;
  else if (cand && typeof cand === 'object') input = cand;
  else if (typeof cand === 'string') input = Object.assign({}, raw, { query: cand });
}
if (typeof raw === 'string') input = raw;

var p = parseRequest(input);
p.action = ['search', 'similar', 'facets', 'shades'].indexOf(p.action) >= 0 ? p.action : 'search';
p.needsEmbed = p.action === 'search';
if (p.action === 'search' && !p.query) p.query = 'popular products';
if (p.action === 'search' && !p.embedText) p.embedText = p.query;
return [{ json: p }];
`;

export const BUILD_SQL_CODE = String.raw`
const p = $('Parse Request').first().json;
const input = $input.first().json || {};
const embed = input.embedding && Array.isArray(input.embedding.values) ? input.embedding.values : null;

function q(v) {
  if (v == null) return 'NULL';
  return "'" + String(v).replace(/'/g, "''") + "'";
}
function n(v) {
  if (v == null || v === '') return 'NULL';
  var x = Number(v);
  return isFinite(x) ? String(x) : 'NULL';
}
function textArr(a) {
  var arr = Array.isArray(a) ? a.map(String).filter(function (x) { return x !== ''; }) : [];
  if (!arr.length) return 'ARRAY[]::text[]';
  return 'ARRAY[' + arr.map(q).join(',') + ']::text[]';
}
function vec(a) {
  if (!Array.isArray(a) || !a.length) return 'NULL::vector(768)';
  var nums = a.map(Number);
  if (nums.some(function (x) { return !isFinite(x); })) return 'NULL::vector(768)';
  return q('[' + nums.join(',') + ']') + '::vector(768)';
}
function ilike(term) {
  return q('%' + String(term).replace(/[%_\\]/g, '') + '%');
}
// Same normalization as catalog-normalize.mjs so "Acne-Prone" matches the
// stored value_norm "acne prone".
function norm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}+.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function facetExists(key, values) {
  return 'EXISTS (SELECT 1 FROM catalog_facets f WHERE f.product_id=p.id AND f.field_key=' + q(key) + ' AND f.value_norm = ANY(' + textArr(values.map(norm)) + '))';
}

var sel = 'p.id, p.name, p.slug, p.brand, p.category, p.category_id, p.brand_id, p.price, p.stroked_price, p.save_amount, p.discount_percent, p.in_stock, p.stock, p.pre_order, p.rating, p.reviews, p.sold, p.sizes, p.shades, p.shade_count, p.colors, p.custom_fields, p.flash_deal, p.flash_deal_title, p.spf, p.pa_level, p.custom_size';

if (p.action === 'facets') {
  return [{ json: { sql: 'SELECT field_key, field_label, value_count, sample_values FROM catalog_field_defs ORDER BY field_key;', action: p.action, parsed: p } }];
}
if (p.action === 'shades') {
  var id = parseInt(p.productId, 10) || 0;
  return [{ json: { sql: 'SELECT id, name, shades, shade_count FROM catalog_products WHERE id=' + id + ';', action: p.action, parsed: p } }];
}

var strict = [];
var fb = [];
// A variant/shade product can have parent in_stock=false while a size/shade
// still has stock. Keep those candidates in the SQL; Format() checks the live
// variant quantities and drops the genuinely out-of-stock ones.
if (p.inStockOnly !== false) {
  var stockCond = '(p.in_stock = true OR p.shade_count > 0 OR jsonb_array_length(p.sizes) > 0 OR cardinality(p.shades) > 0)';
  strict.push(stockCond);
  fb.push(stockCond);
}
if (p.category) {
  if (/^\d+$/.test(String(p.category))) strict.push('p.category_id = ' + parseInt(p.category, 10));
  else strict.push('(p.category ILIKE ' + ilike(p.category) + ' OR p.category_path ILIKE ' + ilike(p.category) + ')');
}
if (p.brand) {
  if (/^\d+$/.test(String(p.brand))) strict.push('p.brand_id = ' + parseInt(p.brand, 10));
  else strict.push('p.brand ILIKE ' + ilike(p.brand));
}
if (p.minPrice != null) strict.push('p.price >= ' + n(p.minPrice));
if (p.maxPrice != null) strict.push('p.price <= ' + n(p.maxPrice));
if (p.color) strict.push('p.colors && ' + textArr([p.color]));
if (p.categoryTerms && p.categoryTerms.length) {
  var catConds = p.categoryTerms.map(function (term) {
    return '(p.category ILIKE ' + ilike(term) + ' OR p.category_path ILIKE ' + ilike(term) + ' OR p.name ILIKE ' + ilike(term) + ')';
  });
  strict.push('(' + catConds.join(' OR ') + ')');
}
if (p.size) {
  var sv = '((x->>\'value\')::numeric = ' + n(p.size.value) + ')';
  if (p.size.unit) sv += ' AND (x->>\'unit\' = ' + q(p.size.unit) + ')';
  strict.push('EXISTS (SELECT 1 FROM jsonb_array_elements(p.sizes) x WHERE ' + sv + ')');
}
if (p.spf != null) strict.push('p.spf >= ' + n(p.spf));
if (p.paLevel != null) strict.push('p.pa_level >= ' + n(p.paLevel));
if (p.barcode) strict.push('p.barcode = ' + q(p.barcode));
for (var key in p.hardAttributes) {
  var vals = p.hardAttributes[key];
  if (vals && vals.length) strict.push(facetExists(key, vals));
}
for (var i = 0; i < p.mustNot.length; i++) {
  var term = String(p.mustNot[i]);
  var normTerm = norm(term);
  var variants = [normTerm];
  if (/fragrance|parfum/.test(normTerm)) variants.push('parfum');
  strict.push('NOT (p.ingredients ILIKE ' + ilike(term) + ')');
  strict.push('NOT EXISTS (SELECT 1 FROM catalog_facets f WHERE f.product_id=p.id AND f.value_norm = ANY(' + textArr(variants) + '))');
}

var sim = p.action === 'similar';
var src = parseInt(p.productId, 10) || 0;
if (sim) { strict.push('p.id <> ' + src); fb.push('p.id <> ' + src); }

var t = q(p.queryText || p.query || '');
var v = embed ? vec(embed) : 'NULL::vector(768)';

function semExpr() {
  return 'COALESCE(GREATEST(1-(p.embedding<=>q.v), COALESCE(1-(p.concern_embedding<=>q.v),0), COALESCE(1-(p.ingredients_embedding<=>q.v),0)),0)';
}
var kw = "COALESCE(similarity(p.name||' '||coalesce(array_to_string(p.tags,' '),''), q.t),0)";
var skw = "COALESCE(similarity(coalesce(p.short_description,''), q.t),0)";
var ckw = "COALESCE(similarity(coalesce(p.custom_search,''), q.t),0)";
var nameSim = 'COALESCE(similarity(p.name, q.t),0)';
var ingText = "COALESCE(similarity(coalesce(p.ingredients,''), q.t),0)";
var ingHit = p.softTerms && p.softTerms.length ? 'CASE WHEN p.ingredient_tokens && ' + textArr(p.softTerms) + ' THEN 1 ELSE 0 END' : '0';
var softHit = p.softTerms && p.softTerms.length ? 'CASE WHEN EXISTS (SELECT 1 FROM catalog_facets f WHERE f.product_id=p.id AND f.value_norm = ANY(' + textArr(p.softTerms) + ')) THEN 1 ELSE 0 END' : '0';

var w = { sem: 0.50, kw: 0.15, skw: 0.15, ckw: 0.10, ing: 0.10, name: 0, ingText: 0, soft: 0.10 };
if (p.mode === 'ingredient') w = { sem: 0.30, kw: 0.10, skw: 0.05, ckw: 0.10, ing: 0.25, name: 0, ingText: 0.20, soft: 0.10 };
else if (p.mode === 'identity') w = { sem: 0.30, kw: 0.10, skw: 0.10, ckw: 0.05, ing: 0.10, name: 0.35, ingText: 0, soft: 0.10 };
else if (p.mode === 'category') w = { sem: 0.40, kw: 0.15, skw: 0.15, ckw: 0.15, ing: 0.10, name: 0.05, ingText: 0, soft: 0.10 };
else if (p.mode === 'ranking') w = { sem: 0.30, kw: 0.15, skw: 0.15, ckw: 0.10, ing: 0.10, name: 0.20, ingText: 0, soft: 0.10 };

var score = '(' + w.sem + '*' + semExpr() + ' + ' + w.kw + '*' + kw + ' + ' + w.skw + '*' + skw + ' + ' + w.ckw + '*' + ckw + ' + ' + w.ing + '*' + ingHit + ' + ' + w.name + '*' + nameSim + ' + ' + w.ingText + '*' + ingText + ' + ' + w.soft + '*' + softHit + ')';
var overBudget = p.maxPrice != null ? '(CASE WHEN p.price > ' + n(p.maxPrice) + ' THEN true ELSE false END)' : 'false';

var sort = p.sort || 'relevance';
// A ranking sort must rank WITHIN what the customer asked about. When the
// query carries a product type ("moisturizer") the strict CTE already scopes
// it; otherwise put relevance first so "best-selling K-beauty" cannot return
// unrelated top sellers. Pure "best sellers" stays a global sold ranking.
var qNorm = String(p.query || '').toLowerCase().replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
// Strip ranking filler words: if nothing scoped remains ("highest rated
// products", "best sellers"), it is a GLOBAL ranking, not a semantic search
// that should put score ahead of the requested sort. Without this,
// "highest rated products" set relevanceFirst=true and returned rating:0
// products with the best semantic score instead of the actual top ratings.
var qCore = qNorm.replace(/\b(?:show|me|find|give|get|list|please|the|a|an|all|some|any|of|in|on|by|with|for|and|products?|items?|ones?|highest|top|best|most|rated|rating|ratings|reviewed|reviews?|review|selling|sellers?|seller|popular|trending|new|newest|latest|cheap|cheapest|lowest|discount|discounted|deals?|offers?|sale|price|priced)\b/g, ' ').replace(/\s+/g, ' ').trim();
var genericRanking = qCore === '' || qNorm === 'popular products' || /^(best|top|popular|trending|new|newest|discount|deals?|offers?|sale|best selling|best sellers?)( (products?|items?|ones?|selling|sellers?))*$/.test(qNorm);
var relevanceFirst = !genericRanking && !(p.categoryTerms && p.categoryTerms.length);
var rankPrefix = relevanceFirst ? 'score DESC, ' : '';
var orderBy;
var outerOrder;
if (sort === 'price_asc') { orderBy = 'p.price ASC NULLS LAST'; outerOrder = 'price ASC NULLS LAST'; }
else if (sort === 'price_desc') { orderBy = 'p.price DESC NULLS LAST'; outerOrder = 'price DESC NULLS LAST'; }
else if (sort === 'rating') { orderBy = rankPrefix + 'p.rating DESC, p.reviews DESC'; outerOrder = rankPrefix + 'rating DESC, reviews DESC'; }
else if (sort === 'popularity') { orderBy = rankPrefix + 'p.sold DESC'; outerOrder = rankPrefix + 'sold DESC'; }
else if (sort === 'newest') { orderBy = rankPrefix + 'p.created_at DESC NULLS LAST'; outerOrder = rankPrefix + 'id DESC'; }
else if (sort === 'discount') { orderBy = rankPrefix + 'p.discount_percent DESC'; outerOrder = rankPrefix + 'discount_percent DESC'; }
else if (sort === 'value') { orderBy = 'p.price_per_unit ASC NULLS LAST'; outerOrder = 'price ASC NULLS LAST'; }
else if (sort === 'deal') { orderBy = rankPrefix + 'p.flash_deal DESC, score DESC'; outerOrder = rankPrefix + 'flash_deal DESC, score DESC'; }
else { orderBy = 'score DESC, p.rating DESC'; outerOrder = 'score DESC'; }

// A rating ranking must only contain products that actually have a rating.
// Without this, the list gets padded with rating:0 (no reviews yet) rows once
// the rated matches run out, and the customer is shown "highest rated" items
// with no stars at all. Format() has the same guard on the live rating.
if (sort === 'rating') {
  strict.push('p.rating > 0');
  fb.push('p.rating > 0');
}

var sql;
if (sim) {
  sql = 'WITH src AS (SELECT embedding, category_id, brand_id FROM catalog_products WHERE id=' + src + ')\n' +
    'SELECT ' + sel + ', COALESCE(1-(p.embedding<=>src.embedding),0) + (CASE WHEN p.category_id = src.category_id THEN 0.05 ELSE 0 END) AS score, false AS relaxed, false AS over_budget\n' +
    'FROM catalog_products p, src WHERE p.id <> ' + src + ' AND p.in_stock = true\n' +
    'ORDER BY score DESC LIMIT 12;';
} else {
  var strictWhere = strict.length ? strict.join(' AND ') : 'true';
  var fbWhere = fb.length ? fb.join(' AND ') : 'true';
  sql = 'WITH q AS (SELECT ' + v + ' AS v, ' + t + '::text AS t),\n' +
    'strict AS (SELECT ' + sel + ', ' + score + ' AS score, false AS relaxed, ' + overBudget + ' AS over_budget FROM catalog_products p, q WHERE ' + strictWhere + ' ORDER BY ' + orderBy + ' LIMIT 20),\n' +
    'fb AS (SELECT ' + sel + ', ' + score + ' AS score, true AS relaxed, ' + overBudget + ' AS over_budget FROM catalog_products p, q WHERE ' + fbWhere + ' ORDER BY ' + orderBy + ' LIMIT 20)\n' +
    'SELECT * FROM (SELECT * FROM strict UNION ALL SELECT * FROM fb WHERE (SELECT count(*) FROM strict) < 3) x ' +
    'ORDER BY relaxed ASC, ' + outerOrder + ' LIMIT 20;';
}
return [{ json: { sql: sql, action: p.action, parsed: p } }];
`;

export const FORMAT_CODE = String.raw`
const action = (function () { try { return $('Build SQL').first().json.action; } catch (e) { return 'search'; } })();
const p = (function () { try { return $('Build SQL').first().json.parsed || {}; } catch (e) { return {}; } })();
const rows = $input.all().map(function (x) { return x.json || {}; }).filter(function (r) { return r && Object.keys(r).length; });
const base = String($env.STORE_BASE_URL || 'http://fastmart-pro.test').replace(/\/+$/, '');
const started = Date.now();

function num(v) {
  if (typeof v === 'number' && isFinite(v)) return v;
  var x = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, ''));
  return isFinite(x) ? x : 0;
}
function taka(n) { return '৳' + Math.round(Number(n) || 0).toLocaleString('en-US'); }
function stripHtml(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/\s+/g, ' ').trim();
}
function httpJson(url) {
  return new Promise(function (resolve) {
    var u;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve(null); }
    var mod = require(u.protocol === 'https:' ? 'https' : 'http');
    var req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET' }, function (res) {
      var data = '';
      res.on('data', function (c) { data += c; if (data.length > 3000000) { req.destroy(); resolve(null); } });
      res.on('end', function () { try { resolve(data ? JSON.parse(data) : null); } catch (e) { resolve(null); } });
      res.on('error', function () { resolve(null); });
    });
    req.on('error', function () { resolve(null); });
    req.setTimeout(12000, function () { req.destroy(); resolve(null); });
    req.end();
  });
}
function fieldValues(cf, key) {
  if (!cf || !cf[key]) return [];
  var v = cf[key].values;
  if (Array.isArray(v)) return v.map(String).filter(Boolean);
  if (cf[key].text) return [String(cf[key].text)];
  return [];
}
function customLine(cf) {
  if (!cf) return '';
  var order = ['skin_type', 'skin_concern', 'key_benefits', 'country'];
  var parts = [];
  for (var i = 0; i < order.length; i++) {
    var key = order[i];
    var vals = fieldValues(cf, key);
    if (vals.length) parts.push((cf[key] && cf[key].label ? cf[key].label : key) + ': ' + vals.slice(0, 8).join(', '));
  }
  // Any other admin-defined field (origin_country, material, certification, …)
  // is shown too, so arbitrary attributes surface in search results without a
  // code change. Skip long-form fields already rendered by product_detail.
  var extra = 0;
  for (var ck in cf) {
    if (order.indexOf(ck) >= 0) continue;
    if (/ingredient|how.?to.?use|description|benefits/i.test(ck)) continue;
    var ev = fieldValues(cf, ck);
    if (!ev.length) continue;
    parts.push((cf[ck] && cf[ck].label ? cf[ck].label : ck) + ': ' + ev.slice(0, 4).map(function (v) { return String(v).slice(0, 200); }).join(', '));
    if (++extra >= 3) break;
  }
  return parts.join(' | ').slice(0, 900);
}
function sizeLine(sizes) {
  if (!Array.isArray(sizes) || !sizes.length) return '';
  return sizes.slice(0, 5).map(function (s) {
    var label = s && s.label ? s.label : '';
    var price = s && s.price ? ' ' + taka(s.price) : '';
    return label + price;
  }).filter(Boolean).join(', ');
}
function logSql(text, count, top, relaxed) {
  var q = function (v) { return v == null ? 'NULL' : "'" + String(v).replace(/'/g, "''") + "'"; };
  var filters = JSON.stringify({ action: action, attributes: p.hardAttributes || {}, mustNot: p.mustNot || [], category: p.category || null, brand: p.brand || null, color: p.color || null, size: p.size || null, min: p.minPrice, max: p.maxPrice, sort: p.sort || null });
  return 'INSERT INTO catalog_search_log (raw_query,filters,mode,result_count,top_score,relaxed,latency_ms) VALUES (' +
    q((p.query || '').slice(0, 500)) + ',' + q(filters) + '::jsonb,' + q(action) + ',' + (Number(count) || 0) + ',' + (Number(top) || 0) + ',' + (relaxed ? 'true' : 'false') + ',' + (Date.now() - started) + ');';
}

// The Postgres node is fail-open; a query error arrives as a row with .error
// and no product/field data. Never turn that into "no products matched".
if (rows.length && !rows.some(function (r) { return r.id !== undefined || r.field_key !== undefined; })) {
  var err = rows[0] && (rows[0].message || rows[0].error || 'query failed');
  var unavailable = 'CATALOG SEARCH UNAVAILABLE - the catalog index could not run (' + String(err).slice(0, 160) + '). Do NOT say the product does not exist or is out of stock. You may use the fallback keyword search, or tell the customer the catalogue is temporarily unavailable.';
  return [{ json: { text: unavailable + '\nMETA_PRODUCT_IDS: none', logSql: 'SELECT 1;' } }];
}

if (action === 'facets') {
  var lines = rows.filter(function (r) { return r.field_key; }).map(function (r) {
    var samples = Array.isArray(r.sample_values) ? r.sample_values : [];
    return '- ' + r.field_label + ' (' + r.field_key + ') — ' + (r.value_count || 0) + ' products — samples: ' + samples.slice(0, 8).join(', ');
  });
  var text = 'CATALOG FIELDS (admin-defined; usable in attributes):\n' + (lines.length ? lines.join('\n') : '(none indexed yet)') + '\nMETA_PRODUCT_IDS: none';
  return [{ json: { text: text, logSql: logSql(text, rows.length, 0, false) } }];
}

if (action === 'shades') {
  var r0 = rows[0] || {};
  var shades = Array.isArray(r0.shades) ? r0.shades : [];
  var t0 = shades.length
    ? 'Product ' + r0.id + ' | ' + r0.name + ' | ' + shades.length + ' shade(s): ' + shades.join(', ')
    : 'Product ' + (r0.id || '') + ' has no shade options.';
  return [{ json: { text: t0 + '\nMETA_PRODUCT_IDS: none', logSql: logSql(t0, 1, 0, false) } }];
}

// Hydrating is one live store call per row; 10 is enough to drop out-of-stock
// items and still return 6. The SQL still ranks up to 20.
var top = rows.slice(0, 10);
var hydrated = await Promise.all(top.map(async function (r) {
  var j = await httpJson(base + '/api/v3/products/' + encodeURIComponent(r.id));
  var d = j && (Array.isArray(j.data) ? j.data[0] : j.data);
  return { row: r, live: d || null };
}));

var picked = [];
var seenIds = {};
for (var i = 0; i < hydrated.length; i++) {
  var h = hydrated[i];
  var r = h.row;
  var d = h.live;
  // The relaxed branch can repeat a strict hit; keep the first (strict) copy.
  if (seenIds[r.id]) continue;
  seenIds[r.id] = true;
  var dVariantQty = d && Array.isArray(d.variant) ? d.variant.reduce(function (sum, v) { return sum + num(v.qty); }, 0) : 0;
  // Trust the store's in_stock flag: stale variant qty on an in_stock=false
  // product must not surface a stock-out item (the storefront shows those as
  // Out of Stock).
  var liveInStock = d ? (d.in_stock !== false) : (r.in_stock !== false);
  // Drop out-of-stock rows even when the live check is unavailable: the index
  // row is then the only stock signal. The old d && condition let a stale
  // out-of-stock row through and the model presented it as available.
  if (p.inStockOnly !== false && !liveInStock) continue;
  var price = d ? (num(d.calculable_price) || num(d.main_price)) : num(r.price);
  var stroked = d ? num(d.stroked_price) : num(r.stroked_price);
  var save = Math.max(0, stroked - price);
  var stock = d ? (dVariantQty > 0 ? dVariantQty : num(d.current_stock)) : num(r.stock);
  var rating = d ? num(d.rating) : num(r.rating);
  var reviews = d ? (num(d.total_reviews) || num(d.rating_count)) : num(r.reviews);
  // Live re-check for a rating ranking: the index rating can be stale, and a
  // rating:0 product must never pad a "highest rated" answer.
  if (p.sort === 'rating' && !(rating > 0)) continue;
  // A shade product (lipstick) has variants that are shade names, not sizes.
  // Do not render them as "sizes:".
  var isShadeProduct = Array.isArray(r.shades) && r.shades.length > 0 && (!Array.isArray(r.sizes) || r.sizes.length === 0);
  var sizes = [];
  var shades = Array.isArray(r.shades) ? r.shades.slice() : [];
  if (d && Array.isArray(d.variant) && d.variant.length) {
    if (isShadeProduct) {
      shades = d.variant.map(function (v) { return String(v.variant || ''); }).filter(Boolean);
    } else {
      sizes = d.variant.map(function (v) { return { label: String(v.variant || ''), price: num(v.discount_price) || num(v.price), qty: num(v.qty) }; });
    }
  } else if (Array.isArray(r.sizes)) {
    sizes = r.sizes;
  }
  sizes = sizes.slice().sort(function (a, b) { return (Number(a.price) || 0) - (Number(b.price) || 0); });
  // Use the normalized custom fields from the index (live v3 custom_fields are
  // raw {type,value} and do not carry our labels/values shape).
  var cf = r.custom_fields || {};
  var inStock = liveInStock;
  var pre = d ? !!d.is_preorder : !!r.pre_order;
  var flash = d && d.flash_deal && d.flash_deal.is_flash_deal && d.flash_deal.data ? d.flash_deal.data : null;
  var line = '- id=' + r.id + ' | ' + String((d && d.name) || r.name || '').trim();
  line += ' | ' + taka(price);
  if (save > 0) line += ' (was ' + taka(stroked) + ', save ' + taka(save) + ')';
  line += ' | ' + (inStock ? 'IN STOCK' + (stock > 0 ? ' (' + stock + ' left)' : '') : 'OUT OF STOCK');
  if (pre) line += ' | PRE-ORDER';
  if (rating > 0) line += ' | ' + rating.toFixed(1) + '★ (' + reviews + ' review' + (reviews === 1 ? '' : 's') + ')';
  var sz = sizeLine(sizes);
  if (sz) line += ' | sizes: ' + sz;
  if (shades.length) line += ' | shades: ' + shades.slice(0, 12).join(', ');
  if (r.over_budget) line += ' | OVER BUDGET';
  if (flash && Number(flash.status) === 1) line += ' | DEAL: ' + String(flash.title || '');
  if (!d) line += ' | (live check unavailable)';
  var cl = customLine(cf);
  if (cl) line += '\n    ' + cl;
  picked.push({ id: r.id, line: line, inStock: inStock, needsVariant: sizes.length > 0 || shades.length > 0 });
  if (picked.length >= 6) break;
}

if (!rows.length || !picked.length) {
  if (p.sort === 'rating') {
    var noRated = 'NO RATING DATA - no in-stock product with a real customer rating matched "' + (p.query || '') + '". Do NOT invent or imply a "highest rated" product and do NOT show unrated products as the highest rated. Tell the customer the store does not have enough reviews yet to rank by rating, and offer to recommend by popularity/best-sellers instead.';
    return [{ json: { text: noRated + '\nMETA_PRODUCT_IDS: none', logSql: logSql(noRated, 0, 0, true) } }];
  }
  var why = rows.length ? 'the matches are out of stock or filtered out' : 'nothing matched';
  var none = 'CATALOG SEARCH: no products for "' + (p.query || '') + '" — ' + why + '. Do NOT say the product does not exist; offer a broader request or a different category.';
  return [{ json: { text: none + '\nMETA_PRODUCT_IDS: none', logSql: logSql(none, 0, 0, true) } }];
}

var relaxed = picked.some(function (x) { return rows.some(function (r) { return r.id === x.id && r.relaxed; }); });
var head = 'Search "' + (p.query || '') + '" — ' + picked.length + ' result(s)' + (relaxed ? ' (filters relaxed)' : '') + ', prices in BDT (৳):';
var ids = picked.filter(function (x) { return x.inStock; }).map(function (x) { return x.id; });
var varIds = picked.filter(function (x) { return x.inStock && x.needsVariant; }).map(function (x) { return x.id; });
var text = head + '\n' + picked.map(function (x) { return x.line; }).join('\n') +
  '\nPass an id= to cart-add or product_detail. Only recommend or add items marked IN STOCK. A size printed in the product name is part of the name, not an option; a line with "sizes:" needs a chosen size. Quote the FROM price for the smallest size, never for a larger one.' +
  '\nMETA_PRODUCT_IDS: ' + (ids.length ? ids.join(',') : 'none') +
  '\nMETA_VARIANT_IDS: ' + (varIds.length ? varIds.join(',') : 'none');
var topScore = rows.reduce(function (m, r) { return Math.max(m, num(r.score)); }, 0);
return [{ json: { text: text, logSql: logSql(text, picked.length, topScore, relaxed) } }];
`;
