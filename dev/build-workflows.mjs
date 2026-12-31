// Builds n8n workflow JSON for Part 2 (specialists + agent-chat main).
//   node dev/build-workflows.mjs
// Writes into dev/out/ ready for dev/deploy.mjs.
import fs from 'node:fs';
import * as P from './prompts.js';
import { MODEL_NODE, modelNodeFields } from './model-config.mjs';
import { stableId } from './node-id.mjs';
import { LABEL_MAP, ONTOLOGY } from './catalog-ontology.mjs';
import { BUILD_SQL_CODE, FORMAT_CODE, PARSE_CODE } from './catalog-search-tool-code.mjs';

const OUT = 'dev/out';
fs.mkdirSync(OUT, { recursive: true });

// Node ids are DERIVED FROM THE NODE NAME, not random — see dev/node-id.mjs.
// A random id on every build breaks canvas groups and any other n8n-side
// reference to the old id when the workflow is PATCHed.
const node = (o) => ({ id: stableId(o.name), disabled: false, ...o });
const pos = (x, y) => [x, y];

// Sub-workflow id for the slim search tool (assigned by n8n on deploy). On a
// fresh install: deploy dev/out/searchTool.json first, then rebuild with
// SEARCH_TOOL_ID=<id> so the specialist's tool node points at it.
const SEARCH_TOOL_ID = process.env.SEARCH_TOOL_ID || 'REPLACE_WITH_SEARCH_TOOL_ID';
// Same deal for the slim product-detail tool (DETAIL_CODE below): deploy
// dev/out/productDetailTool.json first, then rebuild with DETAIL_TOOL_ID=<id>.
const DETAIL_TOOL_ID = process.env.DETAIL_TOOL_ID || 'REPLACE_WITH_DETAIL_TOOL_ID';
// Same deal for the slim read-cart tool (READ_CART_CODE below) - added
// 2026-10-22 to replace the direct httpRequestTool read-cart, which could not
// be trimmed in place (see the big comment that used to sit on that tool:
// n8n's response-optimization feature silently returns {} on this payload's
// array-rooted shape, however it's pointed). deploy dev/out/readCartTool.json
// first, then rebuild with READ_CART_TOOL_ID=<id>.
const READ_CART_TOOL_ID = process.env.READ_CART_TOOL_ID || 'REPLACE_WITH_READ_CART_TOOL_ID';
// Semantic catalog tool (tool-search-catalog). Deploy dev/out/catalogSearchTool.json
// first, then rebuild with CATALOG_SEARCH_TOOL_ID=<id>.
const CATALOG_SEARCH_TOOL_ID = process.env.CATALOG_SEARCH_TOOL_ID || 'REPLACE_WITH_CATALOG_SEARCH_TOOL_ID';
// Area-based delivery charge lookup (support specialist). Deploy
// dev/out/deliveryTool.json first, then rebuild with DELIVERY_TOOL_ID=<id>.
const DELIVERY_TOOL_ID = process.env.DELIVERY_TOOL_ID || 'REPLACE_WITH_DELIVERY_TOOL_ID';

// Credentials for the catalog tool: embeddings + the n8n Postgres (pgvector).
let credConfig = {};
try { credConfig = JSON.parse(fs.readFileSync('.n8n-credentials.json', 'utf8')); } catch {}
const EMBED_CRED = {
  id: process.env.EMBED_CRED_ID || credConfig.EMBED_CRED_ID || 'NZ6P1UaAuMYlAFa1',
  name: process.env.EMBED_CRED_NAME || credConfig.EMBED_CRED_NAME || 'Gemini API Palm v3',
};
const PG_CRED = {
  id: process.env.PG_CRED_ID || credConfig.PG_CRED_ID || 'REPLACE_WITH_PG_CRED_ID',
  name: process.env.PG_CRED_NAME || credConfig.PG_CRED_NAME || 'fastmart Postgres (fastmart_ai DB)',
};

// ---- language model node (shared; provider chosen in model-config.mjs) -----
function modelNode(x, y) {
  return node({ ...modelNodeFields(), position: pos(x, y) });
}

// ---- HTTP request tool (httpRequestTool 4.2, proven in spike) ------------
// `optimize`, when passed, turns on the node's own built-in "Response
// Optimization" (httpRequestTool's optimizeResponse/dataField/fieldsToInclude
// params - n8n's native feature for exactly this: trimming a raw API JSON
// blob down to the few fields the LLM actually needs before it's spent as
// context). `optimize.dataField` names the array/object of interest when the
// real payload sits inside an envelope (e.g. `{data: [...]}`); `optimize.fields`
// is the comma-separated allowlist applied to it. Only use this where the real
// response shape has been verified live (see git history / PR description) -
// guessing field names here fails SILENTLY (empty tool result, not an error),
// exactly the n8n failure class AGENTS.md §2 warns about.
function httpTool({ name, description, method, url, queryParams, bodyParams, optimize }) {
  const p = {
    name,
    description,
    toolDescription: description,
    method,
    url,
    authentication: 'none',
    sendHeaders: false,
    options: { response: { response: { neverError: true, responseFormat: optimize ? 'json' : 'text', outputPropertyName: 'data' } } },
  };
  if (queryParams) {
    p.sendQuery = true;
    p.specifyQuery = 'manually';
    p.queryParameters = { parameters: queryParams };
  } else if (bodyParams) {
    p.sendBody = true;
    p.specifyBody = 'json';
    p.jsonBody = '={{ JSON.stringify({' + bodyParams.map((q) => JSON.stringify(q.name) + ': ' + q.expr).join(', ') + '}) }}';
  } else {
    p.sendBody = false;
  }
  if (optimize) {
    p.optimizeResponse = true;
    p.responseType = 'json';
    if (optimize.dataField) p.dataField = optimize.dataField;
    p.fieldsToInclude = 'selected';
    p.fields = optimize.fields;
  }
  return p;
}

// Generic tool text builder for specialist prompts (kept minimal; prompts are
// already self-describing, tools carry their own descriptions).

// ---- sub-workflow specialist -------------------------------------------------
function specialistWorkflow(name, promptText, { tools = [], formatJs, prepareJs, returnSteps = false, retry = false, maxIterations = 6 } = {}) {
  const nodes = [];
  const connections = {};

  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );

  const prepare = node({
    parameters: {
      mode: 'runOnceForAllItems',
      language: 'javaScript',
      jsCode:
        prepareJs ||
        `const q = $input.first().json.query ?? '';
return [{ json: { chatInput: String(q).trim() } }];`,
    },
    name: 'Prepare Task',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(200, 0),
  });
  nodes.push(prepare);

  // TURN GUARD — a hard per-message cap on this specialist. The orchestrator is
  // told to append the exact "[turn: ...]" token from CURRENT SHOPPING CONTEXT
  // to every specialist task. The first call for a turn is recorded in this
  // workflow's static data; a second call with the same token returns a short
  // "already answered" text and never reaches the LLM, so a retry cannot burn
  // another full specialist prompt. Each specialist has its own workflow, so
  // this caps THAT specialist at once per message (cart-add and get_current_offers
  // stay direct tools and keep their own rules). If the token is missing (older
  // callers, manual tests), the guard allows the call rather than blocking it.
  const guard = node({
    parameters: {
      mode: 'runOnceForAllItems',
      language: 'javaScript',
      jsCode:
        `const q = String($input.first().json.chatInput ?? '');
const m = q.match(/\\[turn:\\s*([^\\]]+)\\]/i);
const turnId = m ? m[1].trim().slice(0, 200) : '';
let skip = false;
if (turnId) {
  try {
    const store = $getWorkflowStaticData('global');
    const calls = (store.specialistCalls && typeof store.specialistCalls === 'object') ? store.specialistCalls : {};
    if (calls[turnId]) {
      skip = true;
    } else {
      calls[turnId] = Date.now();
      const keys = Object.keys(calls);
      if (keys.length > 500) {
        keys.sort((a, b) => calls[a] - calls[b]).slice(0, keys.length - 500).forEach((k) => { delete calls[k]; });
      }
      store.specialistCalls = calls;
    }
  } catch (e) {}
}
return [{ json: {
  chatInput: q.replace(/\\[turn:\\s*[^\\]]+\\]/gi, '').trim(),
  skip,
  skipText: skip ? 'This specialist was already called for this message. Use the result already in the conversation; do not search again.' : '',
} }];`,
    },
    name: 'Turn Guard',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(400, 0),
  });
  nodes.push(guard);

  const skipIf = node({
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [
          {
            id: 'turn-already-called',
            leftValue: '={{ $json.skip }}',
            rightValue: '',
            operator: { type: 'boolean', operation: 'true', singleValue: true },
          },
        ],
        combinator: 'and',
      },
      options: {},
    },
    name: 'Already Called?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2.2,
    position: pos(600, 0),
  });
  nodes.push(skipIf);

  const skipReply = node({
    parameters: {
      mode: 'runOnceForAllItems',
      language: 'javaScript',
      jsCode:
        `const j = $input.first().json || {};
return [{ json: { text: j.skipText || 'This specialist was already called for this message. Use the result already in the conversation; do not search again.' } }];`,
    },
    name: 'Skip Reply',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(600, 180),
  });
  nodes.push(skipReply);

  const agent = node({
    parameters: {
      promptType: 'define',
      text: '={{ $json.chatInput }}',
      // maxIterations caps how many LLM round-trips a specialist may spend. The
      // default (10) let product_discovery burn 38 parallel searches and then
      // return "Agent stopped due to max iterations." — see PLAN.md perf notes.
      options: { systemMessage: promptText, returnIntermediateSteps: !!returnSteps, maxIterations },
    },
    name: 'AI Agent',
    type: '@n8n/n8n-nodes-langchain.agent',
    typeVersion: 2,
    position: pos(800, 0),
    // The model API returns transient 503s under load; a retry keeps a blip from
    // costing the customer an answer. Only enabled for READ-ONLY specialists —
    // retrying a workflow that already mutated the cart could double-add.
    ...(retry ? { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 } : {}),
  });
  nodes.push(agent);
  connections['Sub Trigger'] = { main: [[{ node: 'Prepare Task', type: 'main', index: 0 }]] };
  connections['Prepare Task'] = { main: [[{ node: 'Turn Guard', type: 'main', index: 0 }]] };
  connections['Turn Guard'] = { main: [[{ node: 'Already Called?', type: 'main', index: 0 }]] };
  // IF output 0 = true (this turn already called this specialist) -> Skip Reply;
  // output 1 = false -> the normal agent. Both paths return a { text } item.
  connections['Already Called?'] = { main: [[{ node: 'Skip Reply', type: 'main', index: 0 }], [{ node: 'AI Agent', type: 'main', index: 0 }]] };
  connections[MODEL_NODE.nodeName] = { ai_languageModel: [[{ node: 'AI Agent', type: 'ai_languageModel', index: 0 }]] };

  nodes.push(modelNode(800, -180));

  let ty = 180;
  for (const t of tools) {
    const tn = node({
      parameters: t.params,
      name: t.name,
      type: t.type || 'n8n-nodes-base.httpRequestTool',
      typeVersion: t.typeVersion || 4.2,
      position: pos(1040, ty),
    });
    nodes.push(tn);
    connections[tn.name] = { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] };
    ty += 160;
  }

  const fmt = node({
    parameters: {
      mode: 'runOnceForAllItems',
      language: 'javaScript',
      jsCode:
        formatJs ||
        `const out = $input.first().json.output;
const raw = typeof out === 'string' ? out : (out?.output ?? JSON.stringify(out));
let text = String(raw ?? '').replace(/<[^>]+>/g, '').trim();
// Never hand the orchestrator the agent's raw "Agent stopped due to max
// iterations." — it used to be paraphrased into a vague apology for the
// customer. Product discovery salvages a real answer instead; the others say so
// plainly. (Same leak class, fixed in one place per specialist.)
if (/max iterations/i.test(text)) text = 'I could not finish that just now — could you rephrase it or narrow it down a little?';
return [{ json: { text } }];`,
    },
    name: 'Format Out',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(800, 260),
  });
  nodes.push(fmt);
  connections['AI Agent'] = { main: [[{ node: 'Format Out', type: 'main', index: 0 }]] };

  const wf = { name, nodes, connections, settings: { executionOrder: 'v1' } };
  return wf;
}

