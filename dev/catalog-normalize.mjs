// catalog-normalize.mjs — turn one /api/v3/products/{id} payload into the row,
// facets, dictionary terms and embedding texts that catalog_products stores.
//
// Design rules learned from the live product page (see the plan):
//   - custom fields are dynamic: iterate every key, never a whitelist
//   - structured facets can be incomplete, so the prose is always folded in
//   - sizes are unit-aware (ml / g / oz / pc); never convert g to ml blindly
//   - price is a "from" price across variants; the detail call supplies per-size
//   - the page's own labels are used (Skin Type / Works For / Key Benefits / Country)
import crypto from 'node:crypto';
import {
  LABEL_MAP,
  colorTags,
  detectFreeFrom,
  humanizeKey,
  labelFor,
  normalize,
  normalizeKey,
  parseSizeToken,
  parseSpfPa,
  routineStepFor,
  splitWords,
  stripHtml,
  ONTOLOGY,
} from './catalog-ontology.mjs';

export function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

export function stableHash(obj) {
  return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex');
}

function uniq(arr) {
  return [...new Set((arr || []).filter(Boolean))];
}

// Canonical JSON: sort object keys and array members that are sets (tags,
// colors, sizes) so an unchanged product never re-hashes because the API
// reordered something.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}
const byLabel = (a, b) => String(a.label || a).localeCompare(String(b.label || b));

function fieldValues(field) {
  const v = field && field.value;
  const out = [];
  if (v == null) return out;
  if (Array.isArray(v)) {
    for (const item of v) {
      if (item && typeof item === 'object') {
        const t = item.title ?? item.name ?? item.value ?? item.description;
        if (t != null && String(t).trim()) out.push(String(t).trim());
      } else if (item != null && String(item).trim()) out.push(String(item).trim());
    }
    return out;
  }
  if (typeof v === 'object') {
    const t = v.title ?? v.name ?? v.value;
    if (t != null) return [String(t).trim()];
    return [stripHtml(JSON.stringify(v))];
  }
  return [stripHtml(String(v))];
}

export function normalizeCustomFields(cf) {
  const fields = {};
  const facets = [];
  const terms = [];
  if (!cf || typeof cf !== 'object') return { fields, facets, terms };

  for (const [rawKey, field] of Object.entries(cf)) {
    const key = normalizeKey(rawKey);
    if (!key) continue;
    const label = labelFor(key);
    const type = String((field && field.type) || '');
    const values = uniq(fieldValues(field));
    // html_box has one long text value; select types have short display values
    const text = values.join(', ');
    fields[key] = { label, type, values, text };

    terms.push({ token: normalize(label), kind: 'facet', field_key: key, value: label });
    for (const v of values) {
      if (!v) continue;
      if (v.length <= 120) terms.push({ token: normalize(v), kind: 'facet', field_key: key, value: v });
      if (v.length <= 80) facets.push({ key, label, value: v, norm: normalize(v) });
    }
  }
  return { fields, facets, terms };
}

function classifyOptions(p) {
  const variants = Array.isArray(p.variant) ? p.variant : [];
  const groups = Array.isArray(p.choice_options) ? p.choice_options : [];
  const sizeGroup = groups.find((g) => /size|volume|weight|quantity/i.test(String((g && g.title) || '')));
  const shadeGroup = groups.find((g) => /colou?r|shade/i.test(String((g && g.title) || '')));

  const sizes = [];
  const shades = [];
  for (const v of variants) {
    const label = String((v && v.variant) ?? '').trim();
    if (!label) continue;
    const sz = parseSizeToken(label);
    const price = num(v.discount_price) || num(v.price);
    const qty = num(v.qty);
    if (sz) sizes.push({ label, value: sz.value, unit: sz.unit, price, qty });
    else shades.push({ label, price, qty });
  }
  // choice_options may list options that have no matching variant rows
  for (const g of groups) {
    const isSize = sizeGroup && g === sizeGroup;
    const isShade = shadeGroup && g === shadeGroup;
    const opts = Array.isArray(g && g.options) ? g.options : [];
    for (const opt of opts) {
      const label = String(opt || '').trim();
      if (!label) continue;
      const sz = parseSizeToken(label);
      if (sz && (isSize || (!isShade && !sizes.some((s) => s.label === label)))) {
        if (!sizes.some((s) => s.label === label)) sizes.push({ label, value: sz.value, unit: sz.unit, price: null, qty: null });
      } else if (isShade && !shades.some((s) => s.label === label)) {
        shades.push({ label, price: null, qty: null });
      }
    }
  }
  if (!sizes.length) {
    const sz = parseSizeToken(p.custom_size || p.name);
    if (sz) sizes.push({ label: String(p.custom_size || p.name), value: sz.value, unit: sz.unit, price: null, qty: null });
  }
  return { sizes, shades };
}

