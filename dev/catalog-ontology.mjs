// catalog-ontology.mjs — shared vocabulary + query parsing for catalog search.
//
// Two consumers:
//   - dev/catalog-normalize.mjs (indexing: doc building, facets, parsed fields)
//   - dev/build-workflows.mjs (the search_catalog tool: it interpolates ONTOLOGY
//     as JSON into the Parse node, so the n8n Code node does not import files)
//
// Everything here is deterministic and dependency-free. It does NOT translate
// the customer's query: Gemini embeddings handle meaning. This layer exists so
// filters, negations, prices, sizes, colors and arbitrary admin facet values can
// be resolved without the model knowing the store's field keys.

export const LABEL_MAP = {
  skin_type: 'Skin Type',
  skin_concern: 'Works For',
  key_benefits: 'Key Benefits',
  benefits: 'Benefits',
  country: 'Country',
  origin_country: 'Origin Country',
  ingredients: 'Ingredients',
  how_to_use: 'How to use',
  description: 'Description',
  material: 'Material',
  target_gender: 'Target Gender',
  shelf_life: 'Shelf Life',
  certification: 'Certification',
};

// canonical -> phrases (English, Banglish, Bangla script)
export const ONTOLOGY = {
  concern: {
    acne: ['acne', 'breakout', 'breakouts', 'breakout prone', 'break out', 'pimple', 'pimples', 'zits', 'ব্রণ', 'ব্রন', 'ব্রণের', 'ব্রেকআউট', 'ব্রেকআউটস', 'ব্রণপ্রবণ', 'দানা', 'পিম্পল'],
    blemishes: ['blemish', 'blemishes', 'spots', 'দাগ', 'দাগছোপ'],
    'dark spot': ['dark spot', 'dark spots', 'pigmentation', 'hyperpigmentation', 'melasma', 'কালো দাগ', 'কালো ছোপ', 'পিগমেন্টেশন', 'মেলাসমা'],
    dullness: ['dull', 'dullness', 'dull skin', 'radiance', 'glow', 'উজ্জ্বল', 'মলিন', 'গ্লো'],
    'uneven tone': ['uneven tone', 'uneven skin tone', 'tone up', 'brightening', 'brighten', 'ফর্সা', 'টোন'],
    aging: ['aging', 'anti aging', 'anti-aging', 'wrinkle', 'wrinkles', 'fine line', 'fine lines', 'firmness', 'firming', 'বয়স', 'বলিরেখা', ' wrinkl'],
    pores: ['pore', 'pores', 'enlarged pores', 'open pores', 'ছিদ্র', 'পোর'],
    blackheads: ['blackhead', 'blackheads', 'black head', 'ব্ল্যাকহেড'],
    whiteheads: ['whitehead', 'whiteheads', 'white head'],
    dryness: ['dry', 'dryness', 'dry skin', 'flaky', 'শুষ্ক', 'ড্রাই'],
    dehydration: ['dehydration', 'dehydrated', 'hydrate', 'hydration', 'moisture', 'moisturize', 'moisturizer', 'হাইড্রেশন', 'আর্দ্র'],
    redness: ['redness', 'red', 'irritation', 'irritated', 'লালচে', 'লাল', 'ইরিটেশন'],
    sensitivity: ['sensitive', 'sensitivity', 'sensitised', 'সংবেদনশীল', 'সেনসিটিভ'],
    'barrier repair': ['barrier', 'barrier repair', 'skin barrier', 'damage repair', 'damaged skin', 'recovery', 'ব্যারিয়ার', 'ব্যারিয়ার রিপেয়ার', 'ড্যামেজ স্কিন'],
    soothing: ['soothing', 'soothe', 'calming', 'calm', 'শান্ত', 'সুশান্ত'],
    oiliness: ['oily', 'oiliness', 'oil control', 'sebum', 'তৈলাক্ত', 'অয়েলি', 'তেল'],
    'dark circles': ['dark circle', 'dark circles', 'under eye', 'under-eye', 'আন্ডার আই', 'আন্ডারআই'],
    puffiness: ['puffy', 'puffiness', 'swelling', 'ফোলা'],
    'body acne': ['body acne', 'back acne', 'chest acne', 'শরীরের ব্রণ'],
    'hair fall': ['hair fall', 'hair loss', 'hair thinning', 'চুল পড়া', 'চুলপড়া'],
    dandruff: ['dandruff', 'flaky scalp', 'খুশকি'],
    'sun damage': ['sun damage', 'sunburn', 'tan', 'tanning', 'uva', 'uvb', 'uv ray', 'uv rays', 'sun protection', 'sunscreen', 'sunblock', 'spf', 'রোদ', 'রোদের', 'রোদে', 'সানস্ক্রিন', 'ইউভিএ', 'ইউভিবি'],
    exfoliation: ['exfoliate', 'exfoliation', 'exfoliator', 'peel', 'scrub', 'এক্সফোলিয়েট'],
  },
  skinType: {
    oily: ['oily', 'oily skin', 'তৈলাক্ত', 'অয়েলি'],
    dry: ['dry', 'dry skin', 'শুষ্ক', 'ড্রাই'],
    combination: ['combination', 'combo skin', 'কম্বিনেশন'],
    sensitive: ['sensitive', 'sensitive skin', 'সংবেদনশীল', 'সেনসিটিভ'],
    normal: ['normal skin', 'নরমাল'],
    'acne prone': ['acne prone', 'acne-prone', 'breakout prone', 'ব্রণপ্রবণ'],
    'all skin types': ['all skin types', 'all skin', 'সব স্কিন'],
  },
  ingredient: {
    niacinamide: ['niacinamide', 'nicotinamide', 'নিয়াসিনামাইড'],
    'vitamin c': ['vitamin c', 'ascorbic acid', 'vit c', 'ভিটামিন সি'],
    retinol: ['retinol', 'retinal', 'retinoid', 'রেটিনল'],
    'hyaluronic acid': ['hyaluronic acid', 'hyaluronic', 'hyaluron', 'হায়ালুরোনিক'],
    ceramide: ['ceramide', 'ceramides', 'সিরামাইড'],
    'salicylic acid': ['salicylic acid', 'salicylic', 'bha', 'স্যালিসাইলিক'],
    'glycolic acid': ['glycolic acid', 'glycolic', 'aha', 'গ্লাইকোলিক'],
    'lactic acid': ['lactic acid', 'lactic'],
    pha: ['pha', 'polyhydroxy acid'],
    'benzoyl peroxide': ['benzoyl peroxide', 'benzoyl', 'বেঞ্জয়েল'],
    adapalene: ['adapalene', 'অ্যাডাপালিন'],
    'azelaic acid': ['azelaic acid', 'azelaic', 'অ্যাজেলাইক'],
    'kojic acid': ['kojic acid', 'kojic'],
    arbutin: ['arbutin', 'alpha arbutin'],
    'tranexamic acid': ['tranexamic acid', 'tranexamic', 'txa'],
    'snail mucin': ['snail mucin', 'snail', 'স্নেইল'],
    centella: ['centella', 'cica', 'centella asiatica', 'সেন্টেলা'],
    propolis: ['propolis', 'প্রোপোলিস'],
    'tea tree': ['tea tree', 'teatree', 'টি ট্রি'],
    aloe: ['aloe', 'aloe vera', 'এলোভেরা'],
    shea: ['shea', 'shea butter', 'শিয়া'],
    'zinc oxide': ['zinc oxide', 'zinc'],
    'titanium dioxide': ['titanium dioxide', 'titanium'],
    peptides: ['peptide', 'peptides', 'পেপটাইড'],
    squalane: ['squalane', 'স্কোয়ালেন'],
    panthenol: ['panthenol', 'b5', 'provitamin b5'],
    allantoin: ['allantoin'],
    glycerin: ['glycerin', 'glycerine', 'glycerol'],
  },
  freeFrom: {
    'fragrance-free': ['fragrance free', 'fragrance-free', 'no fragrance', 'without fragrance', 'parfum free', 'ফ্রেগরেন্স ফ্রি', 'সুগন্ধি ছাড়া'],
    'alcohol-free': ['alcohol free', 'alcohol-free', 'no alcohol', 'without alcohol', 'অ্যালকোহল ফ্রি'],
    'non-comedogenic': ['non comedogenic', 'non-comedogenic', 'does not clog pores', 'won t clog pores', 'নন কমেডোজেনিক'],
    'paraben-free': ['paraben free', 'paraben-free', 'no paraben', 'প্যারাবেন ফ্রি'],
    'sulfate-free': ['sulfate free', 'sulfate-free', 'sls free', 'no sulfate', 'সালফেট ফ্রি'],
    vegan: ['vegan', 'ভেগান'],
    'cruelty-free': ['cruelty free', 'cruelty-free', 'not tested on animals', 'ক্রুয়েলটি ফ্রি'],
    halal: ['halal', 'হালাল'],
    'pregnancy-safe': ['pregnancy safe', 'pregnancy-safe', 'safe during pregnancy', 'pregnant', 'breastfeeding', 'গর্ভবতী'],
    'fungal-acne-safe': ['fungal acne safe', 'fungal acne', 'malassezia safe', 'ফাঙ্গাল অ্যাকনে'],
    hypoallergenic: ['hypoallergenic', 'hypo allergenic'],
    'oil-free': ['oil free', 'oil-free', 'no oil', 'অয়েল ফ্রি'],
    'silicone-free': ['silicone free', 'silicone-free'],
    'reef-safe': ['reef safe', 'reef-safe'],
  },
  form: {
    gel: ['gel', 'জেল'],
    cream: ['cream', 'ক্রিম'],
    lotion: ['lotion', 'লোশন'],
    foam: ['foam', 'ফোম'],
    balm: ['balm', 'বাম'],
    oil: ['face oil', ' facial oil', 'oil cleanser', 'ক্লেনজিং অয়েল'],
    mist: ['mist', 'স্প্রে মিস্ট'],
    serum: ['serum', 'সিরাম'],
    ampoule: ['ampoule', 'অ্যাম্পুল'],
    essence: ['essence', 'এসেন্স'],
    toner: ['toner', 'টোনার'],
    cleanser: ['cleanser', 'face wash', 'facewash', 'ফেসওয়াশ', 'ক্লেনজার'],
    scrub: ['scrub', 'স্ক্রাব'],
    mask: ['mask', 'মাস্ক'],
    stick: ['stick', 'স্টিক'],
    pad: ['pad', 'প্যাড'],
    powder: ['powder', 'পাউডার'],
    spray: ['spray', 'স্প্রে'],
  },
  finish: {
    matte: ['matte', 'ম্যাট'],
    dewy: ['dewy', 'ডিউই'],
    satin: ['satin', 'সাটিন'],
    glossy: ['glossy', 'gloss', 'শাইন', 'গ্লসি'],
    natural: ['natural finish', 'ন্যাচারাল'],
    luminous: ['luminous', 'radiant finish'],
  },
  routineStep: {
    cleanse: ['cleanser', 'face wash', 'facewash', 'cleansing', 'ফেসওয়াশ'],
    tone: ['toner', 'টোনার'],
    treat: ['serum', 'essence', 'ampoule', 'treatment', 'actives', 'সিরাম', 'অ্যাম্পুল'],
    moisturize: ['moisturizer', 'moisturiser', 'cream', 'lotion', 'emulsion', 'ময়েশ্চারাইজার', 'ক্রিম'],
    protect: ['sunscreen', 'sunblock', 'spf', 'sun protection', 'সানস্ক্রিন'],
    exfoliate: ['exfoliator', 'scrub', 'peel', 'aha', 'bha', 'pha'],
    mask: ['mask', 'মাস্ক'],
    eye: ['eye cream', 'eye serum', 'eye care', 'আই ক্রিম'],
    lip: ['lip balm', 'lip care', 'lipstick', 'lip gloss', 'লিপস্টিক', 'লিপ'],
    body: ['body lotion', 'body wash', 'body care', 'hand cream', 'foot cream'],
    hair: ['shampoo', 'conditioner', 'hair serum', 'hair oil', 'scalp', 'চুল'],
  },
  country: {
    Korea: ['korea', 'korean', 'south korea', 'কোরিয়া', 'কোরিয়ান', 'দক্ষিণ কোরিয়া'],
    Japan: ['japan', 'japanese', 'জাপান', 'জাপানি'],
    China: ['china', 'chinese', 'চায়না', 'চীন'],
    India: ['india', 'indian', 'ভারত', 'ইন্ডিয়া'],
    USA: ['usa', 'america', 'american', ' united states', 'আমেরিকা'],
    Thailand: ['thailand', 'thai', 'থাইল্যান্ড'],
    France: ['france', 'french', 'ফ্রান্স'],
    UK: ['uk', 'united kingdom', 'england', 'ব্রিটেন'],
    Bangladesh: ['bangladesh', 'bangladeshi', 'বাংলাদেশ'],
  },
  color: {
    red: ['red', 'লাল'],
    pink: ['pink', 'গোলাপি'],
    maroon: ['maroon', 'মেরুন'],
    wine: ['wine', 'ওয়াইন'],
    burgundy: ['burgundy', 'বারগান্ডি'],
    nude: ['nude', 'নিউড'],
    beige: ['beige', 'বেইজ'],
    brown: ['brown', 'বাদামি', 'ব্রাউন'],
    black: ['black', 'কালো'],
    white: ['white', 'সাদা'],
    blue: ['blue', 'নীল'],
    green: ['green', 'সবুজ'],
    yellow: ['yellow', 'হলুদ'],
    orange: ['orange', 'কমলা'],
    purple: ['purple', 'বেগুনি'],
    violet: ['violet', 'ভায়োলেট'],
    gold: ['gold', 'golden', 'সোনালি'],
    silver: ['silver', 'রুপালি'],
    coral: ['coral', 'কোরাল'],
    peach: ['peach', 'পিচ'],
    mauve: ['mauve', 'মেভ'],
    berry: ['berry', 'বেরি'],
    rose: ['rose', 'রোজ'],
    plum: ['plum', 'প্লাম'],
    lavender: ['lavender', 'ল্যাভেন্ডার'],
    mint: ['mint', 'মিন্ট'],
    teal: ['teal'],
    turquoise: ['turquoise'],
    gray: ['gray', 'grey', 'ধূসর'],
    ivory: ['ivory', 'আইভরি'],
    tan: ['tan', 'ট্যান'],
    olive: ['olive', 'অলিভ'],
    magenta: ['magenta'],
    fuchsia: ['fuchsia'],
    crimson: ['crimson'],
    scarlet: ['scarlet'],
    charcoal: ['charcoal'],
  },
  negation: ['without', 'no', 'not', 'free from', 'free of', 'except', 'ছাড়া', 'ছারা', 'বাদ দিয়ে', 'bad diye', 'bade', 'na', 'nai', 'nei'],
  season: {
    summer: ['summer', 'গরম', 'গ্রীষ্ম'],
    winter: ['winter', 'শীত'],
    monsoon: ['monsoon', 'বর্ষা'],
    humid: ['humid', 'humidity', 'ঘাম', 'sweat'],
    pollution: ['pollution', 'ধুলা', 'dust'],
    'acne prone': ['summer acne', 'sweat acne'],
  },
  gender: {
    men: ['men', 'man', 'male', 'for him', 'পুরুষ', 'ছেলে'],
    women: ['women', 'woman', 'female', 'for her', 'নারী', 'মেয়ে'],
    unisex: ['unisex', 'সবার জন্য'],
  },
  age: {
    teen: ['teen', 'teenage', 'teenager', 'কিশোর', 'টিন'],
    '18+': ['18+', 'adult', 'প্রাপ্তবয়স্ক'],
    '20s': ['20s', 'twenties'],
    '30s': ['30s', 'thirties'],
    '40+': ['40+', '40s', 'mature', 'matures'],
    baby: ['baby', ' babies', 'kids', 'children', 'শিশু', 'বাচ্চা'],
    mother: ['mother', 'mom', 'mum', 'মা', 'আম্মু'],
    father: ['father', 'dad', 'বাবা'],
  },
};