// ---------------------------------------------------------------------------
// Slim product-search tool (its own sub-workflow).
// The store's /api/v4/products returns ~13 KB of JSON per call; the specialist
// used to shove that raw payload into its context on every search, which is what
// drove one turn to ~145k input tokens. This tool hits the same endpoint and
// returns one compact line per product — same facts, a fraction of the tokens.
// ---------------------------------------------------------------------------
const SEARCH_CODE = `
const j = $input.first().json ?? {};
const kw = String(j.query ?? j.input ?? '').trim().slice(0, 120) || 'popular';
const base = ($env.STORE_BASE_URL || 'http://fastmart-pro.test').replace(/\\/+$/, '');

// The store's keyword search ranks by RELEVANCE, never by price, and "limit=6"
// only ever samples that relevance-ranked order. For a price-driven ask (e.g.
// "cheapest facewash") the actual lowest-priced match in the catalogue often
// isn't even in that top-6 slice, and even among what IS returned, leaving the
// sort to the model is unreliable. When the ask looks price-driven, fetch a
// wider pool and re-sort it ourselves by the REAL price the customer pays —
// see num()/nonformated_price below, not the store's own "sort=price_low_high"
// (verified 2026-10-12: that sorts by the pre-discount "stroked" price, so a
// steeply-discounted item can rank behind a barely-discounted pricier one).
const wantsCheapest = /\\b(cheap(est)?|lowest|budget|afford(able)?|inexpensive|less\\s+than|under|below)\\b/i.test(kw);

// The price-indicator word above is an instruction to THIS TOOL (trigger the
// re-sort below) - it is never part of a product's actual name, so leaving it
// IN the STORE query breaks the literal-match search entirely (verified
// 2026-10-14: "cheapest facewash" = 0 results on both fastmart-pro.test and
// stg-admin.perfectobd.com, though "facewash" alone matches fine) - the exact
// same trap RATING_RE/COLOR_RE below already guard against, just missed for
// price. A trailing number right after it (e.g. "under 800 taka") is stripped
// too, for the same reason: a bare number also matches no product name.
// (global because a real phrasing like "affordable X under 500" matches this
// pattern TWICE - without /g, .replace() only strips the first occurrence and
// "under 500" survives in the store query, undoing the fix for that case.)
const PRICE_RE = /\\b(cheap(est)?|lowest|budget|afford(able)?|inexpensive|less\\s+than|under|below)\\b(\\s*(৳|bdt|taka)?\\s*[\\d,]+\\s*(taka|bdt|৳)?)?/gi;

// "Highest/top/best rated" or "most reviewed" (no specific product named) has
// nothing to search BY keyword — the catalogue's rating data is barely
// populated (verified 2026-10-14: a 1000-product sample out of 2687 total has
// only ~30 items with any rating at all, every one a 5.0 with 1-2 reviews) and
// none of those happen to match the "popular" fallback keyword this tool used
// before, so a customer asking for the highest-rated product got back
// whatever "popular" matched — all rating:0 — never the real 5-star items.
// The store's own sort= param is also a no-op here (verified: rating_high_low,
// top_rated, best_rating, highest_rating all return the identical order as no
// sort param at all) so there is no server-side rating sort to lean on either.
// Fix: strip the rating phrase out, then — IF a real product/category keyword
// is left (e.g. "serum" in "top rated serum") — keep searching scoped to it,
// just with a wider pool to rank within. Only go fully catalogue-wide (no
// keyword) when the ask has nothing left to scope by (e.g. just "highest
// rated products"). Same "fetch wide, re-sort for real" pattern as cheapest.
const RATING_RE = /\\b(highest|top|best|most)[\\s-]+(rated|rating|review(?:ed|s)?)\\b(\\s+(products?|items?|ones?))?/i;
const wantsRating = RATING_RE.test(kw);
const ratingResidual = wantsRating ? kw.replace(RATING_RE, ' ').replace(/\\s{2,}/g, ' ').trim() : '';
let workingKw = wantsRating ? ratingResidual : kw;
if (wantsCheapest) workingKw = workingKw.replace(PRICE_RE, ' ').replace(/\\s{2,}/g, ' ').trim() || workingKw;

// Color/shade asks ("maroon lipstick") are a dead end on both sides: the store's
// keyword search is a literal text match against the product NAME only, so a
// color word that appears nowhere in any product's name returns ZERO results
// (verified 2026-10-13: "maroon lipstick" = 0 hits, "lipstick" alone = 10) — so
// the color word must come OUT of the store query. And shades are free-text
// marketing names ("Brick Pink", "Scarlet Whisper"), never literal colors, so
// there is nothing to filter on even if it did match — only the model's own
// color judgment can map "maroon" to the shade list. The store's product list
// already carries choice_options (shade names) on every item; this tool just
// has to stop throwing that away and stop sending the color word to the store.
const COLOR_RE = /\\b(red|pink|hot\\s*pink|maroon|wine|burgundy|oxblood|nude|beige|brown|chocolate|black|white|blue|navy|green|yellow|orange|purple|violet|lilac|gold(en)?|silver|coral|peach|mauve|berry|rose|plum|rust|bronze|copper|gr[ae]y|lavender|mint|teal|turquoise|cream|ivory|tan|olive|magenta|fuchsia|crimson|scarlet|charcoal)\\b/i;
const wantsColor = COLOR_RE.test(workingKw);
const storeKw = wantsColor ? (workingKw.replace(COLOR_RE, ' ').replace(/\\s{2,}/g, ' ').trim() || workingKw) : workingKw;

// Returns { ok, status, body } — the STATUS matters. The old version resolved
// null on any trouble and threw the status away, so a 500 from the store (its
// Meilisearch down) was indistinguishable from "no products matched": the agent
// told the customer "not in our catalogue" about a product sitting on the
// homepage. A failed search must never be reported as an empty one.
function httpText(url) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve({ ok: false, status: 0, body: null }); }
    const mod = require(u.protocol === 'https:' ? 'https' : 'http');
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2000000) { req.destroy(); resolve({ ok: false, status: res.statusCode, body: null }); } });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
      res.on('error', () => resolve({ ok: false, status: res.statusCode, body: null }));
    });
    req.on('error', () => resolve({ ok: false, status: 0, body: null }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ ok: false, status: 0, body: null }); });
    req.end();
  });
}
function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{'); const k = s.indexOf('[');
  const start = i < 0 ? k : (k < 0 ? i : Math.min(i, k));
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch (e) { return null; }
}
function num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : 0; }
function taka(n) { return '\u09f3' + Math.round(Number(n) || 0).toLocaleString('en-US'); }

const ratingScoped = wantsRating && !!storeKw;
const fetchLimit = wantsRating ? (ratingScoped ? 50 : 300) : (wantsCheapest ? 30 : 6);
const kwParam = (wantsRating && !ratingScoped) ? '' : ('keyword=' + encodeURIComponent(storeKw) + '&');
const res = await httpText(base + '/api/v4/products?' + kwParam + 'limit=' + fetchLimit);
const parsed = firstJson(res.ok ? res.body : null);
let arr = parsed && Array.isArray(parsed.data) ? parsed.data : [];
if (wantsCheapest && arr.length) {
  const priceOf = (p) => num(p.nonformated_price) || num(p.main_price) || num(p.web_price);
  arr = arr.slice().sort((a, b) => priceOf(a) - priceOf(b)).slice(0, 6);
}
let noRatingData = false;
if (wantsRating) {
  const rated = arr.filter((p) => num(p.rating) > 0);
  if (rated.length) {
    arr = rated.sort((a, b) => num(b.rating) - num(a.rating) || num(b.total_reviews) - num(a.total_reviews) || num(b.num_of_sale) - num(a.num_of_sale)).slice(0, 6);
  } else {
    // Even the wide pool had nothing rated — be honest about it instead of
    // silently handing back unrelated rating:0 products as "highest rated".
    noRatingData = true;
    arr = [];
  }
}

// A search that never ran is NOT a search that found nothing. Say so in a form
// the specialist cannot mistake for an empty catalogue, and forbid the wording
// that made the bug visible ("couldn't find it in our catalogue").
if (!parsed) {
  return [{ json: { text: 'SEARCH UNAVAILABLE - the store search did not run' + (res.status ? ' (HTTP ' + res.status + ')' : ' (no response)') +
    '. Do NOT say the product does not exist, is out of stock, or is not in the catalogue - you have no result either way. Tell the customer the catalogue search is temporarily unavailable and to try again in a moment.\\nMETA_PRODUCT_IDS: none' } }];
}

if (!arr.length) {
  if (noRatingData) {
    return [{ json: { text: 'NO RATING DATA - scanned a wide sample of the catalogue and found no product with a real customer rating yet. Do NOT invent or imply a "highest rated" product. Tell the customer the store does not have enough reviews yet to rank by rating, and offer to recommend by popularity/best-sellers instead.\\nMETA_PRODUCT_IDS: none' } }];
  }
  return [{ json: { text: 'No products matched "' + kw + '". Try a broader or different keyword.' } }];
}

const lines = arr.map((p) => {
  const price = num(p.nonformated_price) || num(p.main_price) || num(p.web_price);
  const was = num(p.stroked_price);
  const stock = p.in_stock ? ('IN STOCK (' + (Number(p.current_stock) || 0) + ' left)') : 'OUT OF STOCK';
  const size = p.custom_size ? ' ' + String(p.custom_size) : '';
  const disc = (was > price && price > 0) ? ' (was ' + taka(was) + ')' : '';
  const hasOpts = (p.variant_product === true || Number(p.variant_product) > 0);
  const shadeNames = wantsColor && Array.isArray(p.choice_options) && Array.isArray(p.choice_options[0] && p.choice_options[0].options)
    ? p.choice_options[0].options.slice(0, 12)
    : null;
  const opts = shadeNames && shadeNames.length
    ? ' | SHADES: ' + shadeNames.join(', ')
    : (hasOpts ? ' | SIZE OPTIONS (choose one)' : ' | no size options');
  // Rating is advertised in this tool's own description but was never actually
  // in the line (verified 2026-10-14) — most products have none, so only show
  // it when the store actually has a real rating for this product.
  const rating = num(p.rating);
  const reviews = num(p.total_reviews);
  const ratingTxt = rating > 0 ? (' | ' + rating.toFixed(1) + '★ (' + reviews + ' review' + (reviews === 1 ? '' : 's') + ')') : '';
  return '- id=' + p.id + ' | ' + String(p.name ?? '').trim() + size + ' | ' + taka(price) + disc + ' | ' + stock + opts + ratingTxt;
});

const text = 'Search "' + kw + '" - ' + arr.length + ' result(s), prices in BDT (\u09f3):\\n' + lines.join('\\n') +
  '\\nPass an id= to cart-add or product_detail. Only recommend or add items marked IN STOCK. A size printed in the product name (e.g. "(50ml)") is part of the name — it is NOT an option. Only a line marked "SIZE OPTIONS" needs a chosen option name (call product_detail for the exact names).' +
  (wantsColor ? '\\nA line marked "SHADES" lists that product' + "'" + 's real shade names (not literal colors) - use your own color judgment to pick the one(s) that plausibly match what the customer asked for, and pass the EXACT shade text as the variant when it is added to cart.' : '');
return [{ json: { text } }];
`;