function ingredientTokens(text) {
  const src = stripHtml(text || '');
  if (!src) return [];
  const parts = src
    .split(/[,;()\n\r]+/)
    .map((s) => normalize(s))
    .filter((s) => s.length >= 2 && s.length <= 80);
  const out = new Set();
  for (const part of parts) {
    out.add(part);
    for (const w of part.split(' ')) if (w.length >= 3) out.add(w);
    if (out.size > 600) break;
  }
  return [...out].slice(0, 600);
}

function parseFormFinish(formText, finishText) {
  // Form words are too generic to read from a long marketing description
  // ("toner", "spray" appear in prose). Restrict form to name/category/custom
  // fields; finish (dewy/matte) is safe to read from the description.
  const formHay = ' ' + normalize(formText) + ' ';
  const finishHay = ' ' + normalize(finishText) + ' ';
  const forms = [];
  const finishes = [];
  for (const [canonical, phrases] of Object.entries(ONTOLOGY.form)) {
    if (phrases.some((p) => formHay.includes(' ' + normalize(p) + ' '))) forms.push(canonical);
  }
  for (const [canonical, phrases] of Object.entries(ONTOLOGY.finish)) {
    if (phrases.some((p) => finishHay.includes(' ' + normalize(p) + ' '))) finishes.push(canonical);
  }
  return { forms: uniq(forms), finishes: uniq(finishes) };
}

function flattenTerms(terms) {
  const map = new Map();
  for (const t of terms) {
    if (!t || !t.token) continue;
    const key = [t.kind, t.field_key || '', t.value || ''].join('\u0001');
    if (!map.has(key)) map.set(key, t);
  }
  return [...map.values()];
}