// Color families used when a shade name contains a specific color word.
const COLOR_FAMILIES = {
  burgundy: ['red', 'maroon'],
  wine: ['red', 'maroon'],
  crimson: ['red'],
  scarlet: ['red'],
  rose: ['pink', 'red'],
  berry: ['pink', 'red'],
  plum: ['purple', 'pink'],
  mauve: ['purple', 'pink'],
  coral: ['pink', 'orange'],
  peach: ['pink', 'orange'],
  ivory: ['white', 'beige'],
  tan: ['beige', 'brown'],
};

const BANGLA_DIGITS = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };

// Shade labels are often concatenated ("801PeachPink", "817BrideRed"). Split
// camelCase and digit boundaries before looking for color words.
export function splitWords(s) {
  return String(s == null ? '' : s)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2');
}

export function normalize(s) {
  return String(s == null ? '' : s)
    .replace(/[০-৯]/g, (d) => BANGLA_DIGITS[d] || d)
    .toLowerCase()
    // \p{M} keeps Bangla vowel signs/virama: without it "প্রো" collapses to
    // "প র" and falsely matches unrelated English words like "pores".
    .replace(/[^\p{L}\p{M}\p{N}+.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripHtml(s) {
  return String(s == null ? '' : s)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/p>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeKey(k) {
  return String(k == null ? '' : k).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

export function humanizeKey(k) {
  return String(k == null ? '' : k).replace(/_+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function labelFor(k) {
  const key = normalizeKey(k);
  return LABEL_MAP[key] || humanizeKey(key);
}

// Build a flat phrase -> concept index once.
let INDEX = null;
function index() {
  if (INDEX) return INDEX;
  const entries = [];
  for (const [kind, group] of Object.entries(ONTOLOGY)) {
    if (Array.isArray(group) || typeof group !== 'object') continue;
    for (const [canonical, phrases] of Object.entries(group)) {
      for (const phrase of phrases) entries.push({ kind, canonical, phrase: normalize(phrase) });
    }
  }
  entries.sort((a, b) => b.phrase.length - a.phrase.length);
  INDEX = entries;
  return INDEX;
}

export function matchOntology(text) {
  const hay = ' ' + normalize(text) + ' ';
  const hits = [];
  const seen = new Set();
  for (const e of index()) {
    if (!e.phrase) continue;
    const key = e.kind + ':' + e.canonical;
    if (seen.has(key)) continue;
    if (hay.includes(' ' + e.phrase + ' ') || (e.phrase.length >= 8 && hay.includes(e.phrase))) {
      seen.add(key);
      hits.push({ kind: e.kind, canonical: e.canonical, phrase: e.phrase });
    }
  }
  return hits;
}

export function parseMoney(text) {
  const raw = String(text == null ? '' : text).replace(/[০-৯]/g, (d) => BANGLA_DIGITS[d] || d);
  const norm = raw.replace(/(\d),(\d)/g, '$1$2').replace(/(\d),(\d)/g, '$1$2');
  let min = null;
  let max = null;

  const range = norm.match(/(?:between\s+)?(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(?:k|হাজার|thousand)?\s*(?:-|–|to|theke|and)\s*(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i);
  if (range) {
    const a = toNumber(range[1], range[3]);
    const b = toNumber(range[2], range[3]);
    if (a && b) { min = Math.min(a, b); max = Math.max(a, b); }
  }
  if (max == null) {
    // Bangla puts the amount first: "১০০০ টাকার নিচে".
    const after = norm.match(/(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?\s*(?:taka|টাকা|৳)?(?:র)?\s*(?:er\s+)?(?:niche|নিচে|kom|কম)/i);
    if (after) max = toNumber(after[1], after[2]);
  }
  if (max == null) {
    const under = norm.match(/(?:under|below|less than|niche|নিচে|কম|cheaper than|within)\s*(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i);
    if (under) max = toNumber(under[1], under[2]);
  }
  if (min == null && max == null) {
    const singleK = norm.match(/(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)\b/i);
    if (singleK) { const v = toNumber(singleK[1], singleK[2]); if (v) { min = v; max = v; } }
  }
  if (max == null) {
    const over = norm.match(/(?:over|above|more than|beshi|বেশি)\s*(?:৳|bdt|taka|tk)?\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i);
    if (over) min = toNumber(over[1], over[2]);
  }
  if (min == null && max == null) {
    const single = norm.match(/(?:৳|bdt|taka|tk)\s*(\d+(?:\.\d+)?)\s*(k|হাজার|thousand)?/i)
      || norm.match(/(\d+(?:\.\d+)?)\s*(?:৳|bdt|taka|tk)/i);
    if (single) { const v = toNumber(single[1], single[2]); if (v) { min = v; max = v; } }
  }
  return { min, max };
}

function toNumber(n, suffix) {
  let v = parseFloat(String(n).replace(/[^\d.]/g, ''));
  if (!Number.isFinite(v)) return null;
  if (suffix && /^(k|হাজার|thousand)$/i.test(suffix)) v *= 1000;
  return v;
}

export function parseSizeToken(text) {
  const m = String(text == null ? '' : text).match(/(\d+(?:\.\d+)?)\s*(ml|m\s*l|millilit(?:er|re)s?|g|gm|gms|gram(?:s)?|oz|ounce(?:s)?|pc|pcs|piece(?:s)?)\b/i);
  if (!m) return null;
  let unit = m[2].toLowerCase().replace(/\s+/g, '');
  if (/^(ml|millilit)/.test(unit)) unit = 'ml';
  else if (/^(g|gm|gms|gram)/.test(unit)) unit = 'g';
  else if (/^oz|ounce/.test(unit)) unit = 'oz';
  else unit = 'pc';
  let value = parseFloat(m[1]);
  if (unit === 'oz') { value = Math.round(value * 29.5735 * 10) / 10; unit = 'ml'; }
  return { value, unit };
}

export function parseSpfPa(text) {
  const s = String(text == null ? '' : text);
  const spf = s.match(/\bspf\s*(\d{1,2})\+?/i);
  const pa = s.match(/\bpa\s*(\+{1,4})/i);
  return {
    spf: spf ? parseInt(spf[1], 10) : null,
    pa: pa ? pa[1].length : null,
  };
}

export function colorTags(text) {
  // Split concatenated shade labels ("801PeachPink") before looking for colors.
  const hay = ' ' + normalize(splitWords(text)) + ' ';
  const out = new Set();
  for (const [canonical, phrases] of Object.entries(ONTOLOGY.color)) {
    if (phrases.some((p) => hay.includes(' ' + normalize(p) + ' '))) {
      out.add(canonical);
      for (const fam of COLOR_FAMILIES[canonical] || []) out.add(fam);
    }
  }
  return [...out];
}

export function detectFreeFrom(text) {
  const hay = ' ' + normalize(text) + ' ';
  const out = [];
  for (const [canonical, phrases] of Object.entries(ONTOLOGY.freeFrom)) {
    if (phrases.some((p) => hay.includes(' ' + normalize(p) + ' '))) out.push(canonical);
  }
  return [...new Set(out)];
}

const STEP_BY_CATEGORY = [
  [/clean|face ?wash|wash/i, 'cleanse'],
  [/toner/i, 'tone'],
  [/serum|essence|ampoule|treatment|active/i, 'treat'],
  [/moist|cream|lotion|emulsion/i, 'moisturize'],
  [/sun|spf|sunscreen|sunblock/i, 'protect'],
  [/scrub|exfoli|peel/i, 'exfoliate'],
  [/mask/i, 'mask'],
  [/eye/i, 'eye'],
  [/lip/i, 'lip'],
  [/body|hand|foot/i, 'body'],
  [/hair|shampoo|conditioner|scalp/i, 'hair'],
];

export function routineStepFor(category, name) {
  // Category wins: a "Sun Serum" is a sunscreen before it is a serum.
  for (const [re, step] of STEP_BY_CATEGORY) if (re.test(String(category || ''))) return step;
  for (const [re, step] of STEP_BY_CATEGORY) if (re.test(String(name || ''))) return step;
  return null;
}

export function parseRequest(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s.startsWith('{') || s.startsWith('[')) {
      try { obj = JSON.parse(s); } catch (e) { obj = { query: s }; }
    } else {
      obj = { query: s };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) obj = { query: String(obj == null ? '' : obj) };
  // Same JSON-query handling as the built Parse node: an object-only call like
  // {"sort":"popularity"} must not leave the raw JSON string as the query.
  if (typeof obj.query === 'string' && /^[\[{]/.test(obj.query.trim())) {
    const rawQ = obj.query;
    try {
      const inner = JSON.parse(rawQ);
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        const hasText = ['query', 'input', 'message', 'task', 'request'].some((k) => inner[k] != null && inner[k] !== '');
        obj = Object.assign({}, obj, inner);
        if (!hasText) {
          obj.query = '';
          for (const k of ['input', 'message', 'task', 'request']) {
            if (typeof obj[k] === 'string' && obj[k].trim() === String(rawQ).trim()) obj[k] = '';
          }
        }
      }
    } catch (e) {}
  }

  const pick = (...keys) => {
    for (const k of keys) {
      if (obj[k] != null && obj[k] !== '') return obj[k];
    }
    return null;
  };

  const query = String(pick('query', 'input', 'message', 'task', 'request') || '').trim();
  const actionRaw = String(pick('action') || 'search').toLowerCase();
  const action = ['search', 'similar', 'facets', 'shades'].includes(actionRaw) ? actionRaw : 'search';
  // Ranking wording carries the sort intent in the query itself — don't rely
  // on the model passing sort. An explicit sort still wins below.
  const inferredSort = (() => {
    if (/\b(?:highest|top|best|most)[\s-]+(?:rated|rating|reviewed|reviews?)\b|\bsort(?:ed)?\s+by\s+rating\b/i.test(query)) return 'rating';
    if (/\b(?:best|top|most)[\s-]*(?:sell(?:ing|ers?)|sold)\b|\b(?:most|top)\s+popular\b|\bpopular\s+(?:products?|items?)\b|\btrending\b/i.test(query)) return 'popularity';
    if (/\b(?:newest|latest|new arrivals?|just arrived|new products?)\b/i.test(query)) return 'newest';
    if (/\b(?:discounted|discount|on sale|flash sale|sale (?:products?|items?|ones?))\b/i.test(query)) return 'discount';
    if (/\b(?:cheapest|lowest price|lowest priced)\b/i.test(query)) return 'price_asc';
    if (/\b(?:best value|value for money)\b/i.test(query)) return 'value';
    return 'relevance';
  })();

  // A product-type word is a real scope, so "best-selling moisturizers" cannot
  // return the store's best-selling cosmetics (live 2026-11-29).
  const CATEGORY_HINTS = [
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
  const categoryTerms = [];
  for (const [re, terms] of CATEGORY_HINTS) {
    if (!re.test(query)) continue;
    for (const t of terms) if (!categoryTerms.includes(t)) categoryTerms.push(t);
  }

  const attributes = {};
  const rawAttrs = obj.attributes && typeof obj.attributes === 'object' ? obj.attributes : {};
  for (const [k, v] of Object.entries(rawAttrs)) {
    const key = normalizeKey(k);
    if (!key || v == null || v === '') continue;
    attributes[key] = Array.isArray(v) ? v.map(String) : [String(v)];
  }
  // convenience aliases
  for (const key of ['skin_type', 'skin_concern', 'key_benefits', 'country']) {
    if (obj[key] != null && obj[key] !== '') attributes[key] = Array.isArray(obj[key]) ? obj[key].map(String) : [String(obj[key])];
  }
  if (obj.benefit) attributes.key_benefits = Array.isArray(obj.benefit) ? obj.benefit.map(String) : [String(obj.benefit)];

  const mustNot = [];
  for (const v of [].concat(obj.must_not || obj.mustNot || [])) if (v != null && v !== '') mustNot.push(String(v));

  const profile = obj.profile && typeof obj.profile === 'object' ? obj.profile : {};
  const money = parseMoney(query);
  const minPrice = obj.min_price != null && obj.min_price !== '' ? Number(obj.min_price) : (obj.budget_min != null ? Number(obj.budget_min) : money.min);
  const maxPrice = obj.max_price != null && obj.max_price !== '' ? Number(obj.max_price) : (obj.budget_max != null ? Number(obj.budget_max) : money.max);
  const spfpa = parseSpfPa(query);
  const digits = query.replace(/\s+/g, '');
  const barcode = obj.barcode ? String(obj.barcode) : (/^\d{8,14}$/.test(digits) ? digits : null);

  let size = obj.size ? parseSizeToken(obj.size) : parseSizeToken(query);
  const parsed = {
    action,
    query,
    categoryTerms: action === 'search' ? categoryTerms : [],
    attributes,
    mustNot,
    category: obj.category ? String(obj.category).trim() : null,
    brand: obj.brand ? String(obj.brand).trim() : null,
    color: obj.color ? String(obj.color).trim().toLowerCase() : null,
    explicitColor: !!obj.color,
    size,
    minPrice: Number.isFinite(minPrice) ? minPrice : null,
    maxPrice: Number.isFinite(maxPrice) ? maxPrice : null,
    inStockOnly: !(obj.in_stock_only === false || obj.in_stock_only === 'false' || obj.in_stock_only === 0 || obj.in_stock_only === '0'),
    sort: String(obj.sort || inferredSort).toLowerCase(),
    limit: Math.max(1, Math.min(20, parseInt(obj.limit, 10) || 6)),
    productId: obj.product_id != null ? parseInt(obj.product_id, 10) : (obj.productId != null ? parseInt(obj.productId, 10) : (obj.id != null ? parseInt(obj.id, 10) : null)),
    barcode,
    spf: spfpa.spf,
    paLevel: spfpa.pa,
    profile,
    softTerms: [],
    hardAttributes: attributes,
    embedText: query,
    queryText: query,
  };
  return resolveOntology(parsed);
}

// Adds ontology-derived soft terms, colors, profile boosts, sizes, negations.
export function resolveOntology(p) {
  const hits = matchOntology(p.query);
  const terms = new Set();
  // Only meaning-bearing kinds become soft facet boosts. Form/routine/age/season
  // words are too generic ("cream") and are handled by the text/vector score.
  const qColors = colorTags(p.query);
  // A color word inside a product/line name ("Medicube Red Acne Body Peeling
  // Shot") is not a color filter. Only treat an inferred color as a hard
  // filter when the customer is shopping a color-variable category.
  const colorShopping = /\bcolou?r\b|\b(?:lipsticks?|lip gloss(?:es)?|lip liners?|lip tints?|lip oils?|lip balms?|liquid lips?|blush(?:es)?|eyeshadow|eye shadow|eyeliners?|mascara|foundations?|concealers?|primers?|highlighters?|bronzers?|contours?|nail polish|nail paint|kajal|kohl|লিপস্টিক|লিপ গ্লস|ব্লাশ|আইশ্যাডো)\b/i.test(p.query);
  for (const h of hits) {
    if (h.kind === 'freeFrom' || h.kind === 'negation' || h.kind === 'color') continue;
    if (h.canonical === 'redness' && qColors.includes('red')) continue; // "red lipstick" is not redness
    if (h.kind === 'concern' || h.kind === 'skinType' || h.kind === 'ingredient' || h.kind === 'country') terms.add(h.canonical);
  }
  // profile is a preference, never a hard gate (structured facets can be incomplete)
  if (p.profile && typeof p.profile === 'object') {
    const prof = [p.profile.skin, p.profile.concern].filter(Boolean).join(' ');
    for (const h of matchOntology(prof)) {
      if (h.kind === 'skinType' || h.kind === 'concern' || h.kind === 'ingredient') terms.add(h.canonical);
    }
    const budget = parseMoney(String(p.profile.budget || ''));
    if (p.minPrice == null && budget.min != null) p.minPrice = budget.min;
    if (p.maxPrice == null && budget.max != null) p.maxPrice = budget.max;
    void 0;
  }
  // explicit color input or a color word in the query
  // INCI codes ("CI 77007") are not in the ontology; add them verbatim so the
  // ingredient_tokens overlap boost finds the exact product.
  for (const m of p.query.match(/\bCI\s*\d{3,6}\b/gi) || []) terms.add(normalize(m));
  if (p.color) { terms.add(p.color); }
  for (const c of qColors) { terms.add(c); if (!p.color && (p.explicitColor || colorShopping)) p.color = c; }
  // free-from / negation phrases: boost tagged products and exclude the
  // ingredient the customer asked to avoid. Never a synthetic facet key
  // (admin fields are dynamic; "fragrance_free" may not exist).
  for (const h of hits) {
    if (h.kind === 'freeFrom') {
      terms.add(h.canonical);
      const excluded = {
        'fragrance-free': 'fragrance', 'alcohol-free': 'alcohol', 'paraben-free': 'paraben',
        'sulfate-free': 'sulfate', 'oil-free': 'oil', 'silicone-free': 'silicone',
      }[h.canonical];
      if (excluded) p.mustNot.push(excluded);
    }
  }
  // "without X" / "X ছাড়া" -> must_not
  const negRe = /(?:without|no|not|free from|free of|ছাড়া|ছারা)\s+([\p{L}\p{N}][\p{L}\p{N}\s-]{1,40})/giu;
  let m;
  while ((m = negRe.exec(p.query))) {
    const term = m[1].trim().replace(/\s+(?:please|pls|diyo|dao|chai|lagbe)$/i, '').trim();
    if (term) p.mustNot.push(term);
  }
  for (const h of hits) if (h.kind === 'negation') { /* marker only */ }
  // size from an explicit fragment in the query ("50ml", "80 gm")
  if (!p.size) p.size = parseSizeToken(p.query);
  p.mustNot = [...new Set(p.mustNot.map((t) => String(t).trim()).filter(Boolean))];
  p.softTerms = [...new Set([...terms].map((t) => normalize(t)).filter(Boolean))];
  // A customer typing a product name ("Insight Pro Concealer Palette",
  // "Dr Althea 345 Relief Cream 50ml") is doing an identity lookup, not a
  // generic browse. Without this, name similarity has weight 0 and a similar
  // product (e.g. the Corrector palette) can outrank the exact one.
  const productNameLike = /(?:^|\s)(?:[A-Z0-9][\w&'’.-]*)(?:\s+[A-Z0-9][\w&'’.-]*){2,}/.test(p.query);
  const mode = p.action === 'similar' ? 'similar'
    : hits.some((h) => h.kind === 'ingredient') ? 'ingredient'
    : /\b(best|top|new|cheap|popular|discount|deal|offer)\b/i.test(p.query) ? 'ranking'
    : productNameLike ? 'identity'
    : p.category ? 'category'
    : 'generic';
  p.mode = mode;
  const expanded = [p.query];
  for (const t of p.softTerms) expanded.push(t);
  p.embedText = expanded.join(' ').replace(/\s+/g, ' ').trim();
  return p;
}

export function tokenize(text) {
  return normalize(text).split(' ').filter((t) => t.length >= 2);
}

export function ngrams(text, max = 3) {
  const toks = tokenize(text);
  const out = new Set();
  for (let n = 1; n <= Math.min(max, toks.length); n++) {
    for (let i = 0; i + n <= toks.length; i++) out.add(toks.slice(i, i + n).join(' '));
  }
  return [...out];
}