function searchToolWorkflow() {
  const nodes = [];
  const connections = {};
  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: SEARCH_CODE },
      name: 'Search',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(240, 0),
    }),
  );
  connections['Sub Trigger'] = { main: [[{ node: 'Search', type: 'main', index: 0 }]] };
  return { name: 'tool-search-products', nodes, connections, settings: { executionOrder: 'v1' } };
}

// ---------------------------------------------------------------------------
// Slim product-detail tool (its own sub-workflow).
// /api/v3/products/{id} returns ~14.5k chars for ONE product — photos, tags,
// meta, rating breakouts and a 7k-char HTML description. Measured on exec 1731:
// that single observation was 14,553 chars (~3,638 tokens), 93% of ALL tool
// output in the turn, and the specialist re-sends it on every later LLM call.
// This returns only what the agent actually uses: identity, price and stock,
// the exact size-option names with their prices and stock, and the description
// as plain text (the HTML strips down to ~450 chars — no real loss).
// ---------------------------------------------------------------------------
const DETAIL_CODE = `
const LABELS = ${JSON.stringify(LABEL_MAP)};
const j = $input.first().json ?? {};
const pidRaw = String(j.query ?? j.input ?? j.product_id ?? j.id ?? '');
const pid = (pidRaw.match(/[0-9]+/) || [''])[0];
const base = ($env.STORE_BASE_URL || 'http://fastmart-pro.test').replace(/\\/+$/, '');

if (!pid) {
  return [{ json: { text: 'No product id was passed. Pass the numeric id from a search_products result, e.g. 1.' } }];
}

// Returns { ok, status, body } — the status matters: a failed lookup must never
// read as "this product does not exist" (the same trap the search tool had).
function httpText(url) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve({ ok: false, status: 0, body: null }); }
    const mod = require(u.protocol === 'https:' ? 'https' : 'http');
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2000000) { req.destroy(); resolve({ ok: false, status: res.statusCode, body: null }); } });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
      res.on('error', () => resolve({ ok: false, status: res.statusCode, body: null }));
    });
    req.on('error', () => resolve({ ok: false, status: 0, body: null }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ ok: false, status: 0, body: null }); });
    req.end();
  });
}
function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{'); const k = s.indexOf('[');
  const start = i < 0 ? k : (k < 0 ? i : Math.min(i, k));
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch (e) { return null; }
}
function num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : 0; }
function taka(n) { return '\u09f3' + Math.round(Number(n) || 0).toLocaleString('en-US'); }
function strip(s) {
  return String(s == null ? '' : s)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \\t\\r\\n]+/g, ' ')
    .trim();
}

const res = await httpText(base + '/api/v3/products/' + encodeURIComponent(pid));
const parsed = firstJson(res.ok ? res.body : null);
if (!parsed) {
  return [{ json: { text: 'DETAIL UNAVAILABLE - the store did not return this product' + (res.status ? ' (HTTP ' + res.status + ')' : ' (no response)') +
    '. Do NOT say the product does not exist or is out of stock - you have no result either way. Recommend from the search result you already have, or say the catalogue is temporarily unavailable.' } }];
}
const p = Array.isArray(parsed.data) ? parsed.data[0] : parsed.data;
if (!p) return [{ json: { text: 'No product found with id=' + pid + '.' } }];

const brand = p.brand && typeof p.brand === 'object' ? (p.brand.name ?? '') : (p.brand ?? '');
const cat = p.category && typeof p.category === 'object' ? (p.category.name ?? '') : (p.category ?? '');
const out = ['Product id=' + p.id + ' | ' + String(p.name ?? '').trim() + (brand ? ' | brand ' + brand : '') + (cat ? ' | category ' + cat : '')];

const variants = Array.isArray(p.variant) ? p.variant : [];
if (variants.length) {
  const opts = variants.map((v) => ({ name: String(v.variant ?? 'option'), price: num(v.discount_price) || num(v.price), qty: num(v.qty) }));
  const inStock = opts.filter((o) => o.qty > 0);
  const from = Math.min.apply(null, (inStock.length ? inStock : opts).map((o) => o.price));
  const looksSize = opts.some((o) => /\\d+\\s*(ml|g|gm|gms|oz|pc|pcs)\\b/i.test(o.name));
  out.push('Price: from ' + taka(from) + ' (price and stock are per ' + (looksSize ? 'size' : 'shade') + ' option)');
  out.push((looksSize ? 'SIZE' : 'SHADE') + ' OPTIONS - pass exactly ONE of these as the variant argument:');
  for (const o of opts) out.push('- ' + o.name + ' | ' + taka(o.price) + ' | ' + (o.qty > 0 ? o.qty + ' in stock' : 'OUT OF STOCK'));
} else {
  out.push('Price: ' + taka(num(p.calculable_price) || num(p.main_price)) + ' | ' + (p.in_stock ? 'IN STOCK (' + num(p.current_stock) + ' left)' : 'OUT OF STOCK'));
  out.push('Size options: NONE - do NOT pass a variant for this product.');
}
out.push('Rating: ' + (num(p.rating) || 'none') + ' | sold: ' + num(p.num_of_sale));

// Custom fields: every admin-defined key, no whitelist. Known keys use the
// storefront's own labels (Skin Type / Works For / Key Benefits / Country).
const cf = p.custom_fields && typeof p.custom_fields === 'object' ? p.custom_fields : {};
function cfValues(f) {
  if (!f) return [];
  if (Array.isArray(f.values)) return f.values.map((x) => strip(String(x))).filter(Boolean);
  // Live /api/v3 shape is {type, value}: html_box -> string, select -> [{title}].
  if (f.value != null) {
    if (Array.isArray(f.value)) {
      return f.value.map((x) => {
        if (x && typeof x === 'object') return strip(String(x.title ?? x.name ?? x.value ?? ''));
        return strip(String(x));
      }).filter(Boolean);
    }
    if (typeof f.value === 'object') {
      const t = f.value.title ?? f.value.name ?? f.value.value;
      return t == null ? [] : [strip(String(t))].filter(Boolean);
    }
    return [strip(String(f.value))].filter(Boolean);
  }
  const text = strip(f.text == null ? '' : f.text);
  return text ? [text] : [];
}
function labelOf(key, f) {
  return (f && f.label) || LABELS[key] || String(key).replace(/_+/g, ' ').replace(/\\b\\w/g, (c) => c.toUpperCase());
}
const ORDER = ['skin_type', 'skin_concern', 'key_benefits', 'benefits', 'country'];
const used = {};
for (const key of ORDER) {
  const vals = cfValues(cf[key]);
  if (!vals.length) continue;
  used[key] = true;
  out.push(labelOf(key, cf[key]) + ': ' + vals.join(', ').slice(0, 900));
}
for (const [key, f] of Object.entries(cf)) {
  if (used[key]) continue;
  if (/ingredient/i.test(key) || /how.?to.?use/i.test(key) || /^description$/i.test(key)) continue;
  const vals = cfValues(f);
  if (!vals.length) continue;
  out.push(labelOf(key, f) + ': ' + vals.join(', ').slice(0, 900));
}
const ingKey = Object.keys(cf).find((k) => /ingredient/i.test(k));
if (ingKey) {
  const ing = cfValues(cf[ingKey]).join(' ');
  if (ing) out.push('Ingredients: ' + ing.slice(0, 2500));
}
const howKey = Object.keys(cf).find((k) => /how.?to.?use/i.test(k));
if (howKey) {
  const how = cfValues(cf[howKey]).join(' ');
  if (how) out.push('How to use: ' + how.slice(0, 1200));
}
const desc = strip(p.description);
const short = strip(p.short_description);
if (desc) out.push('Description: ' + desc);
if (short && short !== desc) out.push('Description (customer language): ' + short);

// Q&A is a real product surface on the storefront; it often answers expiry,
// suitability and usage questions better than the description.
try {
  const qaRes = await httpText(base + '/api/v4/product-questions/' + encodeURIComponent(pid));
  const qaParsed = firstJson(qaRes.ok ? qaRes.body : null);
  if (qaParsed && Array.isArray(qaParsed.data)) {
    const pairs = qaParsed.data.filter((q) => q && q.content && q.answer && q.answer.content).slice(0, 5);
    if (pairs.length) {
      out.push('Q&A:');
      for (const q of pairs) out.push('- Q: ' + strip(q.content).slice(0, 200) + ' | A: ' + strip(q.answer.content).slice(0, 300));
    }
  }
} catch (e) {}

return [{ json: { text: out.join('\\n').slice(0, 5000) } }];
`;

function productDetailToolWorkflow() {
  const nodes = [];
  const connections = {};
  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: DETAIL_CODE },
      name: 'Detail',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(240, 0),
    }),
  );
  connections['Sub Trigger'] = { main: [[{ node: 'Detail', type: 'main', index: 0 }]] };
  return { name: 'tool-product-detail', nodes, connections, settings: { executionOrder: 'v1' } };
}