// p is one item from /api/v3/products/{id} -> { data: [p] }
export function buildProductDoc(p) {
  if (!p || p.id == null) throw new Error('buildProductDoc: product has no id');
  const id = Number(p.id);
  const name = stripHtml(p.name || '');
  const slug = String(p.slug || '');
  const barcode = String(p.barcode || p.sku || '').trim();

  const brand = p.brand && typeof p.brand === 'object' ? String(p.brand.name || '') : String(p.brand || '');
  const brandId = p.brand && typeof p.brand === 'object' ? Number(p.brand.id) || null : null;
  const category = p.category && typeof p.category === 'object' ? String(p.category.name || '') : String(p.category || '');
  const categoryId = p.category && typeof p.category === 'object' ? Number(p.category.id) || null : null;

  const description = stripHtml(p.description || '');
  const shortDescription = stripHtml(p.short_description || '');
  const metaDescription = stripHtml((p.meta && p.meta.description) || '');
  const tags = uniq((Array.isArray(p.tags) ? p.tags : []).map((t) => stripHtml(String(t))).filter(Boolean));

  const { fields: customFields, facets: customFacets, terms: customTerms } = normalizeCustomFields(p.custom_fields);
  const customSearch = Object.values(customFields)
    .map((f) => f && f.text ? `${f.label}: ${f.text}` : '')
    .filter(Boolean)
    .join('; ');
  const customText = Object.values(customFields).map((f) => f.text || '').join(' ');
  const freeFrom = detectFreeFrom([customText, description, shortDescription, metaDescription].join(' '));

  // ingredients: an ingredient-ish field if the admin defined one; otherwise any
  // html_box that looks like an INCI list. This is what fixes "CI 77007".
  let ingredients = '';
  const ingKey = Object.keys(customFields).find((k) => /ingredient/i.test(k));
  if (ingKey) ingredients = customFields[ingKey].text || '';
  if (!ingredients) {
    for (const f of Object.values(customFields)) {
      if (f && /\bCI\s*\d{3,6}\b/i.test(f.text || '')) { ingredients = f.text; break; }
    }
  }

  const { sizes, shades } = classifyOptions(p);
  const sizeValues = uniq(sizes.map((s) => s.value));
  const sizeUnits = uniq(sizes.map((s) => s.unit));
  const shadeLabels = uniq(shades.map((s) => s.label));
  const shadeCount = shadeLabels.length || uniq((Array.isArray(p.colors_name) ? p.colors_name : []).map(String)).length;

  // Colors come from real shade/color data only. Reading them from prose gives
  // nonsense ("no white cast" -> white, "berry complex" -> berry).
  const colorSeeds = [
    ...(Array.isArray(p.colors_name) ? p.colors_name.map(String) : []),
    ...(Array.isArray(p.color_options) ? p.color_options.map((c) => (c && (c.name || c.title)) || '') : []),
    ...shadeLabels.map((s) => splitWords(s)),
  ].join(' ');
  const colors = uniq(colorTags(colorSeeds));

  // Form words are only trustworthy in the name/category or an admin field that
  // is explicitly about form/texture; marketing copy mentions toner/spray.
  const customFormText = Object.entries(customFields)
    .filter(([k]) => /(?:^|_)(form|texture|type)(?:_|$)/i.test(k))
    .map(([, f]) => f && f.text)
    .filter(Boolean)
    .join(' ');

  const parsedSpf = parseSpfPa([name, shortDescription, description, metaDescription].join(' '));
  const { forms, finishes } = parseFormFinish([name, category, customFormText].join(' '), [name, shortDescription, description].join(' '));
  const routineStep = routineStepFor(category, name);

  // Price: cheapest in-stock variant; fall back to the product's own price.
  const variantPrices = [];
  for (const s of [...sizes, ...shades]) if (Number(s.price) > 0) variantPrices.push(Number(s.price));
  const pricedSizes = sizes.filter((s) => Number(s.price) > 0);
  const cheapestSize = pricedSizes.slice().sort((a, b) => a.price - b.price)[0];
  const price = (cheapestSize && cheapestSize.price) || Math.min(...(variantPrices.length ? variantPrices : [0])) || num(p.calculable_price) || num(p.main_price);
  const stroked = num(p.stroked_price) || num(p.mrp_price) || price;
  const saveAmount = Math.max(0, stroked - price);
  const discountPercent = stroked > 0 && saveAmount > 0 ? Math.round((saveAmount / stroked) * 100) : 0;
  const pricePerUnit = cheapestSize && cheapestSize.value > 0 ? Math.round((price / cheapestSize.value) * 100) / 100 : null;
  const priceUnit = cheapestSize ? cheapestSize.unit : null;

  const anyVariantInStock = [...sizes, ...shades].some((v) => Number(v.qty) > 0);
  const inStock = (p.in_stock !== false) && !!(
    p.allow_stock_out_purchases || p.is_preorder || Number(p.current_stock) > 0 || anyVariantInStock
  );
  const stock = num(p.current_stock) || [...sizes, ...shades].reduce((s, v) => s + (Number(v.qty) || 0), 0);

  const flash = p.flash_deal && p.flash_deal.is_flash_deal && p.flash_deal.data
    ? p.flash_deal.data
    : null;
  const flashActive = !!(flash && Number(flash.status) === 1 && flash.isValid !== false);
  const flashEnds = flash && flash.end_date ? new Date(Number(flash.end_date) * 1000).toISOString() : null;

  const searchText = [
    name,
    brand,
    category,
    tags.join(' '),
    shortDescription,
    description,
    metaDescription,
    customSearch,
    shadeLabels.join(' '),
    sizes.map((s) => s.label).join(' '),
  // gemini-embedding-001 has a ~2048-token input window; Bangla tokenizes
  // heavily, so keep well under it. The ingredient list has its own vector.
  ].filter(Boolean).join(' \n ').slice(0, 4500);

  const concernText = [
    customSearch,
    freeFrom.join(' '),
    colors.join(' '),
    shadeLabels.join(' '),
    forms.join(' '),
    finishes.join(' '),
  ].filter(Boolean).join(' \n ').slice(0, 3000);

  const ingredientsText = [ingredients, freeFrom.join(' ')].filter(Boolean).join(' \n ').slice(0, 3500);

  const tokens = ingredientTokens(ingredients);

  const row = {
    id,
    name,
    slug,
    barcode,
    brand_id: brandId,
    brand,
    category_id: categoryId,
    category,
    category_path: category,
    product_type: category || null,
    routine_step: routineStep,
    form: forms,
    finish: finishes,
    price,
    stroked_price: stroked,
    discount_percent: discountPercent,
    save_amount: saveAmount,
    price_per_unit: pricePerUnit,
    price_unit: priceUnit,
    in_stock: inStock,
    stock,
    pre_order: !!p.is_preorder,
    allow_stock_out: !!p.allow_stock_out_purchases,
    rating: num(p.rating),
    reviews: num(p.total_reviews) || num(p.rating_count),
    sold: num(p.num_of_sale),
    is_new: !!p.is_new,
    created_at: p.created_at || null,
    flash_deal: flashActive,
    flash_deal_title: flashActive ? String(flash.title || '') : null,
    flash_deal_ends_at: flashActive ? flashEnds : null,
    custom_size: String(p.custom_size || ''),
    sizes,
    size_values: sizeValues,
    size_units: sizeUnits,
    colors,
    shades: shadeLabels,
    shade_count: shadeCount,
    tags,
    spf: parsedSpf.spf,
    pa_level: parsedSpf.pa,
    description,
    short_description: shortDescription,
    meta_description: metaDescription,
    custom_fields: customFields,
    custom_search: customSearch,
    free_from: freeFrom,
    ingredients,
    ingredient_tokens: tokens,
    search_text: searchText,
    content_hash: '',
  };

  // Hash only content; price/stock/rating are hydrated live and must not churn
  // the embedding (the page shows price changing independently of content).
  // Variant price/qty are deliberately projected OUT: a price change or a
  // sold-out size must not re-embed a product.
  const sizeContent = sizes
    .map((s) => ({ label: s.label, value: s.value, unit: s.unit }))
    .sort(byLabel);
  row.content_hash = stableHash(canonical({
    name, slug, barcode, brand, brandId, category, categoryId,
    tags: tags.slice().sort(),
    description, shortDescription, metaDescription,
    customFields,
    sizes: sizeContent,
    shades: shadeLabels.slice().sort(),
    colors: colors.slice().sort(),
    forms: forms.slice().sort(),
    finishes: finishes.slice().sort(),
    routineStep,
    spf: parsedSpf.spf, pa: parsedSpf.pa,
    freeFrom: freeFrom.slice().sort(),
    ingredients,
  }));

  const terms = flattenTerms([
    ...customTerms,
    ...tokens.map((t) => ({ token: t, kind: 'ingredient', field_key: 'ingredients', value: t })),
    ...(category ? [{ token: normalize(category), kind: 'category', field_key: 'category', value: category }] : []),
    ...(brand ? [{ token: normalize(brand), kind: 'brand', field_key: 'brand', value: brand }] : []),
  ]);

  return {
    row,
    facets: customFacets,
    terms,
    texts: {
      search: searchText,
      concern: concernText,
      ingredients: ingredientsText,
    },
    hash: row.content_hash,
  };
}

export { LABEL_MAP };