// ---------------------------------------------------------------------------
// Slim current-offers tool (its own sub-workflow), wired directly onto the
// MAIN orchestrator (see build-main.mjs) rather than through product_discovery:
// "show me current offers" needs no multi-step product reasoning, just a
// straight read, so it skips a whole sub-agent round-trip the same way
// cart-add does. Composes three store endpoints the catalog already exposes
// (confirmed against fastmart-pro source, no store-side change needed):
//   - GET /api/v3/flash-deals            — active time-boxed campaigns
//   - GET /api/v4/combo-offers           — bundled multi-product deals
//   - GET /api/v3/products/discounted    — individual products on discount
// All three are unauthenticated storefront endpoints, same convention as
// SEARCH_CODE/DETAIL_CODE above.
// ---------------------------------------------------------------------------
const OFFERS_CODE = `
const j = $input.first().json ?? {};
// An optional flash-deal NAME the customer asked about (e.g. "K-Beauty Sale").
// Empty/missing = the general "what's on offer" summary (unchanged behavior).
const dealQuery = String(j.query ?? j.input ?? '').trim().slice(0, 120);
const base = ($env.STORE_BASE_URL || 'http://fastmart-pro.test').replace(/\\/+$/, '');

// Same ok/status-aware fetch as search/detail - a failed call must never read
// as "no offers right now" (see AGENTS.md §2/§5 on silent n8n failures).
function httpText(url) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve({ ok: false, status: 0, body: null }); }
    const mod = require(u.protocol === 'https:' ? 'https' : 'http');
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET' }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2000000) { req.destroy(); resolve({ ok: false, status: res.statusCode, body: null }); } });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
      res.on('error', () => resolve({ ok: false, status: res.statusCode, body: null }));
    });
    req.on('error', () => resolve({ ok: false, status: 0, body: null }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ ok: false, status: 0, body: null }); });
    req.end();
  });
}
function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{'); const k = s.indexOf('[');
  const start = i < 0 ? k : (k < 0 ? i : Math.min(i, k));
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch (e) { return null; }
}
function num(v) { const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : 0; }
function taka(n) { return '৳' + Math.round(Number(n) || 0).toLocaleString('en-US'); }
// flash-deals' "date" and combo-offers' "end_date" are both unix SECONDS
// (confirmed against the store's FlashDealCollection resource and GiftOffer::scopeValid,
// both compared against PHP time()) - multiply by 1000 for a JS Date.
function daysLeft(unixSeconds) {
  const ms = Number(unixSeconds) * 1000 - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.ceil(ms / 86400000);
}

// Just enough per-product metadata to build the ids/summary below - the
// product-grid block (re-fetched live in build-main.mjs) is what actually
// shows each name/price/stock, so this never formats a display line anymore.
function fmtProductMeta(p) {
  const price = num(p.nonformated_price) || num(p.main_price) || num(p.web_price);
  const was = num(p.stroked_price);
  const pct = (was > price && was > 0) ? Math.round((1 - price / was) * 100) : 0;
  return { id: Number(p.id) || 0, inStock: !!p.in_stock, pct };
}

// The customer named a SPECIFIC flash deal ("show products from the K-Beauty
// Sale") - this is a materially different question from "what's on offer"
// (which only ever lists campaign NAMES, never their products - verified
// 2026-10-14: asking for a named deal's products against the general summary
// got back unrelated store-wide discounted items with zero connection to that
// deal). Resolve the name against the real flash deal list, then fetch that
// ONE deal's actual products - a dedicated store endpoint for exactly this.
if (dealQuery) {
  const flashRes = await httpText(base + '/api/v3/flash-deals');
  const flashParsed = firstJson(flashRes.ok ? flashRes.body : null);
  if (!flashParsed) {
    return [{ json: { text: 'OFFERS UNAVAILABLE - the store did not return flash deal data just now. Do NOT say the deal does not exist - you have no result either way. Tell the customer to try again shortly.\\nMETA_PRODUCT_IDS: none' } }];
  }
  const flashDeals = Array.isArray(flashParsed.data) ? flashParsed.data : [];
  const nq = dealQuery.toLowerCase();
  const match = flashDeals.find((d) => {
    const t = String((d && d.title) || '').toLowerCase();
    return t && (t.includes(nq) || nq.includes(t));
  });
  if (!match) {
    const names = flashDeals.map((d) => String((d && d.title) || '').trim()).filter(Boolean);
    const text = names.length
      ? ('No flash deal matching "' + dealQuery + '" is running right now. Current flash sales: ' + names.join(', ') + '.\\nMETA_PRODUCT_IDS: none')
      : ('No flash deal matching "' + dealQuery + '" is running right now, and there are no active flash sales at all currently.\\nMETA_PRODUCT_IDS: none');
    return [{ json: { text } }];
  }
  const prodRes = await httpText(base + '/api/v3/flash-deal-products/' + match.id + '?limit=12');
  const prodParsed = firstJson(prodRes.ok ? prodRes.body : null);
  if (!prodParsed) {
    return [{ json: { text: 'OFFERS UNAVAILABLE - found the ' + match.title + ' flash sale but the store did not return its products just now. Do NOT say it has no products - you have no result either way. Tell the customer to try again shortly.\\nMETA_PRODUCT_IDS: none' } }];
  }
  const prodArr = Array.isArray(prodParsed.data) ? prodParsed.data : [];
  if (!prodArr.length) {
    return [{ json: { text: 'The ' + match.title + ' flash sale is running right now but has no products listed yet - check back soon!\\nMETA_PRODUCT_IDS: none' } }];
  }
  const left = daysLeft(match.date);
  const rows = prodArr.slice(0, 12).map(fmtProductMeta);
  // Cap at 5, not 6 - build-main.mjs's generic META_PRODUCT_IDS parser caps
  // every tool's ids at 5 before re-fetching the grid, so promising a 6th
  // product in the text here would silently never render as a card.
  const shown = rows.filter((r) => r.inStock).slice(0, 5);
  const ids = shown.map((r) => r.id);
  if (!ids.length) {
    return [{ json: { text: 'The ' + match.title + ' flash sale is running right now but everything in it is currently out of stock - check back soon!\\nMETA_PRODUCT_IDS: none' } }];
  }
  const bestPct = shown.reduce((m, r) => Math.max(m, r.pct), 0);
  const text = "Here's what's currently in " + match.title + (left ? ' (ends in ' + left + ' day' + (left === 1 ? '' : 's') + ')' : '') +
    ' - ' + ids.length + ' product' + (ids.length === 1 ? '' : 's') + (bestPct > 0 ? ', up to ' + bestPct + '% off' : '') + ', check them out above!' +
    '\\nMETA_PRODUCT_IDS: ' + ids.join(',') + '\\n[BLOCK product-grid]';
  return [{ json: { text } }];
}

const [flashRes, comboRes, discRes] = await Promise.all([
  httpText(base + '/api/v3/flash-deals'),
  httpText(base + '/api/v4/combo-offers?per_page=5'),
  httpText(base + '/api/v3/products/discounted?limit=12'),
]);
const flashParsed = firstJson(flashRes.ok ? flashRes.body : null);
const comboParsed = firstJson(comboRes.ok ? comboRes.body : null);
const discParsed = firstJson(discRes.ok ? discRes.body : null);

// All three calls failing is a real outage, not "there happen to be no offers" -
// the same trap the search tool guards against.
if (!flashParsed && !comboParsed && !discParsed) {
  return [{ json: { text: 'OFFERS UNAVAILABLE - the store did not return any promotion data just now. Do NOT say there are no current offers - you have no result either way. Tell the customer offers info is temporarily unavailable and to check back shortly.\\nMETA_PRODUCT_IDS: none' } }];
}

const flashDeals = flashParsed && Array.isArray(flashParsed.data) ? flashParsed.data : [];
const combos = comboParsed && Array.isArray(comboParsed.data) ? comboParsed.data : [];
const discRaw = discParsed && Array.isArray(discParsed.data) ? discParsed.data : [];

// dealCards carries the FLASH SALE/COMBO OFFER data as structured info for
// [BLOCK info-cards] ONLY - it is NOT also duplicated into the prose text
// below. Cards already show title+body, so repeating "FLASH SALE: X - ends
// in N days" as a bullet line too is pure redundancy; the orchestrator just
// passes META_INFO_CARDS_JSON through (see dev/prompts.js's offers rule).
const dealCards = [];
for (const d of flashDeals.slice(0, 3)) {
  const left = daysLeft(d && d.date);
  const title = String((d && (d.title || d.subtitle)) || 'Flash Sale').trim();
  const endTxt = left ? 'Ends in ' + left + ' day' + (left === 1 ? '' : 's') : 'Limited time';
  dealCards.push({ icon: '\u{1F525}', title, body: endTxt });
}
for (const c of combos.slice(0, 3)) {
  const left = daysLeft(c && c.end_date);
  const name = String((c && (c.combo_name || c.offer_title)) || 'Combo Offer').trim();
  const cnt = Number(c && c.products_count) || 0;
  const body = taka(c && c.combo_price) + (cnt ? ' for ' + cnt + ' items' : '') + (left ? ', ends in ' + left + ' day' + (left === 1 ? '' : 's') : '');
  dealCards.push({ icon: '\u{1F381}', title: name, body });
}

// Biggest real savings first - that is what "current offers" means to a customer,
// not whatever random order the store API happened to return.
const discounted = discRaw.map((p) => {
  const price = num(p.nonformated_price) || num(p.main_price) || num(p.web_price);
  const was = num(p.stroked_price);
  const pct = (was > price && was > 0) ? Math.round((1 - price / was) * 100) : 0;
  return { p, price, was, pct };
}).filter((x) => x.pct > 0).sort((a, b) => b.pct - a.pct).slice(0, 6);

// Only IN-STOCK items go into the grid (same rule as before), capped at 5 -
// build-main.mjs's generic META_PRODUCT_IDS parser caps every tool's ids at
// 5 before re-fetching the grid, so anything past that would never render as
// a card even if quoted in the count below. bestPct is computed from this
// same shown set, not the wider candidate pool, so the sentence never cites
// a discount that isn't actually on a card above it.
const shownDiscounted = discounted.filter((x) => x.p.in_stock).slice(0, 5);
const ids = shownDiscounted.map((x) => x.p.id);
const bestPct = shownDiscounted.reduce((m, x) => Math.max(m, x.pct), 0);

if (!dealCards.length && !ids.length) {
  return [{ json: { text: 'No active flash sales, combo offers or discounted products right now - check back soon!\\nMETA_PRODUCT_IDS: none' } }];
}

// A real sentence, not a bare label - the grid/cards below already show every
// name and price, so this adds the one thing they can't: a plain-language
// summary of what's actually on offer right now.
let intro;
if (dealCards.length && ids.length) {
  intro = "We've got some great deals running right now - check out the flash sales and combo offers above, plus " + ids.length + ' product' + (ids.length === 1 ? '' : 's') + ' currently discounted up to ' + bestPct + '% off!';
} else if (dealCards.length) {
  intro = "We've got some great flash sales and combo offers running right now - take a look above!";
} else {
  intro = 'Right now ' + ids.length + ' product' + (ids.length === 1 ? ' is' : 's are') + ' discounted up to ' + bestPct + '% off - check them out above!';
}

// Found 2026-10-22: dealCards (title+body for every flash sale/combo) used to
// be JSON-embedded right here as META_INFO_CARDS_JSON, so the orchestrator -
// and every later turn's chat memory - paid to read deal names/dates it only
// ever had to copy verbatim, never reason about (657 of this tool's ~855
// observation chars, measured live). build-main.mjs now re-fetches the same
// two endpoints itself and builds the cards deterministically (same pattern
// as cart-table/product-grid) - the bare marker is all the model needs to send.
const dealCardsFooter = dealCards.length ? '\\n[BLOCK info-cards]' : '';
const text = intro + dealCardsFooter +
  (ids.length ? '\\nMETA_PRODUCT_IDS: ' + ids.join(',') + '\\n[BLOCK product-grid]' : '\\nMETA_PRODUCT_IDS: none');
return [{ json: { text } }];
`;

function offersToolWorkflow() {
  const nodes = [];
  const connections = {};
  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: OFFERS_CODE },
      name: 'Offers',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(240, 0),
    }),
  );
  connections['Sub Trigger'] = { main: [[{ node: 'Offers', type: 'main', index: 0 }]] };
  return { name: 'tool-current-offers', nodes, connections, settings: { executionOrder: 'v1' } };
}

// ---------------------------------------------------------------------------
// Slim read-cart tool (its own sub-workflow) - added 2026-10-22.
// The direct httpRequestTool version of this returned the raw store payload
// (~550 chars for ONE line: cart_type, removable, owner_id, user_id,
// product_slug, min_order_amount, product_thumbnail_image, brand, category,
// base_price, currency_symbol, tax, shipping_cost, shipping_type,
// shipping_method, lower_limit, upper_limit - none of which the cart
// specialist ever reads) with no way to trim it: n8n's own response-
// optimization feature silently returns {} on this endpoint's array-rooted
// shape (`[{name, owner_id, cart_items:[...]}]`) no matter what dataField
// path is given - confirmed live by making the specialist report an empty
// cart that really had an item in it. This tool does the fetch + trim itself
// in a Code node instead (same pattern as SEARCH_CODE/DETAIL_CODE above),
// returning one compact line per item with exactly what the specialist's own
// prompt says it gets: "product name, price, quantity and each line's id".
// ---------------------------------------------------------------------------
const READ_CART_CODE = `
const j = $input.first().json ?? {};
const uid = String(j.query ?? j.input ?? j.user_id ?? '').trim();
const base = ($env.STORE_BASE_URL || 'http://fastmart-pro.test').replace(/\\/+$/, '');

function httpText(url, method) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve({ ok: false, status: 0, body: null }); }
    const mod = require(u.protocol === 'https:' ? 'https' : 'http');
    const req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: method || 'GET' }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 2000000) { req.destroy(); resolve({ ok: false, status: res.statusCode, body: null }); } });
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data }));
      res.on('error', () => resolve({ ok: false, status: res.statusCode, body: null }));
    });
    req.on('error', () => resolve({ ok: false, status: 0, body: null }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ ok: false, status: 0, body: null }); });
    req.end();
  });
}
function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{'); const k = s.indexOf('[');
  const start = i < 0 ? k : (k < 0 ? i : Math.min(i, k));
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch (e) { return null; }
}

if (!uid) {
  return [{ json: { text: 'No user_id was passed - cannot read the cart. Ask the orchestrator to resend it.' } }];
}

const res = await httpText(base + '/api/v3/carts/' + encodeURIComponent(uid), 'POST');
const parsed = firstJson(res.ok ? res.body : null);
if (!parsed) {
  return [{ json: { text: 'CART UNAVAILABLE - the store did not return the cart' + (res.status ? ' (HTTP ' + res.status + ')' : ' (no response)') +
    '. Do NOT say the cart is empty - you have no result either way, say you could not read it right now.' } }];
}
const shops = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.data) ? parsed.data : []);
const items = [];
for (const shop of shops) {
  for (const it of (shop && (shop.cart_items || shop.items)) || []) {
    if (!it) continue;
    items.push({
      id: it.id,
      name: String(it.product_name ?? it.name ?? 'Product'),
      variation: it.variation ? String(it.variation) : null,
      price: Number(it.price) || 0,
      quantity: Number(it.quantity) || 0,
    });
  }
}
if (!items.length) return [{ json: { text: 'Cart is empty - no items found.' } }];
const lines = items.map((it) => '- line_id=' + it.id + ' | ' + it.name + (it.variation ? ' (' + it.variation + ')' : '') + ' | ৳' + it.price.toLocaleString('en-US') + ' x' + it.quantity);
const text = 'Cart contents (' + items.length + ' line' + (items.length === 1 ? '' : 's') + '):\\n' + lines.join('\\n') + '\\nUse line_id with remove-line to remove a specific line.';
return [{ json: { text } }];
`;

function readCartToolWorkflow() {
  const nodes = [];
  const connections = {};
  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: READ_CART_CODE },
      name: 'ReadCart',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(240, 0),
    }),
  );
  connections['Sub Trigger'] = { main: [[{ node: 'ReadCart', type: 'main', index: 0 }]] };
  return { name: 'tool-read-cart', nodes, connections, settings: { executionOrder: 'v1' } };
}

// ---------------------------------------------------------------------------
// Semantic catalog tool (its own sub-workflow).
//
// pgvector lookup over catalog_products: parse the customer's need, resolve
// ontology + arbitrary admin facet values, embed the query, hybrid-rank, then
// hydrate live price/stock from /api/v3/products/{id}. Falls back to the
// keyword tool (search_products) only if this workflow reports unavailable.
// ---------------------------------------------------------------------------
function catalogSearchToolWorkflow() {
  const nodes = [];
  const connections = {};

  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );
  nodes.push(
    node({
      parameters: {
        mode: 'runOnceForAllItems',
        language: 'javaScript',
        // Function replacements: JSON contains `$`-like sequences in some
        // languages, and String.replace would interpret `$&` etc.
        jsCode: PARSE_CODE
          .replace('__ONTOLOGY__', () => JSON.stringify(ONTOLOGY))
          .replace('__LABEL_MAP__', () => JSON.stringify(LABEL_MAP)),
      },
      name: 'Parse Request',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(220, 0),
    }),
  );
  nodes.push(
    node({
      parameters: {
        conditions: {
          options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 3 },
          combinator: 'and',
          conditions: [
            { id: 'needs-embed', leftValue: '={{ $json.needsEmbed === true }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } },
          ],
        },
        options: {},
      },
      name: 'Needs Embedding?',
      type: 'n8n-nodes-base.if',
      typeVersion: 2.3,
      position: pos(440, 0),
    }),
  );
  nodes.push(
    node({
      parameters: {
        method: 'POST',
        url: '=https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent',
        authentication: 'predefinedCredentialType',
        nodeCredentialType: 'googlePalmApi',
        sendBody: true,
        specifyBody: 'json',
        jsonBody: '={{ JSON.stringify({ content: { parts: [{ text: $json.embedText }] }, taskType: "RETRIEVAL_QUERY", outputDimensionality: 768 }) }}',
        options: { timeout: 12000 },
      },
      name: 'Embed Query',
      type: 'n8n-nodes-base.httpRequest',
      typeVersion: 4.2,
      position: pos(660, -100),
      retryOnFail: true,
      maxTries: 2,
      waitBetweenTries: 400,
      onError: 'continueRegularOutput',
      credentials: { googlePalmApi: EMBED_CRED },
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: BUILD_SQL_CODE },
      name: 'Build SQL',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(880, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { operation: 'executeQuery', query: '={{ $json.sql }}', options: {} },
      name: 'Run Search',
      type: 'n8n-nodes-base.postgres',
      typeVersion: 2.7,
      position: pos(1100, 0),
      onError: 'continueRegularOutput',
      credentials: { postgres: PG_CRED },
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: FORMAT_CODE },
      name: 'Format',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(1320, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { operation: 'executeQuery', query: '={{ $json.logSql }}', options: {} },
      name: 'Log Search',
      type: 'n8n-nodes-base.postgres',
      typeVersion: 2.7,
      position: pos(1540, 0),
      onError: 'continueRegularOutput',
      credentials: { postgres: PG_CRED },
    }),
  );
  nodes.push(
    node({
      parameters: {
        mode: 'runOnceForAllItems',
        language: 'javaScript',
        jsCode: `return [{ json: { text: $('Format').first().json.text } }];`,
      },
      name: 'Format Out',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(1760, 0),
    }),
  );

  connections['Sub Trigger'] = { main: [[{ node: 'Parse Request', type: 'main', index: 0 }]] };
  connections['Parse Request'] = { main: [[{ node: 'Needs Embedding?', type: 'main', index: 0 }]] };
  connections['Needs Embedding?'] = { main: [[{ node: 'Embed Query', type: 'main', index: 0 }], [{ node: 'Build SQL', type: 'main', index: 0 }]] };
  connections['Embed Query'] = { main: [[{ node: 'Build SQL', type: 'main', index: 0 }]] };
  connections['Build SQL'] = { main: [[{ node: 'Run Search', type: 'main', index: 0 }]] };
  connections['Run Search'] = { main: [[{ node: 'Format', type: 'main', index: 0 }]] };
  connections['Format'] = { main: [[{ node: 'Log Search', type: 'main', index: 0 }]] };
  connections['Log Search'] = { main: [[{ node: 'Format Out', type: 'main', index: 0 }]] };

  return { name: 'tool-search-catalog', nodes, connections, settings: { executionOrder: 'v1' } };
}

// ---------------------------------------------------------------------------
// Specialists
// ---------------------------------------------------------------------------

const productDiscovery = specialistWorkflow('specialist-product-discovery', P.PRODUCT_DISCOVERY, {
  retry: true,
  // returnIntermediateSteps is what lets Format Out salvage a real answer from
  // the searches when the agent burns its iterations (see formatJs below).
  // Read-only specialist, so there is no cart-safety reason to withhold steps.
  returnSteps: true,
  tools: [
    {
      // Primary search: meaning + filters + arbitrary admin attributes. The
      // keyword tool below stays as the explicit fallback.
      name: 'search_catalog',
      type: '@n8n/n8n-nodes-langchain.toolWorkflow',
      typeVersion: 2.1,
      params: {
        name: 'search_catalog',
        description: P.TOOL.searchCatalog,
        source: 'database',
        workflowId: { value: CATALOG_SEARCH_TOOL_ID },
        // This n8n version drops every argument from a multi-parameter
        // toolWorkflow call. Keep the tool to ONE string argument (`input`
        // holding a JSON object), the same shape the keyword tool uses; the
        // sub-workflow's Parse Request already parses a JSON string.
        workflowInputs: { mappingMode: 'defineBelow', value: null },
      },
    },
    {
      name: 'search_products',
      type: '@n8n/n8n-nodes-langchain.toolWorkflow',
      typeVersion: 2.1,
      params: {
        name: 'search_products',
        description: P.TOOL.searchProducts,
        source: 'database',
        workflowId: { value: SEARCH_TOOL_ID },
        workflowInputs: { mappingMode: 'defineBelow', value: null },
      },
      // NOTE: the search returns a compact list (see searchToolWorkflow). The
      // store's own search cannot filter by price (Meilisearch has no filterable
      // attributes — ?max_price= 500s), so budget is enforced by the prompt from
      // the returned prices.
    },
    {
      // Underscored, because a toolWorkflow name allows letters, numbers and
      // underscores only. Backed by the slim tool (DETAIL_CODE) rather than the
      // raw store payload — see its comment for the measurement.
      name: 'product_detail',
      type: '@n8n/n8n-nodes-langchain.toolWorkflow',
      typeVersion: 2.1,
      params: {
        name: 'product_detail',
        description: P.TOOL.productDetail,
        source: 'database',
        workflowId: { value: DETAIL_TOOL_ID },
        workflowInputs: { mappingMode: 'defineBelow', value: null },
      },
    },
  ],
  formatJs: `const inp = $input.first().json;
const out = inp.output;
const raw = typeof out === 'string' ? out : (out?.output ?? JSON.stringify(out));
let text = String(raw ?? '').replace(/<[^>]+>/g, '');

function idsFrom(s) {
  const m = String(s).match(/META_PRODUCT_IDS:\\s*([\\d,\\s]+|none)/i);
  if (!m || !m[1] || /^none$/i.test(m[1].trim())) return [];
  return [...new Set(m[1].split(',').map((x) => parseInt(x, 10)).filter(Number.isFinite))];
}
let product_ids = idsFrom(text);

// When the agent runs out of iterations it returns the bare string
// "Agent stopped due to max iterations." — no answer at all, though the searches
// it did run are sitting in intermediateSteps. That string must never reach the
// customer (the orchestrator used to paraphrase it as "the search didn't
// complete"), and the turn must still be useful, so rebuild the reply from the
// results already collected. This is deterministic — no model call, so it cannot
// loop or fail the way the agent did.
// Only replace the model's text when it produced NO answer at all. A reply that
// simply omitted the META footer (e.g. "this comes in 15ml or 45ml — which one?")
// is a real answer and must be left alone: overwriting it with a product list
// would silently discard a clarifying question.
const exhausted = /max iterations/i.test(text);
if (exhausted) {
  let budget = null;
  try {
    const task = String($('Sub Trigger').first().json.query ?? '');
    const bm = task.match(/under\\s*(?:৳|BDT\\s*)?([\\d,]+)/i);
    if (bm) { const n = parseInt(String(bm[1]).replace(/,/g, ''), 10); if (n > 0) budget = n; }
  } catch (e) {}

  const found = [];
  const seen = {};
  for (const st of (inp.intermediateSteps || [])) {
    const tool = String((st && st.action && st.action.tool) || '');
    if (tool !== 'search_products' && tool !== 'search_catalog') continue;
    let obs = st && st.observation;
    // Tool observations arrive as a JSON string such as
    // [{"text":"Search ...\\n- id=..."}] — not an array. Parse it first, or
    // every "- id=" line stays inside one JSON line and nothing is salvaged.
    if (typeof obs === 'string') {
      try {
        const parsed = JSON.parse(obs);
        if (Array.isArray(parsed)) obs = parsed.map((x) => (x && x.text) || '').join('\\n');
        else if (parsed && typeof parsed.text === 'string') obs = parsed.text;
      } catch (e) {}
    }
    if (Array.isArray(obs)) obs = obs.map((x) => (x && x.text) || '').join('\\n');
    else if (obs && typeof obs === 'object') obs = obs.text || '';
    for (const line of String(obs || '').split('\\n')) {
      const m = line.match(/^- id=(\\d+) \\| (.+?) \\| ৳([\\d,]+)[^|]*\\| ([^|]+)\\|/);
      if (!m) continue;
      const id = parseInt(m[1], 10);
      if (!id || seen[id]) continue;
      seen[id] = true;
      if (!/in stock/i.test(m[4])) continue;
      found.push({ id, name: m[2].trim(), price: parseInt(m[3].replace(/,/g, ''), 10) });
    }
  }
  found.sort((a, b) => a.price - b.price);
  const within = budget ? found.filter((p) => p.price <= budget) : found;
  const picks = (within.length ? within : found).slice(0, 4);
  if (picks.length) {
    const head = within.length
      ? 'Here are the best in-stock options I found for you:'
      : 'Nothing in stock came in under ৳' + budget + ', but these are in stock:';
    text = head + '\\n' + picks.map((p) => p.name + ' — ৳' + p.price.toLocaleString('en-US')).join('\\n')
      + '\\nMETA_PRODUCT_IDS: ' + picks.map((p) => p.id).join(',')
      + '\\n[BLOCK product-grid]';
    product_ids = picks.map((p) => p.id);
  } else {
    // Nothing salvageable and no answer from the model — say so honestly.
    text = "I couldn't find anything in stock for that just now. Try a different product name or category and I'll take another look."
      + '\\nMETA_PRODUCT_IDS: none';
    product_ids = [];
  }
}

// KEEP the META_PRODUCT_IDS footer in text: the orchestrator parses product ids from it.
// The main workflow Response node strips it before replying to the customer.
text = text.replace(/\\\\n{2,}/g, '\\\\n').trim();
return [{ json: { text, product_ids } }];`,
});

// Area-based delivery charge lookup. The store ships by area_wise_shipping:
// /api/v3/cities returns 68 cities and /api/v3/areas-by-city/{id} returns that
// city's areas with the real `cost` (Dhaka City = 60, every other city = 100
// live 2026-12-22). The support specialist calls this with the customer's own
// area words before quoting any delivery charge, so "Naogaon delivery" gets
// 100 (never the 60 inside-Dhaka rate from store-settings) and an uncertain
// "not sure if inside Dhaka" gets both rates explained indirectly.
const DELIVERY_CODE = `
const j = $input.first().json ?? {};
let raw = '';
const pick = (typeof j === 'object' && j !== null) ? (j.query ?? j.input ?? j.message ?? j.request ?? j.text ?? j.area ?? j.city ?? '') : j;
if (typeof pick === 'string') raw = pick;
else if (pick && typeof pick === 'object') raw = JSON.stringify(pick);
else raw = String(pick ?? '');
if (!raw && typeof j === 'string') raw = j;
raw = raw.trim();
const base = ($env.STORE_BASE_URL || 'http://fastmart-pro.test').replace(/\\/+$/, '');

function httpJson(url) {
  return new Promise(function (resolve) {
    var u;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve(null); }
    var mod = require(u.protocol === 'https:' ? 'https' : 'http');
    var req = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'GET' }, function (res) {
      var data = '';
      res.on('data', function (c) { data += c; if (data.length > 4000000) { req.destroy(); resolve(null); } });
      res.on('end', function () { try { resolve(data ? JSON.parse(data) : null); } catch (e) { resolve(null); } });
      res.on('error', function () { resolve(null); });
    });
    req.on('error', function () { resolve(null); });
    req.setTimeout(15000, function () { req.destroy(); resolve(null); });
    req.end();
  });
}
function norm(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9\\u0980-\\u09FF]+/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();
}
function coreName(s) {
  return norm(String(s == null ? '' : s).replace(/\\s*\\([^)]*\\)\\s*/g, ' '))
    .replace(/\\b(area|district|city)\\b/g, ' ')
    .replace(/\\s+/g, ' ')
    .trim();
}
function fmt(n) { return '৳' + Math.round(Number(n) || 0).toLocaleString('en-US'); }
function matchesPlace(q, name) {
  const core = coreName(name);
  const full = norm(name);
  if (!core) return 0;
  if (q.indexOf(full) !== -1) return 1000 + full.length;
  if (q === core || q.indexOf(' ' + core + ' ') !== -1 || q.indexOf(core + ' ') === 0 || q.slice(-(core.length + 1)) === ' ' + core) return core.length;
  return 0;
}

const citiesJson = await httpJson(base + '/api/v3/cities');
const cities = citiesJson && Array.isArray(citiesJson.data) ? citiesJson.data : (Array.isArray(citiesJson) ? citiesJson : []);
if (!cities.length) {
  return [{ json: { text: 'DELIVERY UNAVAILABLE - the store did not return its city/area list just now. Do NOT guess a delivery charge; tell the customer the delivery charge lookup is temporarily unavailable and give the shipping page https://perfectobd.com/pages/shipping-delivery.' } }];
}
async function areasFor(cityId) {
  const aj = await httpJson(base + '/api/v3/areas-by-city/' + encodeURIComponent(cityId));
  return aj && Array.isArray(aj.data) ? aj.data : [];
}
function costsOf(areas) {
  return [...new Set(areas.map(function (a) { return Number(a && a.cost); }).filter(function (n) { return Number.isFinite(n) && n > 0; }))];
}
const insideCity = cities.find(function (c) { return Number(c.id) === 708 || /^dhaka city$/i.test(norm(c.name)); }) || null;
const outsideCity = cities.find(function (c) { return !insideCity || Number(c.id) !== Number(insideCity.id); }) || null;
let insideRate = 60;
let outsideRate = 100;
if (insideCity) { const cs = costsOf(await areasFor(insideCity.id)); if (cs.length) insideRate = Math.min.apply(null, cs); }
if (outsideCity) { const cs = costsOf(await areasFor(outsideCity.id)); if (cs.length) outsideRate = Math.max.apply(null, cs); }

function bothText(prefix, ask) {
  return prefix +
    '\\nInside Dhaka City: ' + fmt(insideRate) + ' per order (1-2 business days).' +
    '\\nOutside Dhaka City: ' + fmt(outsideRate) + ' per order (2-4 business days).' +
    '\\nAnswer indirectly if the customer is unsure: "if your area is inside Dhaka City, delivery charge is ' + fmt(insideRate) + '; otherwise it is ' + fmt(outsideRate) + '."' +
    (ask ? ' Ask which area/city they are in if they want the exact charge.' : '') +
    '\\nInclude https://perfectobd.com/pages/shipping-delivery. Free shipping over the current promotion threshold may apply — use shipping-offer if asked.';
}

const q = norm(raw);
if (!q) {
  return [{ json: { text: bothText('DELIVERY CHARGE (no area given):', true) } }];
}
const uncertain = /\\b(not sure|unsure|don't know|dont know|do not know|maybe|might be|confused|no idea|which one)\\b|jani na|ki na|konota|নিশ্চিত না|জানি না|মনে নেই|হতে পারে/i.test(raw);
if (uncertain) {
  return [{ json: { text: bothText('DELIVERY CHARGE (customer is unsure of the area):', true) } }];
}
const explicitOutside = /outside|dhakar?\\s*bair|dhaka\\s*er?\\s*bair|\\bbaire\\b|বাইরে/i.test(raw);
if (explicitOutside) {
  return [{ json: { text: 'DELIVERY CHARGE: OUTSIDE Dhaka City — ' + fmt(outsideRate) + ' per order (2-4 business days). Quote this exact charge and include https://perfectobd.com/pages/shipping-delivery.' } }];
}

const matched = [];
for (let i = 0; i < cities.length; i++) {
  const c = cities[i];
  const score = matchesPlace(q, c.name);
  if (score > 0) matched.push({ city: c, score: score, core: coreName(c.name) });
}
matched.sort(function (a, b) {
  if (b.score !== a.score) return b.score - a.score;
  return (a.core === 'dhaka' ? 1 : 0) - (b.core === 'dhaka' ? 1 : 0);
});
if (matched.length) {
  const hit = matched[0];
  const city = hit.city;
  const cs = costsOf(await areasFor(city.id));
  const isInside = Number(city.id) === 708 || hit.core === 'dhaka';
  const cost = cs.length ? (isInside ? Math.min.apply(null, cs) : Math.max.apply(null, cs)) : (isInside ? insideRate : outsideRate);
  const text = 'DELIVERY CHARGE: "' + String(city.name) + '" is ' + (isInside ? 'INSIDE Dhaka City' : 'OUTSIDE Dhaka City') + ' — ' +
    fmt(cost) + ' per order (' + (isInside ? '1-2' : '2-4') + ' business days). Quote this exact charge for this place (do NOT quote the other rate) and include https://perfectobd.com/pages/shipping-delivery.' +
    (isInside ? '' : ' Savar, Narayanganj, Tongi and Gazipur are treated as outside Dhaka City.');
  return [{ json: { text: text } }];
}

// No city matched: check Dhaka City area names (Dhanmondi, Mirpur, Uttara, ...).
const dhakaAreas = insideCity ? await areasFor(insideCity.id) : [];
let areaHit = null;
for (let i = 0; i < dhakaAreas.length; i++) {
  const a = dhakaAreas[i];
  const score = matchesPlace(q, a && a.name);
  if (score > 0 && (!areaHit || score > areaHit.score)) areaHit = { area: a, score: score };
}
if (areaHit) {
  const cost = Number(areaHit.area.cost) || insideRate;
  return [{ json: { text: 'DELIVERY CHARGE: "' + String(areaHit.area.name) + '" is an area of Dhaka City (INSIDE Dhaka) — ' + fmt(cost) + ' per order (1-2 business days). Quote this exact charge and include https://perfectobd.com/pages/shipping-delivery.' } }];
}
const explicitInside = /inside\\s+(?:dhaka|city)|within\\s+dah?ka|dhaka\\s*city|ভিতরে|ঢাকায়|ঢাকা\\s*সিটি/i.test(raw);
if (explicitInside) {
  return [{ json: { text: 'DELIVERY CHARGE: INSIDE Dhaka City — ' + fmt(insideRate) + ' per order (1-2 business days). Quote this exact charge and include https://perfectobd.com/pages/shipping-delivery.' } }];
}
return [{ json: { text: bothText('DELIVERY CHARGE: could not match "' + raw.slice(0, 80) + '" to a city/area.', true) } }];
`;

function deliveryToolWorkflow() {
  const nodes = [];
  const connections = {};
  nodes.push(
    node({
      parameters: { events: 'worklfow_call', inputSource: 'passthrough' },
      name: 'Sub Trigger',
      type: 'n8n-nodes-base.executeWorkflowTrigger',
      typeVersion: 1.2,
      position: pos(0, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: DELIVERY_CODE },
      name: 'Delivery Charge',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(240, 0),
    }),
  );
  connections['Sub Trigger'] = { main: [[{ node: 'Delivery Charge', type: 'main', index: 0 }]] };
  return { name: 'tool-delivery-charge', nodes, connections, settings: { executionOrder: 'v1' } };
}

// Live store-settings lookup (business-settings API, public, no auth) - see
// AGENTS.md / the 2026-10-22 API audit: the delivery/shipping figures in
// SUPPORT_POLICIES above are hand-typed and go stale the moment an admin
// changes them in the store's own settings panel. This gives support_specialist
// a way to read the REAL current values instead of only reciting the hardcoded
// text. Same minimal direct-httpRequestTool pattern as orderSpecialist's
// track-order (no separate formatting sub-step needed - the model reads the
// raw {type,value} pairs itself). Deliberately whitelists only the 3 types
// confirmed to exist and matter here (fastmart-pro BusinessSetting seed data,
// 2026-10-22) rather than the unfiltered endpoint, which also returns dozens
// of unrelated admin toggles. NOTE: this does NOT cover the "free shipping
// over ৳X" claim in SUPPORT_POLICIES - that threshold lives in a separate,
// time-boxed admin promo table (shipping_discounts) with no public API at
// all, so it stays an unverified, possibly-stale figure either way; see the
// "ORDER PROBLEM"-style caveat in the prompt below.
const storeSettingsTool = {
  name: 'store-settings',
  // httpRequestTool 4.2 (the version used everywhere else in this file)
  // SILENTLY drops optimizeResponse/dataField/fieldsToInclude/fields on
  // deploy - this n8n instance only honors them from 4.5 on. Found 2026-10-22
  // by deploying with 4.2 kept, then reading the live node back: the params
  // this file sent were gone with no error anywhere (exactly the silent n8n
  // failure class AGENTS.md §2 warns about) - verify with
  // `node dev/read-wf.mjs` or the n8n MCP's get_workflow_details after any
  // future change to an `optimize:` tool, don't trust a clean deploy alone.
  typeVersion: 4.5,
  params: httpTool({
    name: 'store-settings',
    description:
      "Get the store's official contact details (phone/email/address) and shipping type. Call this when the customer asks for phone/email/address. Do NOT use it for delivery charge by area — always use delivery_charge for delivery/shipping charges.",
    method: 'GET',
    url: `=${P.STORE}/api/v3/business-settings?q=flat_rate_shipping_cost,shipping_type,contact_phone,contact_email,contact_address`,
    // Verified live 2026-10-22: raw reply is {data:[{type,value,image_url,
    // redirect_url,popup_product_name,popup_category_name,popup_flash_deal_name,
    // popup_brand_name}, ...]} - 6 junk fields per row the model never reads,
    // only type/value matter (it already reads these as "raw {type,value} pairs").
    optimize: { dataField: 'data', fields: 'type,value' },
  }),
};

// Found 2026-10-22 (user-supplied swagger.yaml + live curl against stg-admin):
// GET /api/v4/discover-offers?category=shipping returns the store's REAL,
// currently-active free-shipping minimum cart amount (min_cart_amount /
// formatted_min_cart_amount / is_valid) - confirmed live to be ৳1,200, not the
// ৳1,500 this prompt hardcoded everywhere until this same commit. That number
// is a time-boxed admin promotion (has start_date/end_date), not a fixed
// policy, so it can drift from the hardcoded fallback again at any time - this
// tool is how the model catches that instead of repeating a stale figure
// forever. user_id is a required query param on this endpoint but doesn't
// change the fields we read (verified: identical min_cart_amount/is_valid
// with a nonsense id) - 'guest' is just a placeholder, not a real cart id.
const shippingOfferTool = {
  name: 'shipping-offer',
  typeVersion: 4.5, // see the note on storeSettingsTool above
  params: httpTool({
    name: 'shipping-offer',
    description:
      "Get the store's REAL current free-shipping minimum cart amount and whether that promotion is currently active. Always call this instead of quoting a number from memory when the customer asks about the free-shipping threshold specifically.",
    method: 'GET',
    url: `=${P.STORE}/api/v4/discover-offers?user_id=guest&category=shipping`,
    // Verified live 2026-10-22: raw reply is {data:[{...~30 fields: combo_name,
    // offer_cover, thumbnail, items, combo_items, conditions, shipping_discount
    // object, etc.}], pagination:{...}} - only 3 fields ever matter here.
    optimize: { dataField: 'data', fields: 'min_cart_amount,formatted_min_cart_amount,is_valid' },
  }),
};

const deliveryChargeTool = {
  // Underscored: toolWorkflow names allow letters, numbers and underscores only.
  name: 'delivery_charge',
  type: '@n8n/n8n-nodes-langchain.toolWorkflow',
  typeVersion: 2.1,
  params: {
    name: 'delivery_charge',
    description: P.TOOL.deliveryCharge,
    source: 'database',
    workflowId: { value: DELIVERY_TOOL_ID },
    workflowInputs: { mappingMode: 'defineBelow', value: null },
  },
};

const supportSpecialist = specialistWorkflow('specialist-support', P.SUPPORT_SPECIALIST, { retry: true, tools: [storeSettingsTool, shippingOfferTool, deliveryChargeTool] });

const cartSpecialist = specialistWorkflow('specialist-cart', P.CART_SPECIALIST, {
  // returnSteps: needed so Format Out below can check whether remove-line
  // actually ran and actually succeeded, instead of trusting the model's own
  // prose - see the formatJs comment for the live-reproduced bug this fixes.
  returnSteps: true,
  prepareJs: `const q = String($input.first().json.query ?? '');
return [{ json: { chatInput: q } }];`,
  tools: [
    {
      // Backed by the slim tool (READ_CART_CODE) rather than the raw store
      // payload - see its comment above for why the quick native-trim trick
      // doesn't work on this endpoint's shape.
      name: 'read_cart',
      type: '@n8n/n8n-nodes-langchain.toolWorkflow',
      typeVersion: 2.1,
      params: {
        name: 'read_cart',
        description: P.TOOL.getCart,
        source: 'database',
        workflowId: { value: READ_CART_TOOL_ID },
        workflowInputs: { mappingMode: 'defineBelow', value: null },
      },
    },
    {
      name: 'cart-summary',
      typeVersion: 4.5, // see the note on storeSettingsTool above
      params: httpTool({
        name: 'cart-summary',
        description: P.TOOL.cartSummary,
        method: 'GET',
        url: `=${P.STORE}/api/v3/cart-summary/{{ $fromAI('user_id', 'the cart user_id (exact id from [guest cart user: ...])', 'string') }}`,
        // Verified live 2026-10-22: raw reply also has calculable_sub_total,
        // grand_total_value, coupon_code, coupon_applied, shipping_discount{} -
        // the tool's own description promises exactly "subtotal, shipping,
        // discount and the grand total", so that's all that's kept.
        optimize: { fields: 'sub_total,shipping_cost,discount,grand_total' },
      }),
    },
    {
      name: 'remove-line',
      params: httpTool({
        name: 'remove-line',
        description: 'Remove one full cart line by its line id (line ids come from read_cart). Executes immediately.',
        method: 'DELETE',
        url: `=${P.STORE}/api/v3/carts/{{ $fromAI('line_id', 'the cart line id to remove', 'number') }}`,
      }),
    },
  ],
  formatJs: `const outObj = $input.first().json;
const out = outObj.output;
const raw = typeof out === 'string' ? out : (out?.output ?? JSON.stringify(out));
let text = String(raw ?? '').replace(/<[^>]+>/g, '').replace(/\\n{2,}/g, '\\n').trim();
// Same max-iterations leak class as the other specialists. A cart specialist that
// ran out of turns may or may not have mutated the cart, so it must not guess
// state either way — just say the action did not complete.
if (/max iterations/i.test(text)) text = 'I could not finish that cart action just now — could you try once more?';

// Reproduced live 2026-10-22: the model can reply "removed! your cart is
// empty" while NEVER calling remove-line at all - the real cart (checked
// directly against the store) still had the item. Exactly the silent-tool
// -call class AGENTS.md section 2 warns about: never trust the model's own
// prose as proof an action happened. Ground truth here is remove-line's own
// observation, not the words the model chose to write.
// httpRequestTool wraps a 'text' response as [{data: "<the actual JSON text,
// itself escaped>"}] - the SAME nested-string shape ORDER_STATUS_FORMAT_JS
// already has to unwrap below for track-order. Found live 2026-10-22: a plain
// regex on the raw observation never matches (the quotes are escaped a layer
// deep), so a removal that genuinely succeeded was still reported as failed.
function unwrapObs(v) {
  let cur = v;
  for (let d = 0; d < 6; d++) {
    if (typeof cur === 'string') {
      const i = cur.indexOf('{'); const j = cur.indexOf('[');
      const start = Math.min(i < 0 ? Infinity : i, j < 0 ? Infinity : j);
      if (start === Infinity) return cur;
      try { cur = JSON.parse(cur.slice(start)); continue; } catch (e) { return cur; }
    }
    if (Array.isArray(cur)) { if (cur.length === 1) { cur = cur[0]; continue; } return cur; }
    if (cur && typeof cur === 'object' && cur.data !== undefined) { cur = cur.data; continue; }
    return cur;
  }
  return cur;
}
try {
  const steps = Array.isArray(outObj.intermediateSteps) ? outObj.intermediateSteps : [];
  const removeCalls = steps.filter((s) => String((s && s.action && s.action.tool) || '') === 'remove-line');
  const removeSucceeded = removeCalls.some((s) => {
    const o = unwrapObs(s && s.observation);
    return !!(o && typeof o === 'object' && (o.result === true || o.result === 'true'));
  });
  const removeAttemptedButFailed = removeCalls.length > 0 && !removeSucceeded;
  let taskTxt = '';
  try { taskTxt = String($('Turn Guard').first().json.chatInput || ''); } catch (e) {}
  const removeAsk = /\\b(remov|delete|clear|drop|take\\s*out|empty\\s+(?:the|my|this)?\\s*(?:cart|bag|items?))\\b|রিমুভ|মুছে|বাদ\\s*দে|সরিয়ে|সরান|খালি\\s*কর|ফাঁকা\\s*কর/i.test(taskTxt);
  const removalAction = /\\b(remov(?:ed|ing)|delet(?:ed|ing)|clear(?:ed|ing)|emptied|emptying)\\b|রিমুভ\\s*কর|মুছে\\s*(?:দে|দিয়েছি|দিচ্ছি)|বাদ\\s*(?:দে|দিয়েছি|দেওয়া\\s*হয়ে)|সরিয়ে\\s*(?:দে|দিয়েছি)|সরান\\s*(?:হয়ে|কর)/i.test(text);
  const claimsRemoval = removalAction || (removeAsk && /\\bempt|খালি|ফাঁকা|বাদ\\s*দেওয়া|রিমুভ|সরান/i.test(text));
  const cleanId = (v) => String(v == null ? '' : v).replace(/^["'\\s]+|["'\\s]+$/g, '');
  const idM = taskTxt.match(/\\[(?:guest\\s+)?cart user:\\s*([^\\]]+)\\]/i);
  const wantId = idM ? cleanId(idM[1]) : '';
  const stateCalls = steps.filter((s) => {
    const t = String((s && s.action && s.action.tool) || '');
    return t === 'read_cart' || t === 'cart-summary';
  });
  const readIds = stateCalls.map((s) => {
    const ti = (s && s.action && s.action.toolInput) || {};
    const raw = (typeof ti === 'string') ? ti : (ti.input ?? ti.query ?? ti.user_id ?? '');
    return cleanId(raw);
  }).filter(Boolean);
  const idBad = readIds.some((v) => (wantId ? v !== wantId : true));
  const addAsk = /\\b(add|buy|purchase|put)\\b|যোগ|অ্যাড|কিন/i.test(taskTxt);
  const noReadClaim = !addAsk && !stateCalls.length && /\\b(empty|items?|total|cart|remov|checkout)\\b|৳|খালি|ফাঁকা|কার্ট/i.test(text);
  const fakeIdMarker = /^\\s*\\[guest cart user:/i.test(text);
  if (claimsRemoval && removeCalls.length === 0) {
    text = 'Sorry, I could not confirm that removal just now — could you ask me to remove it one more time?';
  } else if (removeAttemptedButFailed) {
    text = 'I tried to remove that item but the store did not confirm it worked — could you try again in a moment?';
  } else if (fakeIdMarker || idBad || noReadClaim) {
    const bn = /[\\u0980-\\u09FF]/.test(taskTxt) || /reply in Bengali/i.test(taskTxt);
    text = bn
      ? 'আমি এই মুহূর্তে আপনার কার্ট পড়তে পারছি না — একটু পরে আবার চেষ্টা করুন।'
      : 'I could not read your cart right now — please try again in a moment.';
  }
} catch (e) {}
return [{ json: { text } }];`,
});

// ---------------------------------------------------------------------------
// Order specialist — turns the raw track-order result into a PII-FREE
// `order-status` payload the app renders as a progress card.
//   - reads the track-order observation (needs returnIntermediateSteps)
//   - allowlists only display-safe fields (never name/address/phone/email/user_id)
//   - redacts any identity value the model may have echoed in its prose
//   - emits `META_ORDER_JSON: {...}` + `[BLOCK order-status]` for the main
//     workflow's Response node, which strips both before replying.
// ---------------------------------------------------------------------------
const ORDER_STATUS_FORMAT_JS = `const out = $input.first().json.output;
const rawOut = typeof out === 'string' ? out : (out && typeof out === 'object' && 'output' in out ? out.output : JSON.stringify(out));
let text = String(rawOut == null ? '' : rawOut).replace(/<[^>]+>/g, '').replace(/\\n{2,}/g, '\\n').trim();

function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{');
  const j = s.indexOf('[');
  const start = Math.min(i < 0 ? Infinity : i, j < 0 ? Infinity : j);
  if (start === Infinity) return null;
  try { return JSON.parse(String(s).slice(start)); } catch (e) { return null; }
}
function unwrap(v) {
  let cur = v;
  for (let d = 0; d < 6; d++) {
    if (typeof cur === 'string') { const p = firstJson(cur); if (p === null) return cur; cur = p; continue; }
    if (Array.isArray(cur)) { if (cur.length === 1) { cur = cur[0]; continue; } return cur; }
    if (cur && typeof cur === 'object' && cur.data !== undefined) { cur = cur.data; continue; }
    if (cur && typeof cur === 'object' && cur.json !== undefined && typeof cur.json === 'object') { cur = cur.json; continue; }
    return cur;
  }
  return cur;
}
function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = parseFloat(String(v == null ? '' : v).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

let order = null;
try {
  const steps = $input.first().json.intermediateSteps || [];
  for (const st of steps) {
    const tool = String((st && st.action && st.action.tool) || '');
    if (tool !== 'track-order') continue;
    const parsed = unwrap(st.observation);
    if (parsed && typeof parsed === 'object' && parsed.code) { order = parsed; break; }
  }
} catch (e) {}

let meta = null;
if (order) {
  const addr = (order.shipping_address && typeof order.shipping_address === 'object') ? order.shipping_address : {};
  const itemsRaw = order.items && Array.isArray(order.items.data) ? order.items.data : (Array.isArray(order.items) ? order.items : []);
  meta = {
    code: String(order.code || ''),
    placedAt: String(order.date || ''),
    status: String(order.delivery_status || ''),
    statusLabel: String(order.delivery_status_string || ''),
    paymentStatus: String(order.payment_status || ''),
    paymentStatusLabel: String(order.payment_status_string || ''),
    paymentMethod: String(order.payment_type || ''),
    shippingType: String(order.shipping_type_string || ''),
    shippingMethod: String(order.shipping_method || ''),
    // Region-aware ETA, but never name the place — the card must not reveal locale.
    eta: /dhaka/i.test(String(addr.city || '')) ? '1-2 business days' : '2-4 business days',
    itemCount: itemsRaw.reduce((s, it) => s + (Number(it.quantity) || 0), 0),
    subtotal: num(order.subtotal),
    shippingCost: num(order.shipping_cost),
    discount: num(order.coupon_discount),
    tax: num(order.tax),
    total: num(order.grand_total),
    items: itemsRaw.slice(0, 10).map((it) => ({
      name: String(it.product_name || ''),
      variant: String(it.variation || '') || null,
      quantity: Number(it.quantity) || 0,
      price: num(it.price),
      image: it.thumbnail_image || null,
    })),
  };
  // Belt and braces: strip identity values from the prose even if the model echoed them.
  // Case-insensitive, and covers the city/state/country plus their individual words: the
  // model wrote "within Dhaka" while the stored address was "jatrbari dhaka" (lowercase),
  // so a case-sensitive exact match missed it and the delivery city leaked to the customer.
  const redact = (s, term) => {
    const t = String(term);
    if (t.length < 2) return s;
    const lt = t.toLowerCase();
    let out = ''; let rest = s;
    for (;;) {
      const i = rest.toLowerCase().indexOf(lt);
      if (i < 0) return out + rest;
      out += rest.slice(0, i) + '[hidden]';
      rest = rest.slice(i + t.length);
    }
  };
  const terms = new Set();
  for (const v of [addr.name, addr.phone, addr.additional_phone, addr.email, addr.address, addr.area, addr.city, addr.state, addr.country, addr.postal_code]) {
    const s = String(v == null ? '' : v).trim();
    if (s.length > 1) terms.add(s);
  }
  for (const v of [addr.area, addr.city, addr.state, addr.address]) {
    for (const w of String(v == null ? '' : v).split(/[\\s,]+/)) if (w.length > 2) terms.add(w);
  }
  for (const t of terms) text = redact(text, t);
}

text = text.replace(/META_ORDER_JSON:[^\\n]*/gi, '').replace(/\\[BLOCK[^\\]]*\\]/gi, '').replace(/\\n{2,}/g, '\\n').trim();
// Same max-iterations leak class as the other specialists: if the agent never got
// a usable answer out, say so plainly instead of passing the raw technical string on.
if (!meta && /max iterations/i.test(text)) text = 'I could not finish looking that order up just now — could you try again in a moment?';
if (meta) text += '\\nMETA_ORDER_JSON: ' + JSON.stringify(meta) + '\\n[BLOCK order-status]';
return [{ json: { text, has_order: !!meta } }];`;

const orderSpecialist = specialistWorkflow('specialist-orders', P.ORDER_MANAGEMENT, {
  returnSteps: true,
  retry: true,
  formatJs: ORDER_STATUS_FORMAT_JS,
  tools: [
    {
      name: 'track-order',
      typeVersion: 4.5, // see the note on storeSettingsTool above
      params: httpTool({
        name: 'track-order',
        description: 'Look up an order by its exact code (e.g. TEST2026080810292989) to get its status, items, price and delivery estimate. Always pass the code exactly as the customer gave it. Call with no code to see nothing - always ask the customer for a code first.',
        method: 'GET',
        url: `=${P.STORE}/api/v3/track-order?code={{ encodeURIComponent($fromAI('order_code', 'the order code exactly as the customer wrote it', 'string')) }}`,
        // Verified live 2026-10-22 against a real order (code PER1011660):
        // raw reply is {data:{id,code,user_id,shipping_address:{address,
        // country,state,city,area,phone,additional_phone,postal_code,name,
        // email},payment_type,shipping_type,shipping_type_string,
        // shipping_method,payment_status,payment_status_string,
        // delivery_status,delivery_status_string,grand_total,coupon_discount,
        // shipping_cost,subtotal,tax,date,cancel_request,manually_payable,
        // links,reward,payments,total_amount_paid,items:{data:[...]}}} -
        // ORDER_STATUS_FORMAT_JS below only ever reads the fields kept here.
        // shipping_address is cut down to just .city (needed for the Dhaka
        // vs rest-of-country ETA guess) - the other 9 address/contact fields
        // are real customer PII (name/phone/email/address) that the model
        // never needs to answer "what stage is my order at", so this also
        // means the model literally never sees it, not just that the reply
        // text gets redacted after the fact. items is kept whole on purpose -
        // tried items.data.product_name etc (per-item dot paths into the
        // nested ARRAY) against this same real order and it silently produced
        // {} for every item (same failure as read-cart's cart_items). This
        // feature can trim a nested OBJECT (shipping_address.city worked) but
        // not reach inside an ARRAY wherever it sits - confirmed live
        // 2026-10-22, don't retry this without a real order to check against.
        optimize: {
          dataField: 'data',
          fields: 'code,date,delivery_status,delivery_status_string,payment_status,payment_status_string,payment_type,shipping_type_string,shipping_method,subtotal,shipping_cost,coupon_discount,tax,grand_total,items,shipping_address.city',
        },
      }),
    },
  ],
});

const specMap = {
  productDiscovery,
  supportSpecialist,
  cartSpecialist,
  orderSpecialist,
};
for (const [k, v] of Object.entries(specMap)) {
  fs.writeFileSync(`${OUT}/${k}.json`, JSON.stringify(v, null, 2));
}
fs.writeFileSync(`${OUT}/searchTool.json`, JSON.stringify(searchToolWorkflow(), null, 2));
fs.writeFileSync(`${OUT}/productDetailTool.json`, JSON.stringify(productDetailToolWorkflow(), null, 2));
fs.writeFileSync(`${OUT}/offersTool.json`, JSON.stringify(offersToolWorkflow(), null, 2));
fs.writeFileSync(`${OUT}/readCartTool.json`, JSON.stringify(readCartToolWorkflow(), null, 2));
fs.writeFileSync(`${OUT}/catalogSearchTool.json`, JSON.stringify(catalogSearchToolWorkflow(), null, 2));
fs.writeFileSync(`${OUT}/deliveryTool.json`, JSON.stringify(deliveryToolWorkflow(), null, 2));

console.log('built specialists:', Object.keys(specMap).join(', '), '+ searchTool + productDetailTool + offersTool + readCartTool + catalogSearchTool + deliveryTool');
console.log('search tool workflow id:', SEARCH_TOOL_ID);
console.log('product-detail tool workflow id:', DETAIL_TOOL_ID);
console.log('read-cart tool workflow id:', READ_CART_TOOL_ID);
console.log('catalog-search tool workflow id:', CATALOG_SEARCH_TOOL_ID);
console.log('delivery tool workflow id:', DELIVERY_TOOL_ID);
console.log('model:', MODEL_NODE.provider, '->', MODEL_NODE.model);
console.log('out dir:', OUT);
