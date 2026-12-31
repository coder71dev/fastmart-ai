// Builds the Part 2 MAIN agent-chat workflow (context + memory + orchestrator
// + specialist tools + direct store tools + response). Specialists' workflow
// ids are injected from the deploy step (passed via env or edited below).
import fs from 'node:fs';
import * as P from './prompts.js';
import { MODEL_NODE, modelNodeFields } from './model-config.mjs';
import { stableId } from './node-id.mjs';

const OUT = 'dev/out';
// Credential names are instance-specific. Read from .n8n-credentials.json
// (created once by the user), falling back to the names bootstrap-creds uses.
let credConfig = {};
try { credConfig = JSON.parse(fs.readFileSync('dev/../.n8n-credentials.json', 'utf8')); } catch {}
const PG_CRED_NAME = process.env.PG_CRED_NAME || credConfig.PG_CRED_NAME || 'fastmart Postgres (fastmart_ai DB)';
const PG_CRED_ID = process.env.PG_CRED_ID || credConfig.PG_CRED_ID || 'EsaKbJSqeQFEMuwd';
const PG_CRED = { id: PG_CRED_ID, name: PG_CRED_NAME };
// Gates the public webhook with JWT Auth (static shared secret — see
// N8N_WEBHOOK_JWT_SECRET in .env.example and dev/create-webhook-jwt-cred.mjs).
// Same fallback-literal convention as SPEC above: only correct for THIS
// instance when run standalone, but sync.mjs's own verify() step already
// checks every built workflow's credential references resolve by NAME on the
// target instance and fails loudly if not — so a stale/wrong literal here can
// never silently deploy with the wrong (or no) credential attached.
const WEBHOOK_JWT_CRED_NAME = process.env.WEBHOOK_JWT_CRED_NAME || credConfig.WEBHOOK_JWT_CRED_NAME || 'fastmart Webhook JWT';
const WEBHOOK_JWT_CRED_ID = process.env.WEBHOOK_JWT_CRED_ID || credConfig.WEBHOOK_JWT_CRED_ID || 'NlmmYmXG8iwr20Rp';
const WEBHOOK_JWT_CRED = { id: WEBHOOK_JWT_CRED_ID, name: WEBHOOK_JWT_CRED_NAME };

// Ids produced by dev/deploy.mjs — resolved LIVE by dev/sync.mjs, which deploys
// each workflow first and reads its real id back from the instance. The literals
// below are only a last-resort fallback for a hand-run build; they belong to the
// instance they were copied from and will be wrong anywhere else.
const SPEC = {
  productDiscovery: process.env.PRODUCT_DISCOVERY_ID || 'DQ39wgxL370oX15x',
  supportSpecialist: process.env.SUPPORT_SPECIALIST_ID || '84zzrn7RoIof8lhC',
  cartSpecialist: process.env.CART_SPECIALIST_ID || '1epRnYl6wTXaIxMf',
  orderSpecialist: process.env.ORDER_SPECIALIST_ID || 'TMlk5KZqAZB5ysy7',
};
const N8N = { spec: SPEC };

// tool-current-offers (dev/build-workflows.mjs) is a direct tool on the
// orchestrator, not a specialist, so it has no pre-existing instance id on a
// fresh install — same placeholder convention as SEARCH_TOOL_ID/DETAIL_TOOL_ID
// in build-workflows.mjs. dev/sync.mjs deploys it first and fills this in.
const OFFERS_TOOL_ID = process.env.OFFERS_TOOL_ID || 'REPLACE_WITH_OFFERS_TOOL_ID';

// notebook-tools (dev/build-notebook-tools.mjs): staff notebook matching +
// daily message limit. Deployed by sync.mjs before this file is built.
const NOTEBOOK_TOOLS_ID = process.env.NOTEBOOK_TOOLS_ID || 'REPLACE_WITH_NOTEBOOK_TOOLS_ID';

// Node ids are DERIVED FROM THE NODE NAME, not random — see dev/node-id.mjs.
// A random id on every build breaks canvas groups and any other n8n-side
// reference to the old id when the workflow is PATCHed.
const node = (o) => ({ id: o.id || stableId(o.name), disabled: false, ...o });
const pos = (x, y) => [x, y];

const WEBHOOK_ID = '9c2a1d7e-4b4f-4d9e-9c0a-1f2a3b4c5d6e';

// Shared Bengali/Banglish detector, inlined into both Code nodes below.
// Live 2026-10-29: Banglish turns ("apnara ki fake product sell kore thaken",
// "ekta moisturizer suggest koro") came back in English or romanized Banglish
// because the prompt asks the model to judge the language itself, and the
// leaked-call fallback only checked for Bengali script. Decide it in code
// instead: Bengali script, or at least one unambiguous Banglish word (or two
// short ambiguous ones like "ki"/"na"). Written without backslashes so it
// survives being embedded in the template strings unchanged.
const LANG_DETECT = `
function looksBengali(s) {
  const t = String(s || '');
  for (const ch of t) { const c = ch.codePointAt(0); if (c >= 0x0980 && c <= 0x09FF && c !== 0x09F3) return true; }
  const strong = new Set(['ami','amar','amr','amk','amake','amra','apni','apnar','apnara','apnader','apnake','tumi','tomar','tomake','tomra','kivabe','kibhabe','keno','kothay','koto','achhe','achen','valo','bhalo','kemon','koro','korun','korben','korte','kore','korla','korlen','korbo','korechi','dekhao','dekhan','dekhte','lagbe','hobe','hoye','jonno','jnno','ektu','ekta','konta','konti','kono','theke','diye','deya','deoa','dibo','bolo','bolen','bolun','janla','jante','janao','sathe','kintu','bujhi','accha','acha','acchaa','onek','beshi','khub','shob','ekhon','sudhu','shudhu','gulo','gula','thaken','thako','parben','parbo','pabo','pabe','chai','nibo','nite','bangla','banglay','asol','ashol','nokol','nakol','ferot','batil']);
  // Short words that are also English words or letters ("pore", "dam", "vitamin e")
  // stay out entirely; these few only count when paired with another.
  const weak = new Set(['ki','na','ar','ache','kom','kon','hoy','nai','nei']);
  let score = 0;
  for (const w of t.toLowerCase().split(/[^a-z]+/)) {
    if (!w) continue;
    if (strong.has(w)) score += 2; else if (weak.has(w)) score += 1;
  }
  return score >= 2;
}
`;

// Address terms: the staff notebook examples all say "ম্যাম", but the customer's
// gender is usually unknown. Default to the neutral "স্যার/ম্যাম" / "Sir/Ma'am";
// use the specific term only when CUSTOMER PROFILE carries a gender. Applied to
// the final text, so it also normalizes a specialist's verbatim answer.
const ADDRESS_TERMS_CODE = `
function addressTerms(gender) {
  const g = String(gender || '').trim().toLowerCase();
  if (/^(m|male|man|boy|chele|ছেলে|পুরুষ)$/.test(g)) return { bn: 'স্যার', en: 'Sir' };
  if (/^(f|female|woman|girl|meye|মেয়ে|মহিলা|নারী)$/.test(g)) return { bn: 'ম্যাম', en: "Ma'am" };
  return { bn: 'স্যার/ম্যাম', en: "Sir/Ma'am" };
}
function neutralizeAddress(text, gender) {
  const a = addressTerms(gender);
  return String(text == null ? '' : text)
    // Bengali needs an explicit boundary: "সমস্যার" (problem) contains the
    // letters "স্যার", and \\b is ASCII-only, so a plain replace corrupted
    // common words. The lookbehind/ahead keep it to a standalone address.
    .replace(/(?<![\\u0980-\\u09FF\\u200c\\u200d])(?:স্যার\\s*\\/\\s*ম্যাম|ম্যাম|স্যার)(?![\\u0980-\\u09FF])/g, a.bn)
    .replace(/\\b(?:sir\\s*\\/\\s*ma'?am|ma'?am|madam|mam|sir)\\b/gi, a.en);
}
`;

// Guest contact gate (2026-12-30 client requirement): before suggesting ANY
// product, a guest must provide a name (at least 3 characters) and a valid
// 11-digit Bangladeshi mobile phone number. Email is optional. Shared by
// Prepare Input (CUSTOMER PROFILE + GUEST CONTACT line) and Response
// (deterministic hold + form backstop) so both sides agree on what is valid.
const GUEST_CONTACT_CODE = `
function normalizeGuestPhone(v) {
  let s = String(v == null ? '' : v).trim().replace(/[\\s\\-().]/g, '');
  if (s.indexOf('+880') === 0) s = '0' + s.slice(4);
  else if (s.indexOf('880') === 0) s = '0' + s.slice(3);
  else if (s.indexOf('+88') === 0) s = '0' + s.slice(3);
  return s;
}
function isValidGuestPhone(v) {
  return /^01[3-9]\\d{8}$/.test(normalizeGuestPhone(v));
}
function isValidGuestName(v) {
  const s = String(v == null ? '' : v).trim();
  if (s.length < 3) return false;
  return /[a-zA-Z\\u0980-\\u09FF]/.test(s);
}
function isValidGuestEmail(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return true;
  return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(s);
}
function isGuestUser(userId) {
  return /^tmp/i.test(String(userId || '').trim());
}
function guestContactState(userId, prof) {
  const p = (prof && typeof prof === 'object') ? prof : {};
  const guest = isGuestUser(userId);
  const rawName = String(p.name == null ? '' : p.name).trim();
  const rawPhone = String(p.phone == null ? '' : p.phone).trim();
  const rawEmail = String(p.email == null ? '' : p.email).trim();
  const nameOk = isValidGuestName(rawName);
  const phoneOk = isValidGuestPhone(rawPhone);
  return {
    guest,
    name: rawName,
    phone: phoneOk ? normalizeGuestPhone(rawPhone) : rawPhone,
    email: rawEmail,
    nameOk,
    phoneOk,
    emailOk: isValidGuestEmail(rawEmail),
    emailMissing: !rawEmail,
    ready: !guest || (nameOk && phoneOk),
  };
}
`;

// ---------------------------------------------------------------------------
// Prepare Input + context builder (Code)
// ---------------------------------------------------------------------------
const PREPARE_CODE = `${LANG_DETECT}${GUEST_CONTACT_CODE}
const webhookJson = (() => { try { return $('Webhook').first().json || {}; } catch (e) { return $input.first().json || {}; } })();
const body = webhookJson.body ?? webhookJson ?? {};
let msgRaw = (body.message ?? body.chatInput ?? '').toString().trim();
const userId = (body.user_id ?? body.userId ?? '').toString().trim();
// The caller's own conversation_id, when it sends one - falls back to userId
// (the pre-existing behavior, and what the demo widget still does: one
// tmp-widget-<uuid> sent as BOTH fields, one cart = one conversation). A
// caller with a STABLE user_id across many separate chat threads (a logged-
// in app's account id, not a per-conversation guest id) needs this to
// actually vary per thread, or every thread collapses into one shared PG
// Memory session - verified live 2026-10-24: conversation_id was read
// nowhere in this file, sessionId was hardcoded to userId, so a caller
// sending two different conversation_ids under the same user_id got back
// the SAME memory both times. user_id alone still owns the guest CART
// (store identity, correctly shared across a customer's threads) -
// conversation_id is only the chat-memory partition key.
const conversationId = (body.conversation_id ?? body.conversationId ?? '').toString().trim() || userId;
// One id per incoming message. The specialist workflows key their hard
// one-call-per-message guard on it (Turn Guard), so a retry inside the same
// turn returns the first result instead of paying for a second full prompt.
const turnId = conversationId + ':' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const profile = (body.profile && typeof body.profile === 'object') ? body.profile : null;
const evalMode = body.eval === true || body.eval === 'true';
// An action-only turn (the widget taps approval/variant without typing a
// message) must NOT look like a greeting: turning an empty message into "Hi"
// made the model answer the greeting and ignore the CUSTOMER ACTION line
// (live 2026-12-17, conversation asst-mxr4vh0p3zt08w).
const hasAction = body.action && typeof body.action === 'object';
if (!msgRaw) {
  msgRaw = hasAction ? '(customer tapped a button)' : 'Hi';
}
if (!userId) {
  return [{ json: { error: 'user_id is required', status: 400 }, pairedItem: { item: 0 } }];
}

const base = ($env.STORE_BASE_URL || 'https://stg-admin.perfectobd.com').replace(/\\/+$/, '');

function textOf(r) {
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object') {
    if ('body' in r) return typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return JSON.stringify(r);
  }
  return String(r ?? '');
}
function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{');
  const j = s.indexOf('[');
  const start = (i < 0 ? j : (j < 0 ? i : Math.min(i, j)));
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch { return null; }
}
function httpText(url, { method, body } = {}) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve(null); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve(null);
    const httpMod = require(u.protocol === 'https:' ? 'https' : 'http');
    const headers = body != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(String(body)) } : {};
    const req = httpMod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: method || 'GET', headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 5000000) { req.destroy(); resolve(null); } });
      res.on('end', () => resolve(data));
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(20000, () => { req.destroy(); resolve(null); });
    if (body != null) req.write(String(body));
    req.end();
  });
}
// One retry on a transient failure (network blip, store cold-start) before
// giving up - live-verified 2026-10-14: a customer's "proceed to checkout"
// got a confidently-worded reply ("your cart is ready... total ৳2,210") with
// an EMPTY blocks array, because this single unretried cart-read failed once
// and the whole checkout/cart-table block silently never got built - the
// worst combination, a confident reply with nothing for the customer to act
// on. The store endpoint itself was healthy moments before and after (a
// one-off blip, not a systemic outage), so a single retry covers it without
// meaningfully slowing down the common (first-try-succeeds) case.
async function call(url, opts) {
  const method = opts && opts.method ? opts.method : 'GET';
  const body = opts && opts.body ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t = await httpText(url, { method, body });
      const parsed = firstJson(t);
      if (parsed !== null) return parsed;
    } catch (e) {}
    if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

let cats = [];
let items = [];
let total = null;
let count = 0;

const catsRes = await call(base + '/api/v3/categories?parent_id=0');
if (catsRes && Array.isArray(catsRes.data)) {
  cats = catsRes.data.slice(0, 12).map((c) => c && c.name).filter(Boolean);
}

if (userId.startsWith('tmp')) {
  const read = await call(base + '/api/v3/carts/' + encodeURIComponent(userId), { method: 'POST' });
  let rawList = [];
  if (Array.isArray(read)) {
    rawList = read;
  } else if (read && typeof read === 'object') {
    if (Array.isArray(read.data)) rawList = read.data;
    else rawList = [read];
  }
  for (const shop of rawList) {
    for (const it of (shop && (shop.cart_items || shop.items)) || []) {
      if (!it) continue;
      const price = Number(it.price || it.calculable_price || 0) || 0;
      const qty = Number(it.quantity) || 0;
      const pname = it.product_name || it.name || 'Product';
      items.push({ product_id: it.product_id || it.id, name: pname, quantity: qty, line: price * qty });
      count += qty;
    }
  }
  const sum = await call(base + '/api/v3/cart-summary/' + encodeURIComponent(userId));
  if (sum) total = sum.grand_total != null ? sum.grand_total : (sum.grand_total_value != null ? sum.grand_total_value : null);
  if (total == null) total = items.reduce((s2, i2) => s2 + i2.line, 0);
}

// Human-in-the-loop resume: the widget sends an "action" when the customer taps
// a size option (variant-picker) or approves/declines a cart change (approval).
// Turn it into an explicit instruction the orchestrator obeys verbatim — see the
// ORCHESTRATOR prompt's "CUSTOMER ACTION" section. Without this the resumed turn
// would just be a bare sentence and the model would re-decide from scratch.
function intOf(v) { const n = parseInt(String(v == null ? '' : v), 10); return Number.isFinite(n) && n > 0 ? n : 0; }
function optName(v) { return String(v == null ? '' : v).trim().slice(0, 60); }
function buildActionLine(a) {
  if (!a || typeof a !== 'object') return '';
  const t = String(a.type || '');
  if (t === 'variant-selected') {
    const pid = intOf(a.product_id);
    if (!pid) return '';
    return 'CUSTOMER ACTION: variant-selected product_id=' + pid + ' variant=' + (optName(a.variant) || '(none)') + ' quantity=' + (intOf(a.quantity) || 1) + '. Call cart-add now with these exact values, then confirm what was added.';
  }
  if (t === 'profile-answers') {
    // The widget submits every field from the profile-questions block at once
    // (built in RESPONSE_CODE from the admin-editable Data Table) - answers
    // are merged into CUSTOMER PROFILE below directly (same keys as the
    // regular body.profile field), so this line is just a short nudge, not a
    // repeat of the values. Accept ANY key, not only the four built-in ones:
    // a staff-added table row (e.g. allergy) must not make the submission
    // look empty and lose the turn.
    const ans = (a.answers && typeof a.answers === 'object') ? a.answers : {};
    if (!Object.values(ans).some((v) => String(v == null ? '' : v).trim() !== '')) return '';
    return 'CUSTOMER ACTION: the customer just submitted the profile-questions form - CUSTOMER PROFILE above already reflects their answers. If GUEST CONTACT is ready and the needed profile fields are present, proceed with the recommendation now using it; do not ask again for fields already provided. If a required field is still missing/invalid, ask only for that field once.';
  }
  if (t === 'approval') {
    const items = Array.isArray(a.items) ? a.items.filter((x) => x && intOf(x.product_id)).slice(0, 10) : [];
    const list = items.map((x) => 'product_id=' + intOf(x.product_id) + ' variant=' + (optName(x.variant) || '(none)') + ' quantity=' + (intOf(x.quantity) || 1)).join('; ');
    if (String(a.decision) === 'approve') {
      if (!items.length) return '';
      return 'CUSTOMER ACTION: approval approved for cart-add. Items: ' + list + '. Call cart-add once per item with these exact values now, then confirm what was added.';
    }
    if (String(a.decision) === 'decline') {
      return 'CUSTOMER ACTION: approval declined for cart-add.' + (items.length ? ' Items: ' + list + '.' : '') + ' Do NOT add anything - acknowledge in one short sentence and offer an alternative.';
    }
  }
  return '';
}
const action = (body.action && typeof body.action === 'object') ? body.action : null;
const actionLine = buildActionLine(action);
// A profile-answers submission applies to THIS turn immediately, even if the
// caller hasn't echoed it back via body.profile yet (that happens on the
// NEXT request per the usual client-managed-profile convention) - without
// this merge the CUSTOMER PROFILE line below would still say "not provided"
// on the very turn the customer just answered.
const submittedAnswers = (action && action.type === 'profile-answers' && action.answers && typeof action.answers === 'object') ? action.answers : null;
// Keep EVERY profile key, not just the four built-in ones: the profile form is
// backed by the admin-editable profile_questions Data Table, so a staff-added
// field (e.g. allergy) must reach the model via CUSTOMER PROFILE, not be
// dropped here. Submitted answers win over the saved profile for THIS turn.
const effProfile = {};
for (const src of [profile || {}, submittedAnswers || {}]) {
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (v != null && String(v).trim() !== '') effProfile[k] = v;
  }
}
// The profile is client-managed, so an earlier profile-form answer ("allergy: Yes")
// rides along even after the customer says otherwise in the chat ("no allergy",
// "amr allergy nai", "allergy nei", Bangla "এলার্জি নেই"). Their latest words win:
// clear the allergy fields for this turn before the model sees CUSTOMER PROFILE.
function saysNoAllergyText(text) {
  const s = String(text || '');
  return /(?:\\b(?:no|not|don'?t|dont|do not|doesn'?t|does not|never|without)\\b[^.!?\\n]{0,28}\\ballerg\\w*)|(?:\\b(?:not\\s+)?allerg(?:ic|y)[^.!?\\n]{0,12}\\b(?:free|negative|none|no)\\b)|(?:\\ballerg\\w*\\s+(?:ache\\s+)?(?:nai|nei|na|nay|nhi)\\b)|(?:\\ballerg\\w*\\s+(?:hoy|hoye|hoi)?\\s*(?:na|nai|nei)\\b)|(?:allerg\\w*\\s*\\??\\s*[:\\-]\\s*(?:no|na|nai|nei|না|নেই)\\b)|(?:(?:এলার্জি|অ্যালার্জি)[^।\\n]{0,14}(?:নেই|নাই|না))|(?:(?:নেই|নাই|না)\\s*(?:কোনো\\s+)?(?:এলার্জি|অ্যালার্জি))/i.test(s);
}
// A cleared allergy is remembered server-side in chat_customers.allergy, because
// the browser keeps echoing the old profile-form "Yes" until the customer
// resubmits the form (this is read by the Load Customer Data Table node).
let storedCustomer = {};
try { storedCustomer = $('Load Customer').first().json || {}; } catch (e) { storedCustomer = {}; }
const submittedAllergyYes = !!(submittedAnswers && Object.keys(submittedAnswers).some((k) => /allerg/i.test(k) && /^(yes|true|ha|hae|হ্যাঁ)/i.test(String(submittedAnswers[k] ?? '').trim())));
const saysHasAllergy = !saysNoAllergyText(msgRaw) && /(?:\\b(?:i\\s+(?:have|had|am)|i'?m|we\\s+have|amar|amr|ami|has|have)\\b[^.!?\\n]{0,20}\\ballerg\\w*)|(?:\\ballerg(?:ic|y)\\b[^.!?\\n]{0,12}\\b(?:ache|hoy|hoye|ase|আছে)\\b)|(?:(?:এলার্জি|অ্যালার্জি)[^।\\n]{0,10}(?:আছে))/i.test(msgRaw);
const allergyYesNow = submittedAllergyYes || saysHasAllergy;
const storedAllergyNo = /^(no|na|nai|nei|না|নেই|false)$/i.test(String(storedCustomer.allergy ?? '').trim())
  || saysNoAllergyText(String(storedCustomer.last_question ?? ''));
const messageClearsAllergy = saysNoAllergyText(msgRaw);
if (allergyYesNow) {
  const keys = Object.keys(effProfile).filter((k) => /allerg/i.test(k));
  if (keys.length === 0) keys.push('allergy');
  for (const k of keys) effProfile[k] = 'Yes';
} else if (messageClearsAllergy || storedAllergyNo) {
  const keys = Object.keys(effProfile).filter((k) => /allerg/i.test(k));
  if (keys.length === 0) keys.push('allergy');
  for (const k of keys) effProfile[k] = 'No';
}
let contact = guestContactState(userId, effProfile);
if (contact.phoneOk) effProfile.phone = contact.phone;
else if (effProfile.phone != null) effProfile.phone = String(effProfile.phone).trim();
if (effProfile.name != null) effProfile.name = String(effProfile.name).trim();
if (effProfile.email != null) effProfile.email = String(effProfile.email).trim();
// Logged-in customers (non-tmp numeric user_id) already have a store account;
// enrich the execution-visible customer profile from the store's public lookup
// (POST /api/v3/get-user-data). Guests get their contact from the profile form.
let storeUser = null;
if (!contact.guest && /^\\d+$/.test(userId)) {
  try {
    const ud = await call(base + '/api/v3/get-user-data', { method: 'POST', body: { ids: [Number(userId)] } });
    if (ud && Array.isArray(ud.data) && ud.data[0]) storeUser = ud.data[0];
  } catch (e) {}
}
if (storeUser) {
  if (!effProfile.name && storeUser.name) effProfile.name = String(storeUser.name).trim();
  if (!effProfile.phone && storeUser.phone) effProfile.phone = String(storeUser.phone).trim();
  if (!effProfile.email && storeUser.email) effProfile.email = String(storeUser.email).trim();
  contact = guestContactState(userId, effProfile);
  if (contact.phoneOk) effProfile.phone = contact.phone;
}
const customer = {
  user_id: userId,
  name: effProfile.name || '',
  phone: effProfile.phone || '',
  email: effProfile.email || '',
  skin: effProfile.skin || '',
  age: effProfile.age || '',
  concern: effProfile.concern || '',
  budget: effProfile.budget || '',
  gender: effProfile.gender || effProfile.sex || '',
  is_guest: contact.guest,
  contact_ready: contact.ready,
};

const parts = [];
parts.push('[guest cart user: ' + userId + ']');
parts.push('[turn: ' + turnId + ']');
if (cats.length) parts.push('CATEGORIES: ' + cats.join(', '));
let cartTxt = 'CURRENT CART (' + count + ' item' + (count === 1 ? '' : 's');
if (total != null) cartTxt += ', total: ৳' + total;
cartTxt += '):';
if (items.length) {
  cartTxt += '\\n' + items.map((i2) => '- [product_id: ' + i2.product_id + '] ' + i2.name + ' × ' + i2.quantity + ' — ৳' + i2.line).join('\\n');
} else {
  cartTxt += ' (empty)';
}
parts.push(cartTxt);

// Always emit this line, even with nothing saved — an explicit "not provided"
// per field is what lets the orchestrator tell "nothing known yet" apart from
// "this turn just has no CUSTOMER PROFILE block", and ask for exactly the
// fields actually missing instead of guessing or re-asking ones it already has.
// Extra keys (any staff-added profile_questions field, e.g. allergy) are shown
// too, so the orchestrator can use them in the reply. Built-in keys keep their
// fixed slots so the prompt's "not provided" checks still work.
const BUILTIN_PROFILE_KEYS = new Set(['skin', 'age', 'concern', 'budget', 'gender', 'sex', 'name', 'phone', 'email']);
const profileExtras = Object.keys(effProfile)
  .filter((k) => !BUILTIN_PROFILE_KEYS.has(k))
  .map((k) => k.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) + ': ' + effProfile[k]);
parts.push('CUSTOMER PROFILE: Skin: ' + (effProfile.skin || 'not provided') +
  ' | Age: ' + (effProfile.age || 'not provided') +
  ' | Concern: ' + (effProfile.concern || 'not provided') +
  ' | Budget: ' + (effProfile.budget || 'not provided') +
  (effProfile.gender ? ' | Gender: ' + effProfile.gender : '') +
  ' | Name: ' + (effProfile.name || 'not provided') +
  ' | Phone: ' + (contact.phoneOk ? effProfile.phone : (effProfile.phone ? effProfile.phone + ' (invalid)' : 'not provided')) +
  ' | Email (optional): ' + (effProfile.email || 'not provided') +
  (profileExtras.length ? ' | ' + profileExtras.join(' | ') : ''));
if (contact.guest) {
  if (contact.ready) {
    parts.push('GUEST CONTACT: ready (valid Name and Phone provided - products may be suggested).');
  } else {
    const bad = [];
    if (!contact.nameOk) bad.push('Name (at least 3 characters, must include a letter)' + (contact.name ? ' - got "' + contact.name + '"' : ''));
    if (!contact.phoneOk) bad.push('Phone (valid 11-digit BD mobile like 01XXXXXXXXX)' + (contact.phone ? ' - got "' + contact.phone + '"' : ''));
    parts.push('GUEST CONTACT: MISSING - required before suggesting ANY product. Missing/rejected: ' + bad.join('; ') + '. Email is optional. Do NOT call product_discovery or recommend/name/show any product this turn: reply with ONE short warm sentence, emit META_PROFILE_ASK with the missing guest fields, and stop.');
  }
} else {
  parts.push('GUEST CONTACT: not required (customer is not a guest).');
}

if (actionLine) parts.push(actionLine);

// Decided in code (see LANG_DETECT) rather than left to the model's own
// judgement, which got Banglish wrong live on 2026-10-29.
if (looksBengali(msgRaw)) {
  parts.push('CUSTOMER LANGUAGE: Bengali. Write your ENTIRE reply in Bengali script (বাংলা) - not English and not romanized Banglish - even when a specialist answered in English. EXCEPTION: keep product names, brand names, shade/variant names and URLs exactly as the tools returned them (Latin/English), never translate or transliterate them (e.g. Cica, not সিকা). When you call a specialist, end its task with "(reply in Bengali)". Write the META_SUGGESTIONS chips in Bengali too.');
} else {
  parts.push('CUSTOMER LANGUAGE: English. Write your ENTIRE reply in English, even when a specialist result or product description is in Bengali. Do not paste Bengali text.');
}

const ctx ='CURRENT SHOPPING CONTEXT (authoritative - trust this over conversation history):\\n' + parts.join('\\n');
const systemPrompt = ${JSON.stringify(P.ORCHESTRATOR)} + '\\n\\n' + ctx;

return [{ json: { chatInput: msgRaw, userId, sessionId: conversationId, conversationId, turnId, profile: effProfile, allergy: (() => { const k = Object.keys(effProfile).find((key) => /allerg/i.test(key)); return k ? String(effProfile[k] ?? '') : ''; })(), customer, customer_name: customer.name, customer_phone: customer.phone, customer_email: customer.email, name: customer.name, phone: customer.phone, email: customer.email, evalMode, action, isGuest: contact.guest, contactReady: contact.ready, systemPrompt } }];
`;

// ---------------------------------------------------------------------------
// Staff notebook + daily limit (notebook-tools sub-workflow)
// ---------------------------------------------------------------------------
// The request notebook-tools' "pre-reply" action expects. The customer's IP is
// a backup limit key (a widget user_id can be reset by clearing the browser).
const NOTEBOOK_REQUEST_CODE = `
const p = $('Prepare Input').first().json;
let ip = '';
try {
  const h = $('Webhook').first().json.headers || {};
  ip = String(h['cf-connecting-ip'] || h['x-real-ip'] || h['x-forwarded-for'] || '').split(',')[0].trim();
} catch (e) {}
const prof = Object.assign({}, p.profile || {}, (p.action && p.action.type === 'profile-answers' && p.action.answers) || {});
const profileReady = !!(String(prof.skin || '').trim() && String(prof.age || '').trim()) && (p.contactReady !== false);
return [{ json: { action: 'pre-reply', text: p.chatInput, user_key: p.userId, ip, eval: !!p.evalMode, profile_ready: profileReady } }];
`;

// Merges the notebook answer into Prepare Input's item. Fails OPEN: if
// notebook-tools errored or returned nothing, the turn continues exactly as
// before (no examples, not limited).
const APPLY_NOTEBOOK_CODE = `
const p = { ...$('Prepare Input').first().json };
let n = {};
try { n = $('Notebook Check').first().json || {}; } catch (e) { n = {}; }
if (n.error) n = {};
const guidance = typeof n.guidance === 'string' ? n.guidance : '';
if (guidance) p.systemPrompt = p.systemPrompt + '\\n\\n' + guidance;
p.limited = n.allowed === false;
p.remaining = (typeof n.remaining === 'number') ? n.remaining : null;
const ms = Array.isArray(n.matches) ? n.matches : [];
p.notebookMatches = ms.map(m => m.entry_key);
// Full examples (staff_answer/lesson) for RESPONSE_CODE's leak repair. The
// notebook is guidance, not canned text: the model always writes the reply.
p.notebookExamples = ms;
p.limitReplyBn = n.limit_reply_bn || '';
p.limitReplyEn = n.limit_reply_en || '';
return [{ json: p }];
`;

const LIMIT_REPLY_CODE = `${LANG_DETECT}${ADDRESS_TERMS_CODE}
const p = $input.first().json;
// A warm, clear limit message. The live bot_settings row is staff-owned and
// still holds the first-fill text, so replace ONLY those known defaults here;
// a text staff actually changed is kept as-is.
const NEW_BN = 'দুঃখিত স্যার/ম্যাম 🌸\\nআজকের জন্য আপনার মেসেজ পাঠানোর সীমা শেষ হয়ে গেছে, তাই এই মুহূর্তে নতুন মেসেজের উত্তর দেওয়া সম্ভব হচ্ছে না। অসুবিধার জন্য আমরা আন্তরিকভাবে দুঃখিত।\\n\\nআগামীকাল আবার মেসেজ করলে আপনার নতুন দিনের মেসেজ শুরু হবে — তখন আমরা আবার সাহায্য করতে পারব।\\n\\nএখনই আমাদের সাথে কথা বলতে চাইলে কল বা WhatsApp করুন: +8801775-423477 (সকাল ১০টা – রাত ৮টা)।\\n\\nআপনার যত্নে আমরা সবসময় পাশে আছি ❤️';
const NEW_EN = "Sorry, Sir/Ma'am 🌸\\nYou've used today's message limit, so we can't answer new messages right now. We're truly sorry for the inconvenience.\\n\\nPlease message us again tomorrow — your new day's messages will start then, and we'll be glad to help.\\n\\nTo talk to us now, call or WhatsApp: +8801775-423477 (10am–8pm).\\n\\nWe're always here for you ❤️";
const OLD_BN = 'দুঃখিত ম্যাম, আজকের জন্য আপনার মেসেজ লিমিট শেষ হয়ে গেছে। আগামীকাল আবার মেসেজ করুন, অথবা এখনই কথা বলতে কল/WhatsApp করুন: +8801775-423477। ধন্যবাদ ❤️';
const OLD_BN2 = 'দুঃখিত স্যার/ম্যাম, আজকের জন্য আপনার মেসেজ লিমিট শেষ হয়ে গেছে। আগামীকাল আবার মেসেজ করুন, অথবা এখনই কথা বলতে কল/WhatsApp করুন: +8801775-423477। ধন্যবাদ ❤️';
const OLD_EN = "Sorry, you have reached today's message limit. Please message us again tomorrow, or call/WhatsApp +8801775-423477 to talk to us now. Thank you ❤️";
const bnRaw = String(p.limitReplyBn || '').trim();
const enRaw = String(p.limitReplyEn || '').trim();
const bnText = (!bnRaw || bnRaw === OLD_BN || bnRaw === OLD_BN2) ? NEW_BN : bnRaw;
const enText = (!enRaw || enRaw === OLD_EN) ? NEW_EN : enRaw;
// Bengali when the message clearly is; otherwise both (short Banglish like
// "retinal ki beginner friendly?" doesn't score as Bengali but usually is)
const bn = looksBengali(p.chatInput || '');
const raw = bn ? bnText : [bnText, enText].filter(Boolean).join('\\n\\n');
const reply = neutralizeAddress(raw, (p.profile && (p.profile.gender || p.profile.sex)) || '');
return [{ json: { reply, conversation_id: p.conversationId || null, blocks: [], suggestions: [], token_usage: null, remaining: 0, limited: true } }];
`;

// ---------------------------------------------------------------------------
// HTTP tools (direct on orchestrator)
// ---------------------------------------------------------------------------
function httpToolParams({ name, description, method, url, queryParams }) {
  const p = {
    name,
    description,
    toolDescription: description,
    method,
    url,
    authentication: 'none',
    sendHeaders: false,
    sendBody: false,
    options: { response: { response: { neverError: true, responseFormat: 'text', outputPropertyName: 'data' } } },
  };
  if (queryParams) {
    p.sendQuery = true;
    p.specifyQuery = 'manually';
    p.queryParameters = { parameters: queryParams };
  }
  return p;
}

// Specialist Workflow Tool factory
function specTool(name, description, workflowId) {
  return {
    name,
    params: {
      name,
      description,
      source: 'database',
      workflowId: { value: workflowId },
      workflowInputs: { mappingMode: 'defineBelow', value: null },
    },
  };
}

const SPECIALIST_TOOLS = [
  specTool('product_discovery', P.TOOL.productDiscovery, SPEC.productDiscovery),
  specTool('support_specialist', P.TOOL.supportSpecialist, SPEC.supportSpecialist),
  specTool('cart_specialist', P.TOOL.cartSpecialist, SPEC.cartSpecialist),
  specTool('order_management', P.TOOL.orderManagement, SPEC.orderSpecialist),
  // Not a specialist sub-agent on purpose: "show me current offers" needs no
  // multi-step reasoning, just a straight read, so it skips a whole LLM
  // round-trip the same way cart-add does. Backed by tool-current-offers
  // (dev/build-workflows.mjs OFFERS_CODE).
  specTool('get_current_offers', P.TOOL.currentOffers, OFFERS_TOOL_ID),
];

// Cart-add stays on orchestrator (orchestrator searches via product_discovery, then adds directly)
// NOTE: $fromAI in queryParams does NOT resolve in httpRequestTool 4.2 as AI tool
// (proven: search-products sent no keyword). Embed params directly in URL instead.
// The `variant` argument is the option NAME (e.g. "45ml"), not an id — the store reads
// it as a string and 500s with "Attempt to read property price on null" if a variant
// product is added without it. Passed only when non-empty so plain products are unaffected.
const CART_ADD_TOOL = {
  name: 'cart-add',
  params: httpToolParams({
    name: 'cart-add',
    description: P.TOOL.cartAdd,
    method: 'POST',
    url: `=${P.STORE}/api/v3/carts/add?user_id={{ encodeURIComponent($('Prepare Input').first().json.userId) }}&id={{ $fromAI('product_id', 'the product id to add (from product_discovery results)', 'number') }}&quantity={{ $fromAI('quantity', 'quantity to add (1-10)', 'number') }}{{ $fromAI('variant', 'the exact size/option name for a product that has size options (e.g. 45ml); empty for products with no options', 'string') ? '&variant=' + encodeURIComponent($fromAI('variant', 'the exact size/option name for a product that has size options (e.g. 45ml); empty for products with no options', 'string')) : '' }}`,
  }),
};

// ---------------------------------------------------------------------------
// Response (Code) - contract JSON + blocks + price-guard.
// Port of biz-buddy ChatController::buildBlocks / richTextTotalMismatch:
//  - [BLOCK product-grid]  -> {type:'product-grid', products:[ProductCardData]}
//    (ids from META_PRODUCT_IDS, re-fetched live = ground truth; empty resolves dropped)
//  - [BLOCK routine]       -> {type:'routine', morning:[{step,role,product:ProductCardData}], night:[...]}
//    (ids from the agent's own META_ROUTINE_JSON step list, re-fetched live same as the grid;
//    time/role are the agent's own authored judgement, not re-fetched)
//  - [BLOCK cart-table]    -> {type:'cart-table', items, total, count} (live re-read)
//  - price guard: a ৳ figure next to the word "total" that contradicts the
//    emitted cards/cart is replaced with the true total, so the user never
//    sees a price that fights the cards beside it.
//  - markers + META footer are stripped from reply (system-only metadata).
// Block failures must NEVER break the reply: everything is wrapped in try/catch.
// ---------------------------------------------------------------------------
const RESPONSE_CODE = `${LANG_DETECT}${ADDRESS_TERMS_CODE}${GUEST_CONTACT_CODE}
// Every AI Agent reference below is by NAME ($('AI Agent'), never bare $input) -
// Response now takes a SECOND input connection from Profile Questions Table
// (see connections['Profile Questions Table'] below) so n8n's scheduler waits
// for that node too before running Response, closing a real race: verified
// live 2026-10-24, the table read correctly (3 rows back, no error) but the
// profile-questions block still never rendered, because Response only
// connected from AI Agent and ran as soon as THAT finished, with no
// guarantee the parallel Profile Questions Table branch (also triggered by
// User ID Present?) had completed yet - $('Profile Questions Table').all()
// then threw on an empty/not-yet-run node, silently swallowed by this file's
// own try/catch. Bare $input.first() would now be ambiguous about WHICH of
// the two inputs it means, so every read of the agent's own output is
// pinned to $('AI Agent') explicitly instead.
const d = $('AI Agent').first().json.output;
const raw = typeof d === 'string' ? d : (d && typeof d === 'object' && 'output' in d ? d.output : JSON.stringify(d));
let replyTxt = typeof d === 'string' ? d : String(raw ?? '');
// The model sometimes echoes the notebook header itself as the answer
// ("STAFF NOTEBOOK: Retinal is not for beginners...", verified live
// 2026-11-03 exec 5542) - the text after it is INTERNAL guidance, never
// customer copy. Strip the header, then replace the whole leaked note with the
// matched staff answer (chosen by word overlap with the leaked lesson).
let notebookExamples = [];
try {
  const a = $('Apply Notebook').first().json || {};
  notebookExamples = Array.isArray(a.notebookExamples) ? a.notebookExamples : [];
} catch {}
let notebookLeak = false;
if (/^\\s*STAFF\\s+NOTEBOOK\\b/i.test(replyTxt)) {
  notebookLeak = true;
  replyTxt = replyTxt.replace(/^\\s*STAFF\\s+NOTEBOOK\\b[^\\n]*?:\\s*/i, '').trim();
}
if (notebookLeak) {
  const words = replyTxt.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  let best = null, bestScore = 0;
  for (const m of notebookExamples) {
    const hay = (String((m && m.lesson) || '') + ' ' + String((m && m.staff_answer) || '')).toLowerCase();
    let sc = 0;
    for (const w of words) if (hay.indexOf(w) !== -1) sc++;
    if (sc > bestScore) { bestScore = sc; best = m; }
  }
  const staff = (best && best.staff_answer) || (notebookExamples[0] && notebookExamples[0].staff_answer) || '';
  if (staff) replyTxt = String(staff);
}
// The model flags the gender it actually knows (CUSTOMER PROFILE, or the
// customer said it) as metadata. Read it before any guard clears the text;
// it decides স্যার vs ম্যাম vs the neutral স্যার/ম্যাম below.
let turnGender = '';
try { const gm = replyTxt.match(/META_GENDER:\\s*(male|female|m|f)\\b/i); if (gm) turnGender = gm[1].toLowerCase(); } catch {}
// Known failure mode - verified live against prod executions 2026-10-19..22
// (5 occurrences across 3 days for one customer alone): the model's whole
// "reply" is sometimes the literal tool-invocation string it meant to call
// internally (e.g. product_discovery("dry skin cream...")) instead of an
// actual answer - the call never ran (blocks/suggestions come back empty) and
// the customer sees what looks like broken code.
// A second, related shape (verified live 2026-10-22 while testing the ORDER
// PROBLEM prompt change below): the model narrates its OWN plan in first
// person before the real answer, e.g. "order_management ke call koreo kono
// order code paoya jayni, tai ami... Let's ask politely for the order code."
// followed by the actual Bengali question - a leaked chain-of-thought, not
// code, but just as confusing to a customer. Both shapes share one reliable
// tell: a bare internal tool/specialist identifier (snake_case or kebab-case,
// never a real word in English or Bengali) appearing literally in the text -
// a customer-facing reply should never contain one. Catch either shape and
// swap in a safe apology rather than try to salvage/trim the leaked part,
// since the real answer sometimes follows the leak and sometimes doesn't.
const INTERNAL_IDENTIFIERS = /\\b(product_discovery|order_management|support_specialist|cart_specialist|get_current_offers|cart-add|track-order|search_products|product_detail|read_cart|cart-summary|remove-line)\\b/;
// Scan only the part of the reply that would actually reach the customer. A
// META_*_JSON line (e.g. META_APPROVAL_JSON: {"action":"cart-add",...}) is
// structured metadata stripped out later (see stripFooter below) and
// legitimately contains a real tool name as a JSON VALUE - "cart-add" there
// is the approval's action name, not a leaked call. Verified live
// 2026-10-24: a perfectly valid multi-item approval block got scrubbed into
// the generic apology below purely because its own JSON said
// "action":"cart-add", silently breaking the approval UI for every
// multi-item cart-add whose approval payload mentions it.
const scanText = replyTxt.replace(/META_[A-Z_]+:[^\\n]*\\n?/gi, '');
// Detect a leaked tool call and answer it deterministically further down
// (after the store helpers exist) instead of showing the customer a canned
// apology. This covers EVERY specialist, not just support: order problems
// (missing/wrong/damaged), product searches, cart, offers.
let leakedTool = null;
let leakedInput = '';
const leakCall = replyTxt.trim().match(/^([a-zA-Z_][a-zA-Z0-9_]*)\\s*[({]\\s*(?:input\\s*:\\s*)?["']?([\\s\\S]*?)["']?\\s*[})]\\s*$/);
if (leakCall) {
  leakedTool = String(leakCall[1]).toLowerCase();
  leakedInput = String(leakCall[2] || '').trim();
} else if (INTERNAL_IDENTIFIERS.test(scanText)) {
  const im = scanText.match(INTERNAL_IDENTIFIERS);
  leakedTool = im ? String(im[1]).toLowerCase() : 'unknown';
}
if (leakedTool) replyTxt = '';
// Gemini occasionally emits a mojibake rune (αº│) for ৳ — normalize it so the
// price guard and currency formatter can see the real amounts.
replyTxt = replyTxt.replace(/[\u03b1\u00ba\u2502]{2,3}/g, '\u09f3');
// The product search is keyword/semantic, not an exact SKU lookup. The prompt
// forbids "not in the catalogue", but the model still writes it when the exact
// name is missing and similar products were found (live 2026-12-07: Insight
// Pro Concealer Palette). Rewrite it to the honest "couldn't find it by that
// exact name" instead of claiming the product does not exist.
replyTxt = replyTxt
  .replace(/\\b(?:is|isn't|is not|are|aren't|are not)\\s+(?:currently\\s+)?(?:available\\s+)?(?:in\\s+)?our\\s+catalog(?:ue)?\\b/gi, "couldn't be found by that exact name")
  .replace(/\\bnot\\s+(?:currently\\s+)?(?:available\\s+)?(?:in\\s+)?our\\s+catalog(?:ue)?\\b/gi, "couldn't be found by that exact name")
  .replace(/\\b(?:wasn't|was not|isn't|is not|not)\\s+found\\s+in\\s+stock\\b/gi, "couldn't be found by that exact name");
function plainText(s) {
  return String(s ?? '')
    .replace(/<[^>]+>/g, '')
    .replace(/\\[BLOCK[^\\]]*\\]/gi, '')
    .replace(/\\n{2,}/g, '\\n')
    .trim();
}
function stripFooter(s) {
  return String(s ?? '')
    .replace(/META_PRODUCT_IDS:[^\\n]*\\n?/gi, '')
    .replace(/META_VARIANT_IDS:[^\\n]*\\n?/gi, '')
    .replace(/META_ORDER_JSON:[^\\n]*\\n?/gi, '')
    .replace(/META_VARIANT_PRODUCT_ID:[^\\n]*\\n?/gi, '')
    .replace(/META_PENDING_VARIANTS:[^\\n]*\\n?/gi, '')
    .replace(/META_APPROVAL_JSON:[^\\n]*\\n?/gi, '')
    .replace(/META_COMPARISON_JSON:[^\\n]*\\n?/gi, '')
    .replace(/META_ROUTINE_JSON:[^\\n]*\\n?/gi, '')
    .replace(/META_INFO_CARDS_JSON:[^\\n]*\\n?/gi, '')
    .replace(/META_SUGGESTIONS:[^\\n]*\\n?/gi, '')
    .replace(/META_PROFILE_ASK:[^\\n]*\\n?/gi, '')
    .replace(/META_GENDER:[^\\n]*\\n?/gi, '')
    // The specialist dedupe token is input-only; strip it if a model ever echoes it.
    .replace(/\\[turn:\\s*[^\\]]+\\]/gi, '')
    // The language rule tells the orchestrator to append "(reply in Bengali)"
    // to a specialist task; live 2026-11-04 exec 5724 the specialist echoed it
    // back and it reached the customer. It is an instruction, never copy.
    .replace(/\\s*\\(\\s*(?:please\\s+)?(?:reply|respond|answer)\\s+in\\s+[a-zA-Z ]+\\)\\s*/gi, ' ')
    .trim();
}
function normalizeCurrency(s) {
  return String(s ?? '').replace(/(\\d[\\d,]*(?:\\.\\d{1,2})?)\\s*৳/g, '৳$1');
}
function fmtTaka(n) {
  return '৳' + Math.round(Number(n) || 0).toLocaleString('en-US');
}
function guardTotal(reply, actual) {
  return String(reply ?? '').replace(/(total[^৳\\d\\n]{0,30}৳\\s*)(\\d[\\d,]*)/gi, (m, pre, num) => {
    const v = parseFloat(String(num).replace(/,/g, ''));
    if (!Number.isFinite(v) || Math.abs(v - actual) < 0.01) return m;
    return pre + fmtTaka(actual).slice(1);
  });
}
// The model is asked (dev/prompts.js) not to re-list "- **Name** – ৳price" when
// the product-grid card already shows it, but that instruction is not reliably
// followed — verified live 2026-10-13: it still wrote the list, in varying
// formats (different bullet glyphs, a trailing generic clause), after 3
// escalating prompt rewrites. This is the deterministic backstop. A line only
// counts as redundant (and gets stripped) when it names ONE product in bold
// AND, once the bold span/price/discount parenthetical are removed, nothing
// but punctuation is left — i.e. the line is LITERALLY just "name + price",
// adding no fact the card doesn't already show. This is a real check, not
// just "has exactly one bold span": verified live 2026-10-15, a full-profile
// moisturizer recommendation wrote three perfectly good bullets, each one
// bold product name followed by a real why-it-fits clause (no price on the
// line at all) — the OLD one-bold-span-means-redundant check stripped all
// three anyway, leaving the intro sentence ("...ranging from ৳1,050 to
// ৳1,450:") dangling with nothing after its colon, a reply that reads as
// cut off. A SECOND bold span or the word "shade"/"step"/"morning"/"night"/
// "variant" (a color-search shade pick, a routine step, a size the card
// can't show) also always means real information, left alone regardless.
function stripRedundantProductLines(s) {
  const lines = String(s ?? '').split('\\n');
  const bulletRe = /^[-*•●‣·]\\s*/;
  const isRedundant = (raw) => {
    const l = raw.trim();
    if (!bulletRe.test(l)) return false;
    const rest = l.replace(bulletRe, '');
    const boldSpans = rest.match(/\\*\\*(.+?)\\*\\*/g) || [];
    if (boldSpans.length !== 1) return false; // 0 = not naming a product; 2+ = likely a shade/variant call-out
    // Keywords that mean the line carries real structure beyond "here is this
    // product again" — a chosen shade, a routine step, or a size the card's
    // own name/price can't convey — leave those lines alone.
    if (/\\b(shade|step|morning|night|variant)\\b/i.test(rest)) return false;
    const withoutBold = rest.replace(/\\*\\*(.+?)\\*\\*/, '');
    const bare = withoutBold
      .replace(/৳\\s*[\\d,]+(?:\\.\\d+)?/g, '') // the price itself
      .replace(/\\(was[^)]*\\)/gi, '') // "(was ৳X, -N%)" discount parenthetical
      .replace(/[\\s–—\\-•:,.()]+/g, ''); // leftover dashes/punctuation/whitespace
    return bare.length === 0; // nothing but name + price(+discount) survives
  };
  const kept = lines.filter((l) => !isRedundant(l));
  // Only treat it as the redundant-list pattern (and actually drop anything) when
  // 2+ lines matched — a single bolded name+price is normal single-product prose.
  if (lines.length - kept.length < 2) return s;
  let result = kept.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  // Belt-and-suspenders: if stripping still leaves an introductory "...ranging
  // from X to Y:" sentence with nothing after it, a dangling colon reads as a
  // cut-off reply even though the product cards below carry every item — turn
  // it into a period rather than ship something that looks broken.
  if (/:\\s*$/.test(result)) result = result.replace(/:\\s*$/, '.');
  return result;
}
function productMatchesCards(name, cards) {
  const tokenize = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9\\u0980-\\u09FF]+/g, ' ').replace(/\\s+/g, ' ').trim().split(' ').filter((w) => w.length > 1 && ['the','and','for','with','of','to','in','on','by','from'].indexOf(w) === -1);
  const nt = tokenize(name);
  if (!nt.length) return false;
  return (cards || []).some((c) => {
    const ct = tokenize(c && c.name);
    if (!ct.length) return false;
    const hits = nt.filter((w) => ct.indexOf(w) !== -1).length;
    return hits / nt.length >= 0.6;
  });
}
function stripMismatchedProductLines(s, cards) {
  if (!Array.isArray(cards) || cards.length < 2) return s;
  const lines = String(s ?? '').split('\\n');
  const bulletRe = /^[-*•●‣·]\\s*/;
  const productLineName = (raw) => {
    const l = raw.trim();
    if (!bulletRe.test(l)) return null;
    const rest = l.replace(bulletRe, '').trim();
    if (!/৳\\s*[\\d,]/.test(rest) || /\\*\\*/.test(rest)) return null;
    if (!/৳\\s*[\\d,]+(?:\\s*,?\\s*-\\s*\\d+%)?\\s*[\\)）]?[.!]?$/.test(rest)) return null;
    let name = rest
      .replace(/\\s*[\\(（]\\s*(?:was\\s*)?৳\\s*[\\d,]+(?:\\s*,?\\s*-\\s*\\d+%)?\\s*[\\)）][.!]?$/i, '')
      .replace(/\\s*[–—-]\\s*(?:from\\s*)?৳\\s*[\\d,]+(?:\\s*,?\\s*-\\s*\\d+%)?(?:\\s*[\\)）])?[.!]?$/i, '')
      .replace(/\\s*(?:from\\s*)?৳\\s*[\\d,]+(?:\\s*,?\\s*-\\s*\\d+%)?[.!]?$/i, '')
      .trim();
    name = name.replace(/[–—:;,\\-]+$/g, '').trim();
    if (name.length < 3) return null;
    if (/\\b(free|shipping|delivery|total|discount|save|orders?|stock|available|sorry|unavailable)\\b/i.test(name)) return null;
    return name;
  };
  let removed = 0;
  const kept = lines.filter((l) => {
    const name = productLineName(l);
    if (!name) return true;
    if (productMatchesCards(name, cards)) return true;
    removed++;
    return false;
  });
  if (!removed) return s;
  let result = kept.join('\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  if (/:\\s*$/.test(result)) result = result.replace(/:\\s*$/, '.');
  return result;
}
function filterMismatchedAddSuggestions(list, cards) {
  if (!Array.isArray(list) || !list.length || !Array.isArray(cards) || !cards.length) return list;
  return list.filter((sg) => {
    const m = String(sg).match(/^add\\s+(?:the\\s+)?(.+?)\\s+to\\s+(?:the\\s+|my\\s+)?(?:cart|bag|order)\\b/i);
    if (!m) return true;
    const nm = String(m[1]).trim();
    if (/^(this|that|it|them|these|those|one|ones|the item|the product|item|product)$/i.test(nm)) return true;
    return productMatchesCards(nm, cards);
  });
}
const base = ($env.STORE_BASE_URL || 'https://stg-admin.perfectobd.com').replace(/\\/+$/, '');
function textOf(r) {
  if (typeof r === 'string') return r;
  if (r && typeof r === 'object') {
    if ('body' in r) return typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return JSON.stringify(r);
  }
  return String(r ?? '');
}
function firstJson(s) {
  if (s == null) return null;
  const i = s.indexOf('{');
  const j = s.indexOf('[');
  const start = (i < 0 ? j : (j < 0 ? i : Math.min(i, j)));
  if (start < 0) return null;
  try { return JSON.parse(s.slice(start)); } catch { return null; }
}
// The order specialist's output arrives wrapped (observation is JSON text like
// [{text:"...META_ORDER_JSON: {\\"code\\":...}"}]), so the META line's quotes are
// escaped at the outer level. Dig through strings/arrays/{text,data,json,output}
// until the plain text is reached, then parse the footer.
function orderMetaFrom(v, depth) {
  const d = depth || 0;
  if (d > 6 || v == null) return null;
  if (typeof v === 'string') {
    const direct = v.match(/META_ORDER_JSON:\\s*(\\{[^\\n]*\\})/);
    if (direct) { try { return JSON.parse(direct[1]); } catch (e) {} }
    const parsed = firstJson(v);
    if (parsed !== null && typeof parsed === 'object') return orderMetaFrom(parsed, d + 1);
    return null;
  }
  if (Array.isArray(v)) {
    for (const x of v) { const r = orderMetaFrom(x, d + 1); if (r) return r; }
    return null;
  }
  if (typeof v === 'object') {
    if (typeof v.text === 'string') { const r = orderMetaFrom(v.text, d + 1); if (r) return r; }
    for (const k of ['data', 'json', 'output']) {
      if (v[k] !== undefined) { const r = orderMetaFrom(v[k], d + 1); if (r) return r; }
    }
  }
  return null;
}
// One retry on a transient failure (network blip, store cold-start) before
// giving up - live-verified 2026-10-14: a customer's "proceed to checkout"
// got a confidently-worded reply ("your cart is ready... total ৳2,210") with
// an EMPTY blocks array, because this single unretried cart-read failed once
// and the whole checkout/cart-table block silently never got built - the
// worst combination, a confident reply with nothing for the customer to act
// on. The store endpoint itself was healthy moments before and after (a
// one-off blip, not a systemic outage), so a single retry covers it without
// meaningfully slowing down the common (first-try-succeeds) case.
async function call(url, opts) {
  const method = opts && opts.method ? opts.method : 'GET';
  const body = opts && opts.body ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)) : null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const t = await httpText(url, { method, body });
      const parsed = firstJson(t);
      if (parsed !== null) return parsed;
    } catch (e) {}
    if (attempt === 0) await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}
function httpText(url, { method, body } = {}) {
  return new Promise((resolve) => {
    let u = null;
    try { u = new (require('url').URL)(url); } catch (e) { return resolve(null); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve(null);
    const httpMod = require(u.protocol === 'https:' ? 'https' : 'http');
    const headers = body != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(String(body)) } : {};
    const req = httpMod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: method || 'GET', headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; if (data.length > 5000000) { req.destroy(); resolve(null); } });
      res.on('end', () => resolve(data));
      res.on('error', () => resolve(null));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(20000, () => { req.destroy(); resolve(null); });
    if (body != null) req.write(String(body));
    req.end();
  });
}
function normVariantName(v) {
  return String(v == null ? '' : v).trim().toLowerCase().replace(/\\s+/g, '');
}
async function fetchCartProduct(pid) {
  const det = await call(base + '/api/v3/products/' + pid);
  return det && Array.isArray(det.data) ? det.data[0] : (det && det.data && typeof det.data === 'object' ? det.data : null);
}
async function resolveStoreVariant(pid, requestedVariant) {
  const obj = await fetchCartProduct(pid);
  const vars = Array.isArray(obj && obj.variant) ? obj.variant : [];
  const names = vars.map((v) => String((v && (v.variant ?? v.name)) || '').trim()).filter(Boolean);
  const req = String(requestedVariant == null ? '' : requestedVariant).trim();
  if (!names.length) return { variant: '', product: obj, needsChoice: false, options: [] };
  if (req) {
    if (names.includes(req)) return { variant: req, product: obj, needsChoice: false, options: names };
    const nReq = normVariantName(req);
    const matches = names.filter((n) => normVariantName(n) === nReq);
    if (matches.length === 1) return { variant: matches[0], product: obj, needsChoice: false, options: names };
  }
  return { variant: null, product: obj, needsChoice: names.length > 0, options: names };
}
function toCard(p) {
  try {
    if (!p || typeof p !== 'object') return null;
    const id = Number(p.id) || 0;
    const name = String(p.name ?? '').trim();
    const price = Number(p.calculable_price ?? p.nonformated_price ?? p.price ?? 0) || 0;
    if (!id || !name || !(price > 0)) return null;
    const brand = p.brand && typeof p.brand === 'object' ? (p.brand.name ?? null) : (p.brand ?? null);
    const cat = p.category && typeof p.category === 'object' ? (p.category.name ?? null) : (p.category ?? null);
    // qty travels all the way to the widget's variant-picker/quick-view (the
    // only place it was previously used), kept here too so a SINGLE place
    // computes "is this variant purchasable" for both that and in_stock below.
    const vars = Array.isArray(p.variant) ? p.variant.map((v) => ({ id: Number(v.id) || 0, name: String(v.variant ?? v.name ?? ''), price: Number(v.discount_price ?? v.price ?? 0) || 0, qty: Number(v.qty) || 0 })).filter((v) => v.id) : [];
    const desc = String(p.short_description ?? p.description ?? '').replace(/<[^>]+>/g, '').replace(/\\s+/g, ' ').trim().slice(0, 300) || null;
    // The store's own in_stock flag is authoritative (same flag the storefront
    // uses to show Out of Stock). Variant qty can be stale while the parent is
    // in_stock=false - ~105 products are in that state on production - and
    // letting variant qty override the flag made the routine/grid show
    // stock-out products the customer then cannot see as available.
    const parentOut = p.in_stock === false || p.in_stock === 0 || p.in_stock === '0';
    const inStock = !parentOut;
    // variant_product (not just hasVariants) because the widget's OWN toCard()
    // (perfecto-ai-demo.html) decides whether a card needs a size choice by
    // checking p.variant_product / p.variant / p.choice_options - the raw store
    // field names, which this chat-block object never had. Without it a variant
    // product from a chat card silently fell through to a plain Add click (no
    // variant argument), which the store's cart-add rejects.
    return { id, name, slug: String(p.slug ?? ''), price, rating: Number(p.rating ?? 0) || 0, reviewCount: Number(p.num_of_sale ?? p.total_reviews ?? 0) || 0, description: desc, image: p.thumbnail_image ?? null, thumbnail: p.thumbnail_image ?? null, category: cat, brand, hasVariants: vars.length > 0, variants: vars, variant_product: vars.length > 0 ? 1 : 0, in_stock: inStock };
  } catch (e) {
    return null;
  }
}
const out = { reply: '', conversation_id: null, blocks: [], suggestions: [], token_usage: null };
// Echo the conversation_id actually used for memory (the caller's own, or
// userId when it sent none) - not userId unconditionally, or a caller using
// several conversation_ids under one user_id would see its own value
// silently replaced with something else in every reply.
try { out.conversation_id = $('Prepare Input').first().json.conversationId; } catch {}
let userId = null;
try { userId = $('Prepare Input').first().json.userId; } catch {}
const wantsGrid = /\\[BLOCK\\s+product-grid\\]/i.test(replyTxt);
const wantsCart = /\\[BLOCK\\s+cart-table\\]/i.test(replyTxt);
const wantsCheckout = /\\[BLOCK\\s+checkout\\]/i.test(replyTxt);
const wantsOrder = /\\[BLOCK\\s+order-status\\]/i.test(replyTxt);
const wantsInfoCards = /\\[BLOCK\\s+info-cards\\]/i.test(replyTxt);
// Human-in-the-loop steps the agent asks for: a size choice (variant-picker) and
// a confirm-before-changing-cart (approval). Both are blocks-only turns — the
// customer's tap comes back on the NEXT request as a structured action.
const wantsVariant = /\\[BLOCK\\s+variant-picker\\]/i.test(replyTxt);
const wantsApproval = /\\[BLOCK\\s+approval\\]/i.test(replyTxt);
const wantsComparison = /\\[BLOCK\\s+comparison\\]/i.test(replyTxt);
let wantsRoutine = /\\[BLOCK\\s+routine\\]/i.test(replyTxt);
// Verified live 2026-10-19 (prod execs 2801/2802, user complaint in 2803): on a
// turn where the orchestrator self-corrects a price from its own memory
// instead of re-delegating to product_discovery (violating prompts.js RULE 1),
// it can still echo a stale META_PRODUCT_IDS line it copy-habit-completed from
// earlier context - the grid/carousel card then shows a DIFFERENT, unrelated
// product than the one the reply is actually talking about. Only trust a
// self-authored (reply-text) id list when a grid-capable specialist actually
// ran THIS turn; otherwise fall through to the raw tool-observation ids below
// (which stay empty with no such call), so no card renders rather than a
// wrong one.
let gridToolRanThisTurn = false;
try {
  const stepsForGrid = $('AI Agent').first().json.intermediateSteps || [];
  gridToolRanThisTurn = stepsForGrid.some((st) => ['product_discovery', 'get_current_offers'].includes(String(st && st.action && st.action.tool || '')));
} catch {}
let ids = [];
try {
  const m = replyTxt.match(/META_PRODUCT_IDS:\\s*([\\d,\\s]+|none)/i);
  if (m && m[1] && !/^none$/i.test(m[1].trim()) && gridToolRanThisTurn) {
    ids = [...new Set(m[1].split(',').map((s) => parseInt(s, 10)).filter(Number.isFinite))].slice(0, 5);
  }
} catch {}
// The variant-picker carries only the product id; the OPTIONS are rebuilt live
// from the store below (same ground-truth rule as the product grid) so the
// customer never picks a size the model made up.
let variantId = 0;
try {
  const vm = replyTxt.match(/META_VARIANT_PRODUCT_ID:\\s*(\\d+)/i);
  if (vm) variantId = parseInt(vm[1], 10) || 0;
} catch {}
// The approval payload is the exact cart-add the agent intends; the widget shows
// it and posts it back verbatim on approve.
let approvalMeta = null;
try {
  const am = replyTxt.match(/META_APPROVAL_JSON:\\s*(\\{.*\\})/i);
  if (am) { try { approvalMeta = JSON.parse(am[1]); } catch (e) {} }
} catch {}
// The comparison payload is the agent's own row copy (price/best-for/etc are
// authored text, not re-fetched); only the item cards below are ground truth.
let comparisonMeta = null;
try {
  const cm = replyTxt.match(/META_COMPARISON_JSON:\\s*(\\{.*\\})/i);
  if (cm) { try { comparisonMeta = JSON.parse(cm[1]); } catch (e) {} }
} catch {}
// The routine payload is the orchestrator's own time/role mapping over
// product_discovery's ids - the product cards below (image/price/stock) are
// the only re-fetched ground truth, same split as comparison above.
let routineMeta = null;
try {
  const rm = replyTxt.match(/META_ROUTINE_JSON:\\s*(\\{.*\\})/i);
  if (rm) { try { routineMeta = JSON.parse(rm[1]); } catch (e) {} }
} catch {}
// Helpers for the deterministic routine backstop below (after the tool
// observations have been read, since that is where a specialist's ids live).
function routineRole(card) {
  const t = (String((card && card.category) || '') + ' ' + String((card && card.name) || '')).toLowerCase();
  if (/sunscreen|sun ?serum|spf|uv/.test(t)) return 'Sunscreen';
  if (/cleanser|face ?wash|foam|cleansing/.test(t)) return 'Cleanser';
  if (/toner/.test(t)) return 'Toner';
  if (/serum|essence|ampoule|\\bshot\\b/.test(t)) return 'Serum';
  if (/moistur|cream|lotion|emulsion|gel/.test(t)) return 'Moisturizer';
  if (/eye|kajal|kohl/.test(t)) return 'Eye Care';
  if (/lip|liner|gloss|balm/.test(t)) return 'Lip Care';
  if (/mask|strip|peel|scrub|exfol|retin|acid|treatment/.test(t)) return 'Treatment';
  return 'Treatment';
}
function routineTimes(role) {
  if (role === 'Sunscreen') return ['morning'];
  if (role === 'Treatment' || role === 'Eye Care' || role === 'Lip Care') return ['night'];
  return ['morning', 'night'];
}
// Guided-move chips the orchestrator authors itself, grounded in this turn
// (dev/prompts.js "SUGGESTED NEXT STEPS") - replaces the widget's old
// context-blind fallback (any product-grid always got the same canned
// "Compare / Add the best match / Show cheaper alternatives" regardless of
// what was actually asked). The widget still falls back to its own guesser
// when this is absent/empty, so a turn the model skips this on is never silent.
let suggestions = [];
try {
  const sm = replyTxt.match(/META_SUGGESTIONS:\\s*(\\[.*?\\])/i);
  if (sm) {
    const parsed = JSON.parse(sm[1]);
    if (Array.isArray(parsed)) suggestions = parsed.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim().slice(0, 80)).slice(0, 3);
  }
} catch {}
// Which of skin type/concern/budget the model decided are still missing on a
// general-recommendation turn (dev/prompts.js profile-question rule) - parsed
// the same way as META_SUGGESTIONS, so the actual question can be built
// deterministically below instead of trusting the model's prose to include it.
let profileAsk = [];
try {
  const pam = replyTxt.match(/META_PROFILE_ASK:\\s*(\\[.*?\\])/i);
  if (pam) {
    const parsed = JSON.parse(pam[1]);
    const allowed = ['name', 'phone', 'skin type', 'age', 'concern', 'budget'];
    if (Array.isArray(parsed)) {
      const picked = parsed.filter((s) => typeof s === 'string' && allowed.includes(s.trim().toLowerCase())).map((s) => s.trim().toLowerCase());
      profileAsk = allowed.filter((f) => picked.includes(f));
    }
  }
} catch {}
// Never ask for a field the profile already has: live 2026-11-01 the model
// asked "what is your age?" with Age: 25-34 right there in CUSTOMER PROFILE.
let knownProfile = {};
let guestContact = { guest: false, ready: true, nameOk: true, phoneOk: true, name: '', phone: '', email: '', emailMissing: true };
let guestContactHold = false;
try {
  const pi = $('Prepare Input').first().json || {};
  knownProfile = Object.assign({}, pi.profile || {}, (pi.action && pi.action.type === 'profile-answers' && pi.action.answers) || {});
  try { guestContact = guestContactState(pi.userId, knownProfile); } catch {}
  if (!guestContact.guest) profileAsk = profileAsk.filter((f) => f !== 'name' && f !== 'phone');
  const keyOfField = { 'skin type': 'skin', age: 'age', concern: 'concern', budget: 'budget', name: 'name', phone: 'phone' };
  profileAsk = profileAsk.filter((f) => {
    const v = String(knownProfile[keyOfField[f]] || '').trim();
    if (f === 'name') return !isValidGuestName(v);
    if (f === 'phone') return !isValidGuestPhone(v);
    return !v;
  });
} catch {}
// A bare greeting is not a recommendation turn: live 2026-10-29 one "hello"
// got the skin/concern/budget form and two other "hello"s did not. Drop the
// ask when the message is only a greeting and no specialist ran.
try {
  const greet = String((($('Prepare Input').first().json || {}).chatInput) || '').trim().toLowerCase();
  const ranTool = ($('AI Agent').first().json.intermediateSteps || []).length > 0;
  if (!ranTool && /^(hi+|hello+|hey+|hekko|helo|hlw|salam|assalamu ?alaikum|as-?salamu ?alaikum|good (morning|afternoon|evening)|হাই|হ্যালো|আসসালামু আলাইকুম)[\\s!.,?]*$/i.test(greet)) profileAsk = [];
} catch {}
// Safety notebook examples (allergy, pregnancy, cystic/thin skin) never
// recommend a product, so they must never ask the skin quiz either. The
// ask-first example can match the same message (live 2026-11-04 exec 5696),
// so the safety decision wins: clear the ask here and hold any product cards
// at the mustAskFirst backstop below.
//
// The notebook match alone is not enough: live 2026-12-07 eval 27606 the
// sensitive/reaction message ranked ask-before-suggesting + milia/glass-skin
// above allergy-skin, so the key check missed it and the skin form appeared.
// The staff golden rule is about the customer's WORDS ("allergy, rash, itching
// or reacts to products"), so check the message too. Two narrow regexes: a
// reaction phrase, and the "we do not sell" topics. Do NOT match plain
// "sensitive"/"breakout" - those are ordinary skin types and must still get
// product recommendations (catalog eval "breakout-prone + sensitive cream").
function ageBand(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  if (/under\\s*15|<\\s*15|below\\s*15/.test(s)) return 'under15';
  if (/15\\s*(?:-|to)\\s*17/.test(s)) return '15-17';
  if (/under\\s*18|<\\s*18|below\\s*18/.test(s)) return 'under18';
  const m = s.match(/\\d{1,2}/);
  if (m) {
    const n = Number(m[0]);
    if (n < 15) return 'under15';
    if (n < 18) return '15-17';
    return '18plus';
  }
  return '';
}
let safetyMatched = false;
let allergyMatched = false;
let otherSafetyMatched = false;
let nonSkincare = false;
let ageUnder18 = false;
let notAvailableMatched = false;
try {
  // Top 5 only: a safety example that is merely a near-miss must not kill a
  // valid recommendation for an adult with healthy skin. "not-available" is
  // also a no-products rule (whitening/glass-skin/milia/pores), so it belongs
  // in the same hold-the-cards path.
  const nbm = (($('Apply Notebook').first().json || {}).notebookMatches || []).slice(0, 5);
  const msg = String((($('Prepare Input').first().json || {}).chatInput) || '');
  const reaction = /\\b(allergy|allergic|rash|itching|itchy|react(?:s|ion|ions)?)\\b|chulkani|suite kore na|suit kore na|suit na|লাল হয়ে|এলার্জি|চুলকানি|র্যাশ|প্রতিক্রিয়া/i;
  const notAvailable = /(whitening|ফর্সা|fairness|glass ?skin|milia|freckle|gorter|গর্ত|pore.?fill)/i;
  // A staff-added profile question like "Do you have allergy?" (field_key
  // allergy) with a Yes answer is the same golden-rule case as saying it in
  // the message - treat it as a safety match so no products are shown.
  const profAllergy = Object.keys(knownProfile).some((k) => /allerg/i.test(k) && /^(yes|true|ha|hae|হ্যাঁ)/i.test(String(knownProfile[k] || '').trim()));
  // But a NO answer must not trigger it: the profile form submission text is
  // "Do you have allergy?: No · Skin Type: Dry · Age: 25-34", whose "allergy"
  // word matched the reaction regex and the allergy-skin notebook gate, which
  // cleared the product cards (live 2026-12-17 exec 58297 - customer answered
  // No and got a recommendation with zero product blocks).
  const profAllergyNo = Object.keys(knownProfile).some((k) => /allerg/i.test(k) && /^(no|na|nai|nei|না|নেই|false)$/i.test(String(knownProfile[k] || '').trim()));
  const formAllergyNo = /allerg\\w*\\s*\\??\\s*[:\\-]\\s*(?:no|na|nai|nei|না|নেই)\\b/i.test(msg);
  // Natural-language corrections beat the (client-managed, often stale) profile
  // form answer: "no allergy", "I am not allergic", "amr allergy nai",
  // "allergy nei", "allergy ache na", Bangla "এলার্জি নেই". Without this the
  // stale profile "Yes" forced the safety reply and stripped the product cards
  // (live 2026-12-31 conversation asst-myb6ln2ts809d3, execs 95271/95275).
  const noAllergyRe = /(?:\\b(?:no|not|don'?t|dont|do not|doesn'?t|does not|never|without)\\b[^.!?\\n]{0,28}\\ballerg\\w*)|(?:\\b(?:not\\s+)?allerg(?:ic|y)[^.!?\\n]{0,12}\\b(?:free|negative|none|no)\\b)|(?:\\ballerg\\w*\\s+(?:ache\\s+)?(?:nai|nei|na|nay|nhi)\\b)|(?:\\ballerg\\w*\\s+(?:hoy|hoye|hoi)?\\s*(?:na|nai|nei)\\b)|(?:allerg\\w*\\s*\\??\\s*[:\\-]\\s*(?:no|na|nai|nei|না|নেই)\\b)|(?:(?:এলার্জি|অ্যালার্জি)[^।\\n]{0,14}(?:নেই|নাই|না))|(?:(?:নেই|নাই|না)\\s*(?:কোনো\\s+)?(?:এলার্জি|অ্যালার্জি))/i;
  const msgAllergyNo = noAllergyRe.test(msg);
  const noAllergy = profAllergyNo || formAllergyNo || msgAllergyNo;
  const msgForReaction = msg
    .replace(/(?:do you have\\s+)?allerg\\w*\\s*\\??\\s*[:\\-]?\\s*(?:no|na|nai|nei|না|নেই)\\b/gi, ' ')
    .replace(noAllergyRe, ' ');
  const nbmSafe = noAllergy ? nbm.filter((k) => k !== 'allergy-skin') : nbm;
  const nbAllergy = nbmSafe.includes('allergy-skin');
  const nbOther = ['pregnancy-breastfeeding', 'cystic-acne', 'thin-skin-veins', 'age-18-plus', 'not-available'].some((k) => nbmSafe.includes(k));
  const reactionHit = reaction.test(msgForReaction);
  allergyMatched = nbAllergy || reactionHit || (profAllergy && !noAllergy);
  const notAvailableHit = notAvailable.test(msg);
  // Age policy: ONLY skincare is age-gated (18+). Makeup, hair, body,
  // fragrance and all other non-skincare products need no age verification or
  // age restriction. Non-skincare also skips the skin quiz entirely.
  const band = ageBand(knownProfile.age);
  ageUnder18 = band === 'under15' || band === '15-17' || band === 'under18';
  nonSkincare = /lip|liner|mascara|kajal|kohl|eyeshadow|eye ?shadow|foundation|concealer|blush|highlighter|primer|compact|powder|makeup|make up|nail|perfume|fragrance|body ?spray|deo|shampoo|conditioner|hair|brush|sponge|লিপ|লিপস্টিক|কাজল|মাসকারা|ফাউন্ডেশন|মেকআপ|নেইল|পারফিউম|শ্যাম্পু|চুল/i.test(msg);
  const ageBlocksSkincare = ageUnder18 && !nonSkincare;
  otherSafetyMatched = nbOther || notAvailableHit || ageBlocksSkincare;
  safetyMatched = allergyMatched || otherSafetyMatched;
  notAvailableMatched = notAvailableHit;
} catch {}
if (safetyMatched) profileAsk = [];
if (nonSkincare) profileAsk = profileAsk.filter((f) => f === 'name' || f === 'phone');
if (notAvailableMatched) {
  // The model often answers a "we don't sell this" question with the skin
  // quiz instead (eval 2026-12-07 whitening turn). Say the staff fact directly
  // and never offer another product as a replacement.
  replyTxt = 'দুঃখিত, আমরা whitening/ফর্সা, glass skin, milia বা freckles-এর কোনো প্রোডাক্ট বিক্রি করি না।';
}
// Deterministic safety replies. The model still gets the golden rules, but the
// reply text is forced here so a profile-form "allergy=Yes" or age-bucket
// answer can never come back with product advice when cards are stripped.
try {
  const bnMsg = looksBengali(String((($('Prepare Input').first().json || {}).chatInput) || ''));
  if (ageUnder18 && !nonSkincare) {
    replyTxt = bnMsg
      ? 'স্কিনকেয়ার প্রোডাক্টগুলো ১৮+ বয়সের জন্য। আপনি চাইলে মেকআপ বা নন-স্কিনকেয়ার প্রোডাক্ট দেখাতে পারি।'
      : 'Skincare products are for 18+. I can still show makeup and other non-skincare products if you like.';
  } else if (allergyMatched && !otherSafetyMatched) {
    let staffAns = '';
    try {
      const ex = (($('Apply Notebook').first().json || {}).notebookExamples || []);
      const hit = ex.find((x) => String(x && x.entry_key || '') === 'allergy-skin' || /allerg/i.test(String(x && x.entry_key || '')));
      if (hit && hit.staff_answer) staffAns = String(hit.staff_answer);
    } catch {}
    replyTxt = staffAns || (bnMsg
      ? 'এলার্জি জনিত সমস্যা থাকলে আমরা কোনো স্কিন কেয়ার প্রোডাক্ট সাজেস্ট করি না। অনুগ্রহ করে একজন ডার্মাটোলজিস্টের পরামর্শ নিন।'
      : 'For allergy-prone skin we do not recommend any skincare product. Please consult a dermatologist.');
  }
} catch {}
// The staff notebook's ask-first example is the highest authority on a general
// skincare ask, but the model often asks in PROSE and writes
// META_PROFILE_ASK: [] (prod 2026-11-03 exec 5532) - then recommends on the
// next turn with age still unknown (exec 5561). When that example matched,
// fill the missing fields from the known profile ourselves; the mustAskFirst
// backstop below then holds the cards and the form asks properly.
let askFirstMatched = false;
try { askFirstMatched = (($('Apply Notebook').first().json || {}).notebookMatches || []).includes('ask-before-suggesting'); } catch {}
if (askFirstMatched && !safetyMatched) {
  const contactAsk = profileAsk.filter((f) => f === 'name' || f === 'phone');
  const missing = ['skin type', 'age'].filter((f) => !String(knownProfile[f === 'skin type' ? 'skin' : f] || '').trim());
  profileAsk = contactAsk.concat(['skin type', 'age', 'concern', 'budget'].filter((f) => profileAsk.includes(f) || missing.includes(f)));
}
// An offer/deal ask is never a skincare recommendation, so the ask-first
// notebook rule must not apply to it. Live 2026-12-07: "show me products from
// the K-Beauty Sale flash deal" matched ask-before-suggesting at 0.819, which
// filled profileAsk and made mustAskFirst below replace a successful
// get_current_offers result with the skin quiz. The model's own
// META_PROFILE_ASK was already [], and the deal's products were real, so drop
// the ask whenever get_current_offers ran or the message is an offer/deal ask.
let offerTurn = false;
try {
  const piOffer = $('Prepare Input').first().json || {};
  const cmOffer = String(piOffer.chatInput || '');
  const stepsOffer = $('AI Agent').first().json.intermediateSteps || [];
  offerTurn = stepsOffer.some((st) => String(st && st.action && st.action.tool || '') === 'get_current_offers')
    || /\\b(offer|offers|deal|deals|sale|sales|flash|discount|promo|combo)\\b|অফার|ডিল|সেল|ছাড়/i.test(cmOffer);
} catch {}
if (offerTurn && !safetyMatched) profileAsk = profileAsk.filter((f) => f === 'name' || f === 'phone');
// The orchestrator often drops META/marker lines when rephrasing, so also read
// the specialists' raw tool results (intermediateSteps observations). The
// product specialist always appends META_PRODUCT_IDS + [BLOCK product-grid];
// the cart specialist appends [BLOCK cart-table]. ANY cart-add attempt this
// turn also warrants the cart table (re-read live, ground truth, below) -
// deliberately not gated on the call having actually succeeded. Verified live
// 2026-10-24 on a multi-item "add them all" routine turn: one cart-add call
// failed, the model's OWN prose still claimed two OTHER items it never even
// attempted were added successfully - exactly the silent-failure-behind-a-
// confident-reply pattern AGENTS.md §2 documents, just with the agent
// fabricating success instead of staying silent. The reply text can't be
// trusted either way, so always show what the cart actually contains.
let wantsGridObs = false;
let wantsCartObs = false;
let wantsCheckoutObs = false;
let wantsOrderObs = false;
let wantsInfoCardsObs = false;
let cartAddRan = false;
let orderMeta = null;
try {
  const steps = $('AI Agent').first().json.intermediateSteps || [];
  for (const st of steps) {
    const toolName = String(st && st.action && st.action.tool || '');
    let s = '';
    const o = st && st.observation;
    if (typeof o === 'string') s = o;
    else if (o != null) { try { s = JSON.stringify(o); } catch {} }
    if (toolName === 'cart-add') cartAddRan = true;
    if (!s) continue;
    if (/\\[BLOCK\\s+product-grid\\]/i.test(s)) wantsGridObs = true;
    if (/\\[BLOCK\\s+cart-table\\]/i.test(s)) wantsCartObs = true;
    if (/\\[BLOCK\\s+checkout\\]/i.test(s)) wantsCheckoutObs = true;
    if (/\\[BLOCK\\s+order-status\\]/i.test(s)) wantsOrderObs = true;
    if (/\\[BLOCK\\s+info-cards\\]/i.test(s)) wantsInfoCardsObs = true;
    // The order specialist emits META_ORDER_JSON carrying the already-PII-free order payload.
    if (!orderMeta) orderMeta = orderMetaFrom(o);
    if (!ids.length) {
      try {
        const parsed = typeof o === 'string' ? JSON.parse(o) : o;
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const it of arr) {
          const pids = it && Array.isArray(it.product_ids) ? it.product_ids : (it && it.json && Array.isArray(it.json.product_ids) ? it.json.product_ids : null);
          if (pids) {
            const clean = [...new Set(pids.map((n) => parseInt(n, 10)).filter(Number.isFinite))].slice(0, 5);
            if (clean.length) { ids = clean; break; }
          }
        }
      } catch {}
      if (!ids.length) {
        const m2 = s.match(/META_PRODUCT_IDS:\\s*([\\d,\\s]+)/i);
        if (m2) ids = [...new Set(m2[1].split(',').map((x) => parseInt(x, 10)).filter(Number.isFinite))].slice(0, 5);
      }
    }
  }
} catch {}
// Deterministic action execution: when a human-in-the-loop tap resumes the
// turn (approval approved / variant selected), the model is supposed to call
// cart-add itself. Live 2026-12-17 (conversation asst-mxr4vh0p3zt08w) an
// approval-approved tap sent an empty message, the model answered as if the
// customer said "Hi", and the approved items were silently never added. The
// customer tapped a button, so execute the exact approved action here when no
// cart-add call happened at all this turn.
let autoAdded = [];
let needsVariantPick = null;
try {
  const piAct = $('Prepare Input').first().json || {};
  const act = piAct.action;
  const actInt = (v) => { const n = parseInt(String(v == null ? '' : v), 10); return Number.isFinite(n) && n > 0 ? n : 0; };
  const actStr = (v) => String(v == null ? '' : v).trim().slice(0, 60);
  if (act && userId) {
    // Skip any product the model already tried to cart-add this turn, so a
    // partial model run is completed instead of duplicated.
    const attempted = new Set();
    try {
      for (const st of ($('AI Agent').first().json.intermediateSteps || [])) {
        if (String(st && st.action && st.action.tool || '') === 'cart-add') {
          const ti = (st.action && st.action.toolInput) || {};
          const pid0 = actInt(ti.product_id);
          if (pid0) attempted.add(pid0);
        }
      }
    } catch {}
    const postAdd = async (pid, qty, variant) => {
      const rv = await resolveStoreVariant(pid, variant);
      if (rv.variant === null) return false;
      let url = base + '/api/v3/carts/add?user_id=' + encodeURIComponent(userId) + '&id=' + pid + '&quantity=' + qty;
      if (rv.variant) url += '&variant=' + encodeURIComponent(rv.variant);
      const r = await call(url, { method: 'POST' });
      return !!(r && (r.result === true || /added successfully/i.test(JSON.stringify(r))));
    };
    if (act.type === 'approval' && String(act.decision) === 'approve') {
      const list = Array.isArray(act.items) ? act.items.filter((x) => x && actInt(x.product_id) && !attempted.has(actInt(x.product_id))).slice(0, 10) : [];
      for (const it of list) {
        const pid = actInt(it.product_id);
        const qty = Math.max(1, Math.min(10, actInt(it.quantity) || 1));
        const variant = actStr(it.variant);
        const ok = await postAdd(pid, qty, variant);
        autoAdded.push({ product_id: pid, name: String(it.name || ''), ok });
      }
      if (autoAdded.length) cartAddRan = true;
    } else if (act.type === 'variant-selected') {
      const pid = actInt(act.product_id);
      if (pid && !attempted.has(pid)) {
        const qty = Math.max(1, Math.min(10, actInt(act.quantity) || 1));
        const ok = await postAdd(pid, qty, actStr(act.variant));
        autoAdded.push({ product_id: pid, name: '', ok });
        cartAddRan = true;
      }
    }
  }
} catch {}
// Deterministic routine backstop: the orchestrator is asked to map
// product_discovery's ids to times/roles via META_ROUTINE_JSON, but live
// 2026-12-07 it answered "build me a full skincare routine for oily skin" with
// a plain product-grid and no marker at all, so no routine block rendered.
// When the message asks for a routine and the specialist returned real ids,
// build the mapping from the products themselves (role from category/name,
// time by role). The routine block below re-fetches every id, so an invented
// id still drops instead of rendering fake data.
try {
  if (!routineMeta && !wantsRoutine && ids.length && gridToolRanThisTurn) {
    const piR = $('Prepare Input').first().json || {};
    const cmR = String(piR.chatInput || '');
    const cartTurnR = /\\b(add|cart|buy|order)\\b|কার্ট|অর্ডার/i.test(cmR);
    if (/routine|regimen|rutin|রুটিন/i.test(cmR) && !cartTurnR) {
      routineMeta = { steps: ids.map((pid) => ({ product_id: pid, role: 'auto', time: 'auto' })) };
      wantsRoutine = true;
    }
  }
} catch {}
const doGrid = wantsGrid || wantsGridObs;
const doCart = wantsCart || wantsCartObs || cartAddRan;
const doCheckout = wantsCheckout || wantsCheckoutObs;
const doOrder = wantsOrder || wantsOrderObs || !!orderMeta;
const doInfoCards = wantsInfoCards || wantsInfoCardsObs;
const blocks = [];
if (doOrder && orderMeta) blocks.push({ type: 'order-status', order: orderMeta });
// Deal names/dates re-fetched live here, same as cart-table/product-grid
// below - the model only ever sends the bare [BLOCK info-cards] marker now
// (see OFFERS_CODE), it no longer carries the card text itself. Found
// 2026-10-22: the old META_INFO_CARDS_JSON this replaced was 657 of this
// tool's ~855 observation chars, all of it display-only text the model
// never needed to read, just relay.
if (doInfoCards) {
  try {
    const [flashRes, comboRes] = await Promise.all([
      call(base + '/api/v3/flash-deals'),
      call(base + '/api/v4/combo-offers?per_page=5'),
    ]);
    const flashDeals = flashRes && Array.isArray(flashRes.data) ? flashRes.data : [];
    const combos = comboRes && Array.isArray(comboRes.data) ? comboRes.data : [];
    const daysLeft = (unixSeconds) => {
      const ms = Number(unixSeconds) * 1000 - Date.now();
      return Number.isFinite(ms) && ms > 0 ? Math.ceil(ms / 86400000) : null;
    };
    const cards = [];
    for (const d of flashDeals.slice(0, 3)) {
      const left = daysLeft(d && d.date);
      const title = String((d && (d.title || d.subtitle)) || 'Flash Sale').trim();
      cards.push({ icon: '\u{1F525}', title, body: left ? 'Ends in ' + left + ' day' + (left === 1 ? '' : 's') : 'Limited time' });
    }
    for (const c of combos.slice(0, 3)) {
      const left = daysLeft(c && c.end_date);
      const name = String((c && (c.combo_name || c.offer_title)) || 'Combo Offer').trim();
      const cnt = Number(c && c.products_count) || 0;
      const body = fmtTaka(c && c.combo_price) + (cnt ? ' for ' + cnt + ' items' : '') + (left ? ', ends in ' + left + ' day' + (left === 1 ? '' : 's') : '');
      cards.push({ icon: '\u{1F381}', title: name, body });
    }
    if (cards.length) blocks.push({ type: 'info-cards', cards: cards.slice(0, 6) });
  } catch {}
}
if (doGrid && !wantsComparison && !wantsRoutine && ids.length) {
  try {
    const cards = [];
    for (const pid of ids) {
      const det = await call(base + '/api/v3/products/' + pid);
      const obj = det && Array.isArray(det.data) ? det.data[0] : (det && det.data && typeof det.data === 'object' ? det.data : null);
      const card = toCard(obj);
      // Never render an item nothing can buy: the customer reads the grid/carousel as
      // buyable (and "add the ones you suggested" resolves to these ids). toCard() itself
      // computes in_stock as parent-OR-any-variant (a variant product can report its PARENT
      // as in_stock=false / current_stock=0 while one of its sizes has real stock, e.g.
      // product 1 is parent in_stock=false with a 30ml variant qty=13), so this is simply
      // "is this card buyable at all" - the UI's own Add button also disables on in_stock
      // (perfecto-ai-demo.html), this is the belt to that suspenders: don't even offer the
      // card if by some race (stock sold out between product_discovery's search and this
      // live re-fetch) nothing on it is purchasable any more.
      if (card && card.in_stock) cards.push(card);
    }
    if (cards.length) {
      // Client requirement (2026-12-22): product suggestions must always render
      // as an up-to-down grid, never a carousel. Every product block uses
      // product-grid uniformly (the routine block below stays its own type).
      blocks.push({ type: 'product-grid', products: cards });
      const gridTotal = cards.reduce((s, c) => s + c.price, 0);
      replyTxt = guardTotal(replyTxt, gridTotal);
      if (cards.length >= 2) replyTxt = stripRedundantProductLines(replyTxt);
      if (cards.length >= 2) replyTxt = stripMismatchedProductLines(replyTxt, cards);
      suggestions = filterMismatchedAddSuggestions(suggestions, cards);
    }
  } catch {}
}
// COMPARISON — items re-fetched live (ground truth) in the SAME order as
// META_PRODUCT_IDS; rows are the agent's own copy (price/best-for/etc are
// authored text, not fetched). Items keep their original order with NO
// stock filtering (unlike the grid above) because dropping one would shift
// every row's values out of alignment with its column.
if (wantsComparison && comparisonMeta && Array.isArray(comparisonMeta.rows) && ids.length) {
  try {
    const items = [];
    for (const pid of ids) {
      const det = await call(base + '/api/v3/products/' + pid);
      const obj = det && Array.isArray(det.data) ? det.data[0] : (det && det.data && typeof det.data === 'object' ? det.data : null);
      const card = toCard(obj);
      if (card) items.push(card);
    }
    const rows = comparisonMeta.rows
      .map((r) => ({ label: String(r && r.label || '').trim(), values: Array.isArray(r && r.values) ? r.values.map((v) => String(v ?? '')) : [] }))
      .filter((r) => r.label)
      .slice(0, 8);
    if (items.length && rows.length) blocks.push({ type: 'comparison', items, rows });
  } catch {}
}
// ROUTINE — a full regimen turn (dev/prompts.js "full routine" rule): the
// orchestrator maps product_discovery's own ids onto a time (morning/night)
// and a step role (its own judgement, e.g. "Cleanser") as META_ROUTINE_JSON.
// Every product is re-fetched live here (ground truth, same toCard()
// pipeline as the grid/comparison above) so a hallucinated id just drops
// silently instead of rendering fake data - same reasoning as the grid's own
// in-stock filter. Deliberately NOT reusing the grid's \`ids\` (capped at 5
// above, tuned for a 5-card grid) - a routine routinely needs 5-6 DISTINCT
// products shared across both times, so ids come straight from the steps
// list here instead, capped more generously. Gated on gridToolRanThisTurn
// (product_discovery actually ran this turn) for the same stale-copy reason
// documented on that flag above.
if (wantsRoutine && routineMeta && Array.isArray(routineMeta.steps) && gridToolRanThisTurn) {
  try {
    const routineIds = [...new Set(routineMeta.steps.map((s) => parseInt(s && s.product_id, 10)).filter(Number.isFinite))].slice(0, 8);
    const cardsById = new Map();
    for (const pid of routineIds) {
      const det = await call(base + '/api/v3/products/' + pid);
      const obj = det && Array.isArray(det.data) ? det.data[0] : (det && det.data && typeof det.data === 'object' ? det.data : null);
      const card = toCard(obj);
      if (card && card.in_stock) cardsById.set(pid, card);
    }
    const morning = [];
    const night = [];
    for (const s of routineMeta.steps) {
      const card = cardsById.get(parseInt(s && s.product_id, 10) || 0);
      if (!card) continue;
      const auto = !s || !s.role || s.role === 'auto' || !s.time || s.time === 'auto';
      const role = auto ? routineRole(card) : String(s.role).trim().slice(0, 40);
      if (!role) continue;
      const times = auto ? routineTimes(role) : [String(s.time || '').trim().toLowerCase()];
      for (const t of times) {
        if (t !== 'morning' && t !== 'night') continue;
        const list = t === 'morning' ? morning : night;
        list.push({ step: list.length + 1, role, product: card });
      }
    }
    if (morning.length || night.length) blocks.push({ type: 'routine', morning, night });
  } catch {}
}
if ((doCart || doCheckout) && userId) {
  try {
    // If a single cart-add failed (stray variant, whitespace/case variant
    // mismatch or a transient deadlock), resolve the product's real variant
    // options and retry once with the canonical option instead of showing the
    // customer a technical error. A variant product with no matching option
    // gets its real variant-picker instead of a bogus carts/add call.
    let retriedAddPid = 0;
    try {
      const addSteps0 = ($('AI Agent').first().json.intermediateSteps || []).filter((st) => String(st && st.action && st.action.tool || '') === 'cart-add');
      if (addSteps0.length === 1) {
        const ti0 = addSteps0[0].action.toolInput || {};
        const pid0 = Number(ti0.product_id) || 0;
        const qty0 = Math.max(1, Math.min(10, Number(ti0.quantity) || 1));
        const reqVariant0 = String(ti0.variant || '').trim();
        const o0 = addSteps0[0].observation;
        const s0 = typeof o0 === 'string' ? o0 : (o0 != null ? JSON.stringify(o0) : '');
        const failed0 = /Something went wrong/i.test(s0) || /on null/i.test(s0) || /result[^]{0,8}false/i.test(s0);
        if (failed0 && pid0) {
          const deadlock0 = /Deadlock|Serialization failure|SQLSTATE\\[40001\\]|try restarting transaction/i.test(s0);
          const rv0 = await resolveStoreVariant(pid0, reqVariant0);
          const tryAdd0 = async (v) => {
            let u0 = base + '/api/v3/carts/add?user_id=' + encodeURIComponent(userId) + '&id=' + pid0 + '&quantity=' + qty0;
            if (v) u0 += '&variant=' + encodeURIComponent(v);
            return call(u0, { method: 'POST' });
          };
          const ok0Of = (rr0) => !!(rr0 && (rr0.result === true || /added successfully/i.test(JSON.stringify(rr0))));
          if (deadlock0) {
            await new Promise((r) => setTimeout(r, 300));
            const retryVariant0 = rv0.variant === null ? reqVariant0 : rv0.variant;
            if (ok0Of(await tryAdd0(retryVariant0))) retriedAddPid = pid0;
          } else if (rv0.variant !== null) {
            if (ok0Of(await tryAdd0(rv0.variant))) retriedAddPid = pid0;
          } else if (rv0.needsChoice && rv0.options && rv0.options.length) {
            needsVariantPick = rv0.product;
          }
        }
      }
    } catch {}
    const rows = [];
    const read = await call(base + '/api/v3/carts/' + encodeURIComponent(userId), { method: 'POST' });
    if (Array.isArray(read)) {
      for (const shop of read) {
        for (const it of (shop && shop.cart_items) || []) {
          if (!it) continue;
          rows.push({ key: String(it.id ?? (rows.length + 1)), product_id: Number(it.product_id) || 0, variation_id: null, name: String(it.product_name ?? 'Product'), variant_name: String(it.variation ?? '') || null, price: Number(it.price) || 0, quantity: Number(it.quantity) || 0 });
        }
      }
    }
    if (rows.length) {
      // cart-summary API returns 0 for guest (tmp-*) carts (reads server session, not the guest cart),
      // so compute the total from the read-back rows — those carry the authoritative price.
      const total = rows.reduce((s, r) => s + r.price * r.quantity, 0);
      const count = rows.reduce((s, r) => s + r.quantity, 0);
      if (doCart) blocks.push({ type: 'cart-table', items: rows, total, count });
      // checkout: a deliberate, minimal signal - this app's job stops at telling
      // the caller (SPA/mobile) "the customer wants to check out, here is what's
      // in the cart"; where/how to actually send them to checkout is the
      // storefront's own concern, not something this workflow decides or builds
      // a URL for. Gated on a real non-empty cart (same deterministic backstop
      // as the out-of-stock card filter elsewhere in this file) regardless of
      // what the model said - never signal checkout for nothing to buy.
      // The order itself is placed by the caller through the store API. These
      // fields let it tag that API call (order_source=AI_CHAT) and, when the
      // store keeps them, tie the order back to this chat.
      if (doCheckout) blocks.push({
        type: 'checkout', items: rows, total, count,
        order_source: 'AI_CHAT',
        ai_session_id: userId,
        ai_conversation_id: out.conversation_id,
      });
      if (autoAdded.length) {
        const okIds = new Set(autoAdded.filter((x) => x.ok && x.product_id).map((x) => x.product_id));
        const addedNames = rows.filter((r) => okIds.has(r.product_id)).map((r) => r.name);
        const outline = addedNames.length ? addedNames : autoAdded.filter((x) => x.ok).map((x) => x.name).filter(Boolean);
        let custMsg1 = '';
        try { custMsg1 = String((($('Prepare Input').first().json || {}).chatInput) || ''); } catch {}
        const bn1 = looksBengali(custMsg1);
        if (outline.length) {
          replyTxt = bn1
            ? (outline.join(', ') + ' আপনার ব্যাগে যোগ করা হয়েছে।')
            : ('Added ' + outline.join(', ') + ' to your bag.');
        } else if (autoAdded.some((x) => !x.ok)) {
          replyTxt = bn1 ? 'দুঃখিত, ব্যাগে যোগ করা গেল না।' : "Sorry, I couldn't add those items to your bag just now.";
        }
      }
      replyTxt = guardTotal(replyTxt, total);
      // A single cart-add: quote ITS real cart price, not a price the model
      // invented. Verified prod 4467/4487: the reply said ৳1,450 for product
      // 784 while the cart line (and the store) was ৳1,500. Only correct when
      // the reply carries exactly one amount that matches no real cart value,
      // so a legitimate item/total/line price is never touched.
      try {
        const addSteps = ($('AI Agent').first().json.intermediateSteps || []).filter((st) => String(st && st.action && st.action.tool || '') === 'cart-add');
        if (addSteps.length === 1) {
          const ti = addSteps[0].action.toolInput || {};
          const pid = Number(ti.product_id) || 0;
          const vname = String(ti.variant || '').trim();
          if (pid) {
            const added = rows.find((r) => r.product_id === pid && (!vname || String(r.variant_name || '') === vname)) || rows.find((r) => r.product_id === pid);
            if (added && added.price > 0) {
              const legit = new Set([total]);
              for (const r of rows) { legit.add(r.price); legit.add(r.price * r.quantity); }
              const re = /৳\\s*([\\d,]+(?:\\.\\d{1,2})?)/g;
              const found = [];
              let m;
              while ((m = re.exec(replyTxt))) {
                const v = parseFloat(m[1].replace(/,/g, ''));
                if (Number.isFinite(v) && !legit.has(v)) found.push({ text: m[0], v });
              }
              if (found.length === 1) replyTxt = replyTxt.replace(found[0].text, fmtTaka(added.price));
            }
          }
        }
      } catch {}
      // The retried add succeeded, so replace the model's "could not add"
      // reply with the truth (name + real price from the cart line).
      if (retriedAddPid) {
        const rAdded = rows.find((r) => r.product_id === retriedAddPid);
        if (rAdded) {
          let custMsg0 = '';
          try { custMsg0 = String((($('Prepare Input').first().json || {}).chatInput) || ''); } catch {}
          const bn0 = /[\\u0980-\\u09FF]/.test(custMsg0);
          replyTxt = bn0
            ? rAdded.name + ' আপনার ব্যাগে যোগ করা হয়েছে। দাম ' + fmtTaka(rAdded.price) + '।'
            : 'Added ' + rAdded.name + ' to your bag for ' + fmtTaka(rAdded.price) + '.';
        }
      }
    }
    if (needsVariantPick) {
      try {
        const varrP = Array.isArray(needsVariantPick.variant) ? needsVariantPick.variant : [];
        const optionsP = varrP
          .map((v) => ({ name: String(v.variant ?? v.name ?? '').trim(), price: Number(v.discount_price ?? v.price ?? 0) || 0, qty: Number(v.qty) || 0 }))
          .filter((o) => o.name);
        if (optionsP.length) {
          blocks.push({ type: 'variant-picker', productId: Number(needsVariantPick.id) || 0, productName: String(needsVariantPick.name ?? '').trim(), image: needsVariantPick.thumbnail_image ?? null, options: optionsP });
          let pickChat = '';
          try { pickChat = String((($('Prepare Input').first().json || {}).chatInput) || ''); } catch {}
          replyTxt = looksBengali(pickChat) ? 'কোন সাইজ বা ভ্যারিয়েন্টটি নিতে চান?' : 'Which size would you like?';
        }
      } catch {}
    }
  } catch {}
}
// VARIANT PICKER — options re-fetched live (ground truth), so the customer
// chooses from the store's real option names/prices/stock, never the model's.
if (wantsVariant && variantId) {
  try {
    const det = await call(base + '/api/v3/products/' + variantId);
    const obj = det && Array.isArray(det.data) ? det.data[0] : (det && det.data && typeof det.data === 'object' ? det.data : null);
    const varr = Array.isArray(obj && obj.variant) ? obj.variant : [];
    const options = varr
      .map((v) => ({ name: String(v.variant ?? v.name ?? '').trim(), price: Number(v.discount_price ?? v.price ?? 0) || 0, qty: Number(v.qty) || 0 }))
      .filter((o) => o.name);
    if (obj && options.length) {
      blocks.push({ type: 'variant-picker', productId: Number(obj.id) || variantId, productName: String(obj.name ?? '').trim(), image: obj.thumbnail_image ?? null, options });
    }
  } catch {}
}
// APPROVAL — the agent's intended cart-add, shown for human verification. Only
// items with a real numeric product_id survive; the widget posts them back
// verbatim when the customer approves. Each item with no variant given is
// re-checked live against the real store product (ground truth, same
// toCard()-adjacent pattern as the grid/routine above) and dropped from the
// approval if it actually needs a size - verified live 2026-10-24: the model
// repeatedly put a variant-needing product into this JSON with an empty
// variant despite explicit prompt instructions not to, and approving that as
// written would crash cart-add on a null variant lookup. The first dropped
// item gets its own variant-picker instead, built from the SAME live re-fetch
// (so its name/options are ground truth, never the model's own copy - this
// also closes a separate bug where the model named the wrong product while
// asking for a size). Any further dropped items rely on the model's own
// chained-picker instructions (see dev/prompts.js VARIANT PICKER /
// META_PENDING_VARIANTS) once this first one resolves.
if (wantsApproval && approvalMeta && Array.isArray(approvalMeta.items)) {
  const rawItems = approvalMeta.items
    .map((x) => ({ product_id: Number(x.product_id) || 0, name: String(x.name ?? '').trim(), variant: x.variant ? String(x.variant) : null, quantity: Math.max(1, Math.min(10, Number(x.quantity) || 1)), price: Number(x.price) || 0 }))
    .filter((x) => x.product_id > 0)
    .slice(0, 10);
  const safeItems = [];
  let firstNeedsSize = null;
  for (const x of rawItems) {
    let hasVariants = false;
    let obj = null;
    try {
      const det = await call(base + '/api/v3/products/' + x.product_id);
      obj = det && Array.isArray(det.data) ? det.data[0] : (det && det.data && typeof det.data === 'object' ? det.data : null);
      hasVariants = Array.isArray(obj && obj.variant) && obj.variant.length > 0;
    } catch {}
    // Never show an out-of-stock product in the approval list - the store's
    // in_stock flag is the same one the storefront shows as Out of Stock.
    if (obj && (obj.in_stock === false || obj.in_stock === 0 || obj.in_stock === '0')) continue;
    // Use the live product's own name/price, not the model's copy - live
    // 2026-12-17 the model sent real ids with WRONG names (id 1405 Purito
    // Cleanser was labelled "CeraVe Hydrating Cleanser"), so the approval asked
    // the customer to confirm products that were not the ones added.
    const liveName = obj && obj.name ? String(obj.name).trim() : '';
    const livePrice = obj ? (Number(obj.calculable_price ?? obj.nonformated_price ?? obj.main_price ?? obj.price) || 0) : 0;
    const item = Object.assign({}, x, { name: liveName || x.name, price: livePrice || x.price });
    if (item.variant) { safeItems.push(item); continue; }
    if (hasVariants) { if (!firstNeedsSize) firstNeedsSize = obj; continue; }
    safeItems.push(item);
  }
  if (safeItems.length) {
    blocks.push({ type: 'approval', action: String(approvalMeta.action || 'cart-add'), summary: String(approvalMeta.summary || 'Confirm this cart change').slice(0, 200), items: safeItems, approveLabel: 'Add to cart', denyLabel: 'Cancel' });
  }
  if (firstNeedsSize && !wantsVariant) {
    const varr = Array.isArray(firstNeedsSize.variant) ? firstNeedsSize.variant : [];
    const options = varr
      .map((v) => ({ name: String(v.variant ?? v.name ?? '').trim(), price: Number(v.discount_price ?? v.price ?? 0) || 0, qty: Number(v.qty) || 0 }))
      .filter((o) => o.name);
    if (options.length) {
      blocks.push({ type: 'variant-picker', productId: Number(firstNeedsSize.id) || 0, productName: String(firstNeedsSize.name ?? '').trim(), image: firstNeedsSize.thumbnail_image ?? null, options });
    }
  }
}
// PROFILE QUESTIONS — a single tappable form for whichever of skin/concern/
// budget META_PROFILE_ASK named, built from the admin-editable Data Table
// (field label/type/options never baked into this file - see "Profile
// Questions Table" node's own comment) so the actual question wording and
// choices can be added/reworded/removed without a code change or redeploy.
// Gracefully produces no block (the prose question below still covers it)
// when the table is missing, empty, or lacks a row for a wanted field -
// onError: 'continueRegularOutput' on that node plus this filter means a
// misconfigured table degrades to plain text, never a broken turn.
// Deterministic backstop for the routine rule (dev/prompts.js): a full routine
// waits until skin type is known. Live 2026-10-29 the model still searched
// "for all skin types" and returned only a META_PROFILE_ASK line, so the
// customer got a product grid with no prose. When this message asks for a
// routine and the model's own META_PROFILE_ASK says skin type is missing
// (it already accounts for anything said earlier in the chat), drop the
// product cards and ask first. Not on the turn that submits the answers.
try {
  const piG = $('Prepare Input').first().json || {};
  const cmG = String(piG.chatInput || '');
  const answeredNow = !!(piG.action && piG.action.type === 'profile-answers');
  // Never on a cart turn ("add this routine to my cart" also says routine).
  const cartTurn = wantsVariant || wantsApproval || doCheckout || /\\b(add|cart|buy|order)\\b|কার্ট|অর্ডার/i.test(cmG);
  // Since 2026-11-01 (client review) staff ask BEFORE suggesting any skincare,
  // not only routines: live, "what moisturizer should I use" still got 5
  // product cards next to the questions. So whenever the model's own
  // META_PROFILE_ASK says skin type or age is missing, hold the products back.
  // Skincare only: makeup/hair/body/fragrance never needed skin type first
  // (live 2026-11-01 "lipstick dekhan" got the questions instead of lipsticks).
  // nonSkincare is computed with the safety checks above (same chatInput).
  // Safety examples (allergy, pregnancy, cystic/thin skin) never show products,
  // even if the model ignored the golden rule and produced cards.
  if (safetyMatched) {
    for (let k = blocks.length - 1; k >= 0; k--) {
      if (['product-grid', 'product-carousel', 'routine', 'comparison'].includes(blocks[k] && blocks[k].type)) blocks.splice(k, 1);
    }
  }
  // GUEST CONTACT GATE (2026-12-30): before suggesting ANY product a guest must
  // have a valid Name (min 3 chars) and 11-digit BD phone in CUSTOMER PROFILE.
  // If the model still emitted product cards (or asked via META_PROFILE_ASK, or
  // just submitted a form) while a required contact field is missing/invalid,
  // hold the products and show the form again for just the missing contact
  // fields. Cart actions and safety/no-product turns are exempt.
  try {
    const guestNeed = guestContact.guest && !guestContact.ready;
    const modelAskedContact = profileAsk.includes('name') || profileAsk.includes('phone');
    const hasProductBlocks = blocks.some((b) => b && ['product-grid', 'product-carousel', 'routine', 'comparison'].includes(b.type));
    if (guestNeed && !safetyMatched && !cartTurn && (hasProductBlocks || modelAskedContact || answeredNow)) {
      let removedContact = 0;
      for (let k = blocks.length - 1; k >= 0; k--) {
        if (['product-grid', 'product-carousel', 'routine', 'comparison'].includes(blocks[k] && blocks[k].type)) { blocks.splice(k, 1); removedContact++; }
      }
      if (!guestContact.nameOk && !profileAsk.includes('name')) profileAsk.push('name');
      if (!guestContact.phoneOk && !profileAsk.includes('phone')) profileAsk.push('phone');
      guestContactHold = true;
      if (removedContact || answeredNow) {
        const bnG = looksBengali(cmG);
        const badName = !guestContact.nameOk && !!guestContact.name;
        const badPhone = !guestContact.phoneOk && !!guestContact.phone;
        if (bnG) {
          if (badPhone && !badName) replyTxt = 'আপনার ফোন নম্বরটি সঠিক নয় — ১১ ডিজিটের বৈধ বাংলাদেশি মোবাইল নম্বর দিন (যেমন ০১৭XXXXXXXX)। ✨';
          else if (badName && !badPhone) replyTxt = 'আপনার নাম কমপক্ষে ৩ অক্ষরের হতে হবে। ✨';
          else replyTxt = 'সঠিক প্রোডাক্ট সাজেস্ট করার আগে আপনার নাম ও ফোন নম্বর (ইমেইল ঐচ্ছিক) জানা দরকার স্যার/ম্যাম। ✨';
        } else {
          if (badPhone && !badName) replyTxt = 'Please check your phone number — enter a valid 11-digit BD mobile number (e.g. 01XXXXXXXXX). ✨';
          else if (badName && !badPhone) replyTxt = 'Please enter your name (at least 3 characters). ✨';
          else replyTxt = 'Before I suggest a product, please share your name and phone number (email optional). ✨';
        }
      }
    }
  } catch {}
  const mustAskFirst = !nonSkincare && (profileAsk.includes('skin type') || profileAsk.includes('age'));
  if (!answeredNow && !cartTurn && mustAskFirst) {
    let removed = 0;
    for (let k = blocks.length - 1; k >= 0; k--) {
      if (['product-grid', 'product-carousel', 'routine', 'comparison'].includes(blocks[k] && blocks[k].type)) { blocks.splice(k, 1); removed++; }
    }
    const isRoutine = /routine|regimen|rutin|রুটিন/i.test(cmG);
    // keep the model's own wording when it already asked without showing products
    if ((removed || isRoutine) && !guestContactHold) {
      replyTxt = looksBengali(cmG)
        ? (isRoutine ? 'আপনার ত্বকের ধরন অনুযায়ী রুটিনটি সাজিয়ে দেব। ✨' : 'সঠিক প্রোডাক্ট সাজেস্ট করার আগে আপনার কয়েকটি তথ্য জানা দরকার স্যার/ম্যাম। ✨')
        : (isRoutine ? "I'll tailor the routine to your skin. ✨" : 'To suggest the right product, I need a few details about your skin first. ✨');
    }
  }
} catch {}
let wantsProfileAsk = false;
if ((profileAsk.length || guestContactHold) && !wantsVariant && !wantsApproval && !doCheckout) {
  try {
    const keyOf = { 'skin type': 'skin', age: 'age', concern: 'concern', budget: 'budget', name: 'name', phone: 'phone' };
    const wantedKeys = profileAsk.map((f) => keyOf[f]).filter(Boolean);
    // The four skin fields the orchestrator has always been able to request,
    // plus the guest contact rows (name/phone/email) added to the admin-editable
    // table. Any OTHER active row (e.g. allergy) is included too whenever the
    // form is shown, so adding a question in the n8n Data Table UI is all it
    // takes - no code change or redeploy. Already-answered fields are skipped.
    const BUILTIN_KEYS = ['skin', 'age', 'concern', 'budget'];
    const GUEST_KEYS = ['name', 'phone', 'email'];
    const contactFieldsActive = guestContact.guest && (!guestContact.ready || profileAsk.includes('name') || profileAsk.includes('phone'));
    const rows = $('Profile Questions Table').all().map((it) => it.json);
    const fields = rows
      .map((r) => ({
        key: String(r.field_key || '').trim(),
        label: String(r.label || '').trim(),
        type: String(r.field_type || 'select').trim() || 'select',
        options: String(r.options || '').split(',').map((o) => o.trim()).filter(Boolean),
      }))
      .filter((f) => f.key && f.label)
      .filter((f) => {
        if (f.key === 'name') return contactFieldsActive && !guestContact.nameOk;
        if (f.key === 'phone') return contactFieldsActive && !guestContact.phoneOk;
        if (f.key === 'email') return contactFieldsActive && guestContact.emailMissing;
        return !String(knownProfile[f.key] || '').trim();
      })
      .filter((f) => {
        if (GUEST_KEYS.includes(f.key)) return contactFieldsActive;
        return wantedKeys.includes(f.key) || !BUILTIN_KEYS.includes(f.key);
      })
      .map((f) => {
        const outF = { ...f };
        if (f.key === 'name') { outF.required = true; outF.placeholder = 'Your name'; }
        if (f.key === 'phone') { outF.required = true; outF.placeholder = '01XXXXXXXXX'; }
        if (f.key === 'email') { outF.required = false; outF.placeholder = 'you@example.com (optional)'; }
        return outF;
      });
    if (fields.length) {
      blocks.push({ type: 'profile-questions', fields, submitLabel: 'Continue' });
      wantsProfileAsk = true;
    }
  } catch {}
}
out.blocks = blocks;
// Deterministic price backstop for a requested size: the model sometimes
// answers "50ml er dam koto" with a description and never quotes the requested
// size's price (live 2026-12-07 catalog eval, Dr Althea 685). Use the emitted
// product card's own variant price and append it when absent.
try {
  const cmSize = String((($('Prepare Input').first().json || {}).chatInput) || '');
  const sm = cmSize.match(/(\d+(?:\.\d+)?)\s*(ml|m\\s*l|g|gm|gms|gram(?:s)?|oz|ounce(?:s)?|pc|pcs|piece(?:s)?)\\b/i);
  if (sm) {
    const want = (sm[1] + sm[2]).toLowerCase().replace(/\\s+/g, '');
    const grid = blocks.find((b) => b && (b.type === 'product-grid' || b.type === 'product-carousel'));
    const products = (grid && Array.isArray(grid.products)) ? grid.products : [];
    for (const p of products) {
      const vs = Array.isArray(p.variants) ? p.variants : [];
      const hit = vs.find((v) => String(v.name || '').toLowerCase().replace(/\\s+/g, '') === want);
      if (hit && Number(hit.price) > 0) {
        const amount = '\\u09f3' + Math.round(Number(hit.price)).toLocaleString('en-US');
        if (!replyTxt.includes(amount)) {
          const line = String(hit.name) + ' \\u2014 ' + amount;
          if (!replyTxt.includes(line)) replyTxt = replyTxt.trim() + '\\n' + line;
        }
        break;
      }
    }
  }
} catch {}
// Deterministic backstop for the same reason as stripRedundantProductLines below
// and the exhausted-iterations salvage elsewhere in this codebase: the prompt
// asks the model not to emit suggestions on a variant-picker/approval/checkout
// turn (the customer's immediate next step is already the block itself), but
// that is a prompt instruction, not a guarantee - never trust it alone. The
// widget's own chip precedence checks data.suggestions BEFORE it checks for
// these block types, so an un-caught suggestions array would bury the actual
// action under more pills.
const addressGender = knownProfile.gender || knownProfile.sex || turnGender;
out.suggestions = (wantsVariant || wantsApproval || doCheckout || wantsProfileAsk || safetyMatched || needsVariantPick) ? [] : suggestions.map((s) => neutralizeAddress(s, addressGender));
// Deterministic backstop for the profile-question rule (dev/prompts.js): the
// model is asked to end a general-recommendation reply with ONE combined
// question for whichever of skin type/concern/budget it names via
// META_PROFILE_ASK, but live-verified 2026-10-15 - "I need facewash"/"I need
// makeup" with no saved profile got a full, correct recommendation and NO
// follow-up question at all, even though nothing stops the model from
// reliably deciding the right fields are missing (that part worked every
// time tested). Build the actual question here from the structured marker
// instead of trusting the model's prose to include it - same pattern as
// META_SUGGESTIONS/META_PRODUCT_IDS elsewhere in this file. Skipped on
// variant-picker/approval/checkout turns (their own CTA already carries the
// turn) and when the reply already ends with a question mark (the model
// asked something itself - a second question right after would read oddly).
// "Already asks" = a question mark anywhere in the prose, or the prose names
// the skin-type field itself. Live 2026-10-29 the model asked "...and your
// budget? 😊" - the emoji after the "?" beat the old ends-with-"?" check, so
// the customer got the model's question, this appended one AND the form.
const proseOnly = replyTxt.replace(/META_[A-Z_]+:[^\\n]*\\n?/gi, '').replace(/\\[BLOCK[^\\]]*\\]/gi, '');
const proseAsks = /[?？]/.test(proseOnly) || /skin type|স্কিন টাইপ|ত্বকের ধরন/i.test(proseOnly);
if (profileAsk.length && !wantsVariant && !wantsApproval && !doCheckout && !proseAsks) {
  const joinFields = (arr, and) => (arr.length === 1 ? arr[0] : (arr.length === 2 ? arr[0] + and + arr[1] : arr.slice(0, -1).join(', ') + ',' + and + arr[arr.length - 1]));
  // Appending a hardcoded ENGLISH question onto an otherwise-Bengali reply was
  // its own live bug (2026-10-19, alongside the Banglish-answered-in-English
  // one the prompt fix above addresses) - detect Bengali the same cheap way
  // the currency-mojibake guard elsewhere in this file does (a script check on
  // what the model actually wrote), since after that prompt fix a Bengali- or
  // Banglish-asked turn always comes back in real Bengali script, never
  // Banglish itself - so this is a reliable signal, not a guess.
  // EXCLUDES \\u09F2-\\u09FB (rupee mark/sign and other currency symbols in the
  // Bengali block, incl. ৳ at \\u09F3) - verified live 2026-10-24: a 100%
  // English reply ("I need a good moisturizer") got a Bengali follow-up
  // question appended purely because a SUGGESTED NEXT STEPS chip mentioned a
  // ৳ price elsewhere in the same (not-yet-stripped) replyTxt this check
  // scans - every price-bearing English reply was at risk of this, not just
  // ones that actually contained Bengali words.
  // ...or when the CUSTOMER wrote Bengali/Banglish: live 2026-10-29 a reply
  // with no prose at all ("amar jonno ekta skincare routine banao") got the
  // English question because there was no Bengali script to detect.
  let custBn = false;
  try { custBn = looksBengali(String((($('Prepare Input').first().json || {}).chatInput) || '')); } catch {}
  if (custBn || /[\\u0980-\\u09F1\\u09FC-\\u09FF]/.test(replyTxt)) {
    const bnLabel = { 'skin type': '\u09b8\u09cd\u0995\u09bf\u09a8 \u099f\u09be\u0987\u09aa', age: '\u09ac\u09df\u09b8', concern: '\u0995\u09a8\u09b8\u09be\u09b0\u09cd\u09a8', budget: '\u09ac\u09be\u099c\u09c7\u099f', name: '\u09a8\u09be\u09ae', phone: '\u09ab\u09cb\u09a8 \u09a8\u09ae\u09cd\u09ac\u09b0' };
    const bnFields = profileAsk.map((f) => bnLabel[f] || f);
    replyTxt = replyTxt.trim() + '\\n\u0986\u09aa\u09a8\u09be\u09b0 ' + joinFields(bnFields, ' \u098f\u09ac\u0982 ') + ' \u0995\u09c0, \u09af\u09be\u09a4\u09c7 \u0986\u09ae\u09bf \u098f\u099f\u09bf \u0986\u09b0\u0993 \u09ad\u09be\u09b2\u09cb\u09ad\u09be\u09ac\u09c7 \u09ac\u09c7\u099b\u09c7 \u09a6\u09bf\u09a4\u09c7 \u09aa\u09be\u09b0\u09bf?';
  } else {
    replyTxt = replyTxt.trim() + '\\nWhat is your ' + joinFields(profileAsk, ' and ') + ', so I can narrow this down further for you?';
  }
}
// Deterministic backstop for support_specialist (AGENTS.md §2/§5): the
// orchestrator is asked to relay the specialist's text verbatim, including
// its policy/contact links, but live-verified 2026-10-26..28 it rephrases
// into another language and drops the links. Re-inject any URL the
// specialist actually emitted that is missing from the final reply.
try {
  const steps = $('AI Agent').first().json.intermediateSteps || [];
  const supportRan = steps.some((st) => String(st && st.action && st.action.tool || '') === 'support_specialist');
  if (supportRan) {
    const urls = new Set();
    for (const st of steps) {
      if (String(st && st.action && st.action.tool || '') !== 'support_specialist') continue;
      const o = st.observation;
      const s = typeof o === 'string' ? o : (o != null ? JSON.stringify(o) : '');
      for (const m of (s.match(/https?:\\/\\/[^\\s)"'\\\\<>]+/g) || [])) urls.add(m.replace(/[.,;:!?]+$/, ''));
    }
    for (const u of urls) {
      if (!replyTxt.includes(u)) replyTxt = replyTxt.trim() + '\\n' + u;
    }
  }
} catch {}
// Answer a leaked tool call deterministically (see the detection block near
// the top). The model wrote the call as text, so the specialist never ran;
// build a real answer here instead of showing the customer a canned apology.
// Covers order problems/tracking, product search, offers, cart and support.
// Deterministic delivery-charge lookup for the support fallback path (used when
// the model leaks a tool call / support did not run). Mirrors the delivery_charge
// tool: Dhaka City areas = 60, every other city = 100, live from the store API.
async function lookupDeliveryCharge(query) {
  try {
    const raw = String(query || '').trim();
    if (!raw) return null;
    const q = raw.toLowerCase().replace(/[^a-z0-9\\u0980-\\u09FF]+/g, ' ').replace(/\\s+/g, ' ').trim();
    const core = (s) => String(s || '').toLowerCase().replace(/\\s*\\([^)]*\\)\\s*/g, ' ').replace(/[^a-z0-9\\u0980-\\u09FF]+/g, ' ').replace(/\\b(area|district|city)\\b/g, ' ').replace(/\\s+/g, ' ').trim();
    const hit = (name) => {
      const c = core(name);
      const full = String(name || '').toLowerCase().replace(/[^a-z0-9\\u0980-\\u09FF]+/g, ' ').replace(/\\s+/g, ' ').trim();
      if (!c) return 0;
      if (q.indexOf(full) !== -1) return 1000 + full.length;
      if (q === c || q.indexOf(' ' + c + ' ') !== -1 || q.indexOf(c + ' ') === 0 || q.slice(-(c.length + 1)) === ' ' + c) return c.length;
      return 0;
    };
    const cj = await call(base + '/api/v3/cities');
    const cities = cj && Array.isArray(cj.data) ? cj.data : (Array.isArray(cj) ? cj : []);
    if (!cities.length) return null;
    const areasFor = async (id) => {
      const aj = await call(base + '/api/v3/areas-by-city/' + encodeURIComponent(id));
      return aj && Array.isArray(aj.data) ? aj.data : [];
    };
    const money = (n) => '৳' + Math.round(Number(n) || 0).toLocaleString('en-US');
    const insideCity = cities.find((c) => Number(c.id) === 708 || /^dhaka city$/i.test(String(c.name || '').trim())) || null;
    let insideRate = 60, outsideRate = 100;
    if (insideCity) { const a = await areasFor(insideCity.id); const cs = a.map((x) => Number(x.cost)).filter((n) => Number.isFinite(n) && n > 0); if (cs.length) insideRate = Math.min.apply(null, cs); }
    const otherCity = cities.find((c) => !insideCity || Number(c.id) !== Number(insideCity.id));
    if (otherCity) { const a = await areasFor(otherCity.id); const cs = a.map((x) => Number(x.cost)).filter((n) => Number.isFinite(n) && n > 0); if (cs.length) outsideRate = Math.max.apply(null, cs); }
    const uncertain = /\\b(not sure|unsure|don't know|dont know|maybe|might be|confused|no idea)\\b|jani na|ki na|নিশ্চিত না|জানি না|হতে পারে/i.test(raw);
    if (uncertain) return 'ঢাকার ভেতরে (Dhaka City) হলে ডেলিভারি চার্জ ' + money(insideRate) + ', বাইরে হলে ' + money(outsideRate) + '।';
    if (/outside|dhakar?\\s*bair|dhaka\\s*er?\\s*bair|\\bbaire\\b|বাইরে/i.test(raw)) return 'Outside Dhaka delivery charge is ' + money(outsideRate) + ' (2-4 business days).';
    const ranked = [];
    for (const c of cities) { const s = hit(c.name); if (s > 0) ranked.push({ c, s, core: core(c.name) }); }
    ranked.sort((a, b) => (b.s - a.s) || ((a.core === 'dhaka' ? 1 : 0) - (b.core === 'dhaka' ? 1 : 0)));
    if (ranked.length) {
      const w = ranked[0];
      const a = await areasFor(w.c.id);
      const cs = a.map((x) => Number(x.cost)).filter((n) => Number.isFinite(n) && n > 0);
      const isInside = Number(w.c.id) === 708 || w.core === 'dhaka';
      const cost = cs.length ? (isInside ? Math.min.apply(null, cs) : Math.max.apply(null, cs)) : (isInside ? insideRate : outsideRate);
      return String(w.c.name) + ' is ' + (isInside ? 'inside Dhaka City' : 'outside Dhaka City') + ' — delivery charge ' + money(cost) + ' (' + (isInside ? '1-2' : '2-4') + ' business days).';
    }
    if (insideCity) {
      const a = await areasFor(insideCity.id);
      for (const x of a) {
        const s = hit(x && x.name);
        if (s > 0) return String(x.name) + ' is inside Dhaka City — delivery charge ' + money(Number(x.cost) || insideRate) + ' (1-2 business days).';
      }
    }
    if (/inside\\s+(?:dhaka|city)|within\\s+dah?ka|dhaka\\s*city|ভিতরে|ঢাকায়/i.test(raw)) return 'Inside Dhaka City delivery charge is ' + money(insideRate) + ' (1-2 business days).';
    return null;
  } catch (e) { return null; }
}
let supportIntentGuard = false;
let orderProblemGuard = false;
try {
  const cm0 = String((($('Prepare Input').first().json || {}).chatInput) || '');
  const steps0 = $('AI Agent').first().json.intermediateSteps || [];
  const supportRan0 = steps0.some((st) => String(st && st.action && st.action.tool || '') === 'support_specialist');
  const offersRan0 = steps0.some((st) => String(st && st.action && st.action.tool || '') === 'get_current_offers');
  const supportIntent0 = /authentic|genuine|fake|original|return|refund|exchange|deliver|shipping|ship|payment|cod|cash|cancel|warrant|contact|phone|email|address|hotline|নম্বর|যোগাযোগ|ফোন|ইমেইল|ঠিকানা|হটলাইন|অথেন্টিক|আসল|নকল|খাঁটি|রিটার্ন|ফেরত|বদল|ডেলিভারি|শিপিং|কবে|পেমেন্ট|ক্যাশ|ক্যান্সেল|বাতিল|ওয়ারেন্টি|গ্যারান্টি|কথা/i.test(cm0);
  const authIntent0 = /authentic|genuine|fake|asol|ashol|nokol|nakol|importer sticker|অথেন্টিক|আসল|নকল|খাঁটি|ইমপোর্টার/i.test(cm0);
  const dermaIntent0 = /dermatolog|doctor|appointment|consultation|skin consult|ডার্মাটোলজ|ডাক্তার|অ্যাপয়েন্ট|পরামর্শ/i.test(cm0);
  // When the staff notebook matched this message, the model already answered
  // from staff examples — the canned texts below are older and contradict
  // them (e.g. "call us about the importer sticker" vs staff's "every product
  // has one"), so they must not replace a notebook-guided reply.
  let notebookHit0 = false;
  try { notebookHit0 = (($('Apply Notebook').first().json || {}).notebookMatches || []).length > 0; } catch {}
  supportIntentGuard = (!leakedTool && !notebookHit0 && !supportRan0 && (authIntent0 || dermaIntent0 || (offersRan0 && supportIntent0)));
  // A reported order problem with no order code in the customer's own message:
  // if the specialist did not actually find an order, answer deterministically
  // (where to find the code + contact) instead of a bare "provide your code".
  const orderCtx0 = /order|parcel|delivery|delivered|item|product|অর্ডার|পার্সেল|প্রোডাক্ট|ডেলিভারি|পণ্য/i.test(cm0);
  const orderIssue0 = /missing|wrong|damaged|broken|not received|did not receive|problem|issue|মিসিং|পাইনি|ভাঙা|ভুল|সমস্যা|পাচ্ছি|প্রোডাক্ট নিয়েছেন/i.test(cm0);
  const orderProblem0 = orderCtx0 && orderIssue0;
  const hasCode0 = /\\b(?=[A-Za-z0-9]*\\d)[A-Za-z0-9]{8,}\\b/.test(cm0);
  const orderFound0 = steps0.some((st) => {
    if (String(st && st.action && st.action.tool || '') !== 'order_management') return false;
    const o = st.observation;
    const s = typeof o === 'string' ? o : (o != null ? JSON.stringify(o) : '');
    return /"has_order"\\s*:\\s*true/i.test(s) || /META_ORDER_JSON/i.test(s);
  });
  orderProblemGuard = (!leakedTool && !notebookHit0 && orderProblem0 && !hasCode0 && !orderFound0);
} catch {}
if (leakedTool || supportIntentGuard || orderProblemGuard) {
  let custMsg = '';
  try { custMsg = String((($('Prepare Input').first().json || {}).chatInput) || ''); } catch {}
  const bn = looksBengali(custMsg);
  let ans = '';
  try {
    const q = (leakedInput + ' ' + custMsg).toLowerCase();
    let settings = null;
    try {
      settings = await call(base + '/api/v3/business-settings?q=flat_rate_shipping_cost,shipping_type,contact_phone,contact_email,contact_address');
    } catch {}
    const sm = {};
    if (settings && Array.isArray(settings.data)) {
      for (const r of settings.data) { if (r && r.type && r.value != null && r.value !== '') sm[r.type] = r.value; }
    }
    const phone = sm.contact_phone || '+8801775-423477';
    const email = sm.contact_email || 'info@perfectobd.com';
    const address = sm.contact_address || 'Perfecto, Shop No: 14, 2nd Floor, Rankin Square Market, 32 Rankin St, Dhaka 1203';
    const off = sm.flat_rate_shipping_cost && String(sm.flat_rate_shipping_cost) !== '0' ? sm.flat_rate_shipping_cost : null;
    const web = 'https://perfectobd.com';
    const dCharge = await lookupDeliveryCharge(q);
    if (supportIntentGuard || leakedTool === 'support_specialist') {
      if (/dermatolog|doctor|appointment|consultation|skin consult|ডার্মাটোলজ|ডাক্তার|অ্যাপয়েন্ট|পরামর্শ/.test(q)) {
        ans = bn
          ? 'পারফেক্টো বিডি-তে ডার্মাটোলজিস্ট সাপোর্ট রয়েছে — সার্টিফাইড ডাক্তাররা আপনার ত্বকের সমস্যা নিয়ে পরামর্শ দিতে পারবেন। অ্যাপয়েন্টমেন্ট বুক করুন এখানে: ' + web + '/doctors\\nসাহায্যের জন্য যোগাযোগ করুন: ' + phone + ' (সকাল ১০টা - রাত ৮টা) / ' + email
          : 'Perfecto BD offers Dermatologist Support - certified doctors can advise on your skin concern. Book an appointment here: ' + web + '/doctors\\nFor help booking, contact us at ' + phone + ' (10am-8pm) or ' + email + '.';
      } else if (/tiktok|instagram|facebook|youtube|social media|সোশ্যাল/.test(q)) {
        ans = 'TikTok: https://tiktok.com/@perfectobd1\\nInstagram: https://www.instagram.com/perfectobd1\\nYouTube: https://www.youtube.com/@perfectobd\\nFacebook: https://www.facebook.com/perfectobd1';
      } else if (/contact|phone|email|address|hotline|human|speak|talk|নম্বর|যোগাযোগ|ফোন|ইমেইল|ঠিকানা|হটলাইন|কথা/.test(q)) {
        ans = bn
          ? 'আপনি আমাদের সাথে এই নম্বরে যোগাযোগ করতে পারেন: ' + phone + '\\nইমেইল: ' + email + '\\nঠিকানা: ' + address + '\\nযোগাযোগের অন্যান্য উপায়: ' + web + '/pages/contact-us'
          : 'You can reach us at ' + phone + ' or ' + email + '.\\nAddress: ' + address + '\\nMore ways to contact us: ' + web + '/pages/contact-us';
      } else if (/sticker|importer|import|স্টিকার|ইমপোর্টার|ইম্পোর্টার/.test(q)) {
        // Business decision 2026-10-29 (SUPPORT_POLICIES IMPORTER STICKER):
        // lead with the authenticity reassurance the customer is really after,
        // promise nothing per product, and give the phone for a specific one.
        // No "our policy has no information", no FAQ link.
        ans = bn
          ? 'আমাদের সব প্রোডাক্ট ১০০% অরিজিনাল, অফিশিয়াল ব্র্যান্ড ও অনুমোদিত সোর্স থেকে আনা। কোনো নির্দিষ্ট প্রোডাক্টের ইম্পোর্টার স্টিকার সম্পর্কে জানতে আমাদের কল করুন: ' + phone
          : 'All our products are 100% original, sourced from official brands and authorized sources. To check the importer sticker on a specific product, call us at ' + phone + '.';
      } else if (/label|seal|batch|expiry|expire|mfg|লেবেল|মেয়াদ/.test(q)) {
        // Batch/expiry details are NOT in the policy list, so never claim
        // either way - point to support for the specific product.
        ans = bn
          ? 'নির্দিষ্ট প্রোডাক্টের ব্যাচ বা মেয়াদের তথ্য এই মুহূর্তে আমার কাছে নেই। পারফেক্টো বিডি-র সব প্রোডাক্ট ১০০% আসল এবং অফিশিয়াল ব্র্যান্ড থেকে সংগৃহীত। বিস্তারিত জানতে যোগাযোগ করুন:\\nফোন: ' + phone + '\\nইমেইল: ' + email
          : 'I don\\'t have batch or expiry details for a specific product right now. All Perfecto BD products are 100% authentic and sourced from official brands. For details, contact us:\\nPhone: ' + phone + '\\nEmail: ' + email;
      } else if (/authentic|genuine|fake|original|real|duplicate|copy|asol|ashol|nokol|nakol|অথেন্টিক|আসল|নকল|খাঁটি/.test(q)) {
        // "Do you sell FAKE products?" must not be answered "Yes - ..." (live
        // 2026-10-29) - say "No" to the fake question, and never lead with a
        // bare yes/no for the positive one.
        const askedFake = /fake|duplicate|copy|nokol|nakol|নকল/.test(q);
        ans = bn
          ? (askedFake ? 'না, পারফেক্টো বিডি কোনো নকল প্রোডাক্ট বিক্রি করে না। ' : '') + 'পারফেক্টো বিডি-র সব প্রোডাক্ট ১০০% আসল এবং অফিশিয়াল ব্র্যান্ড থেকে সংগৃহীত। বিস্তারিত: ' + web + '/pages/about-us'
          : (askedFake ? 'No - Perfecto BD never sells fake products. ' : '') + 'All Perfecto BD products are 100% authentic and sourced from official brands. Learn more: ' + web + '/pages/about-us';
      } else if (/return|refund|exchange|রিটার্ন|ফেরত|বদল/.test(q)) {
        ans = bn
          ? 'কোনো প্রোডাক্ট মিসিং বা ভুল হলে ডেলিভারি ম্যান সামনে থাকা অবস্থায় আমাদের সাথে যোগাযোগ করুন (' + phone + ')। ড্যামেজ বা ডিফেক্টিভ হলে প্রোডাক্টটি ইনটেক্ট রেখে ছবি আমাদের ইনবক্সে দিন। সিল খোলা, ব্যবহার করা বা স্যুট না করা প্রোডাক্টে এক্সচেঞ্জ বা রিফান্ডের সুযোগ নেই।'
          : 'If an item is missing or wrong, contact us while the delivery man is still there (' + phone + '). If it is damaged or defective, keep it intact and send us photos in our inbox. Opened, used or not-suited products cannot be exchanged or refunded.';
      } else if (/free ship|free deliver|ফ্রি|ফ্রী|মুফত/.test(q)) {
        ans = bn
          ? 'বর্তমান অফার অনুযায়ী ৳১,২০০-এর বেশি অর্ডারে ফ্রি শিপিং প্রযোজ্য। বিস্তারিত: ' + web + '/pages/shipping-delivery'
          : 'Free shipping applies on orders over ৳1,200 as part of our current promotion. Details: ' + web + '/pages/shipping-delivery';
      } else if (/deliver|shipping|ship|ডেলিভারি|শিপিং/.test(q) && (/cost|charge|fee|koto|কত|খরচ|চার্জ/.test(q) || dCharge)) {
        ans = dCharge
          ? dCharge + ' বিস্তারিত: ' + web + '/pages/shipping-delivery'
          : (bn
            ? 'ঢাকার ভেতরে (Dhaka City) হলে ডেলিভারি চার্জ ৬০ টাকা, ঢাকার বাইরে হলে ১০০ টাকা। স্ট্যান্ডার্ড ডেলিভারি ২-৪ কার্যদিবস (ঢাকায় ১-২ দিন)। বিস্তারিত: ' + web + '/pages/shipping-delivery'
            : 'Delivery charge is ৳60 inside Dhaka City and ৳100 outside Dhaka. If your area is inside Dhaka City, it is ৳60; otherwise ৳100. Standard delivery takes 2-4 business days (1-2 days in Dhaka). Details: ' + web + '/pages/shipping-delivery');
      } else if (/deliver|shipping|ship|ডেলিভারি|শিপিং|কবে/.test(q)) {
        ans = bn
          ? 'স্ট্যান্ডার্ড ডেলিভারি সারা বাংলাদেশে ২-৪ কার্যদিবস, ঢাকায় ১-২ দিন। বিস্তারিত: ' + web + '/pages/shipping-delivery'
          : 'Standard delivery takes 2-4 business days across Bangladesh, and 1-2 days within Dhaka. Details: ' + web + '/pages/shipping-delivery';
      } else if (/payment|cod|cash|পেমেন্ট|ক্যাশ/.test(q)) {
        ans = bn
          ? 'ক্যাশ অন ডেলিভারি (COD) সুবিধা রয়েছে; ডিজিটাল পেমেন্ট অপশন চেকআউটে দেখতে পাবেন।'
          : 'Cash on delivery (COD) is available, and digital payment options are shown at checkout.';
      } else if (/cancel|ক্যান্সেল|বাতিল/.test(q)) {
        ans = bn
          ? 'অর্ডার দেওয়ার ১ ঘণ্টার মধ্যে বাতিল করা যায়। এরপর সহায়তার জন্য যোগাযোগ করুন: ' + phone
          : 'Orders can be cancelled within 1 hour of placing them. After that, please contact support at ' + phone + '.';
      } else if (/warrant|ওয়ারেন্টি|গ্যারান্টি/.test(q)) {
        ans = bn
          ? 'প্রযোজ্য ক্ষেত্রে প্রোডাক্ট ব্র্যান্ডের ওয়ারেন্টি দ্বারা কভার করা হয়।'
          : 'Products are covered by the brand warranty where applicable.';
      } else {
        ans = bn
          ? 'আমি স্টোর পলিসি, রিটার্ন, ডেলিভারি, পেমেন্ট ও যোগাযোগ নিয়ে সাহায্য করতে পারি। সাধারণ প্রশ্নোত্তর: ' + web + '/pages/faq'
          : 'I can help with store policies, returns, delivery, payments, and contact info. See our FAQ: ' + web + '/pages/faq';
      }
    } else if (orderProblemGuard || leakedTool === 'order_management') {
      const problem = /missing|wrong|damaged|broken|not received|did not|problem|issue|পার্সেল|পাচ্ছি|পাইনি|মিসিং|ভাঙা|ভুল|সমস্যা|প্রোডাক্ট নিয়েছেন/i.test(q);
      if (problem) {
        ans = bn
          ? 'দুঃখিত যে আপনার অর্ডারে সমস্যা হয়েছে। আপনার অর্ডার কোডটি অর্ডার করার সময় পাঠানো এসএমএস বা ইমেইলে, অথবা আপনার অ্যাকাউন্টের অর্ডার হিস্ট্রিতে দেখতে পাবেন।\\nকোডটি পাওয়ার পর আমাদের সাথে যোগাযোগ করুন:\\nফোন: ' + phone + '\\nইমেইল: ' + email
          : 'Sorry to hear something went wrong with your order. You can find your order code in the SMS or email sent after you placed the order, or in your order history in your account.\\nOnce you have it, contact us:\\nPhone: ' + phone + '\\nEmail: ' + email;
      } else {
        ans = bn
          ? 'আপনার অর্ডার কোডটি অর্ডার করার সময় পাঠানো এসএমএস বা ইমেইলে, অথবা আপনার অ্যাকাউন্টের অর্ডার হিস্ট্রিতে দেখতে পাবেন।\\nনা পেলে আমাদের সাথে যোগাযোগ করুন:\\nফোন: ' + phone
          : 'You can find your order code in the SMS or email sent after you placed the order, or in your order history in your account.\\nIf you cannot find it, contact us at ' + phone + '.';
      }
    } else if (leakedTool === 'product_discovery') {
      ans = bn
        ? 'দুঃখিত, এখন সার্চটি সম্পন্ন করা গেল না। অনুগ্রহ করে প্রোডাক্টের নাম বা আপনি কী খুঁজছেন বলুন।'
        : 'Sorry, I could not run that search just now. Could you tell me the product name or what you are looking for?';
    } else if (leakedTool === 'get_current_offers') {
      ans = bn
        ? 'দুঃখিত, এখন অফারগুলো লোড করা গেল না। একটু পরে আবার চেষ্টা করুন।'
        : 'Sorry, I could not load the offers just now. Please try again in a moment.';
    } else if (leakedTool === 'cart_specialist' || leakedTool === 'cart-add') {
      ans = bn
        ? 'দুঃখিত, এখন কার্ট আপডেট করা গেল না। একটু পরে আবার চেষ্টা করুন।'
        : 'Sorry, I could not update the cart just now. Please try again in a moment.';
    } else {
      ans = bn
        ? 'দুঃখিত, আমি এখনই এটি সম্পন্ন করতে পারলাম না। একটু পরে আবার চেষ্টা করুন।'
        : 'Sorry, I could not complete that just now. Please try again in a moment.';
    }
  } catch (e) {
    ans = bn
      ? 'দুঃখিত, আমি এখনই এটি সম্পন্ন করতে পারলাম না। আমাদের সাথে যোগাযোগ করুন: +8801775-423477'
      : 'Sorry, I could not complete that just now. You can reach us at +8801775-423477 or info@perfectobd.com.';
  }
  replyTxt = ans;
  // Any override replaces whatever reply/cards the orchestrator produced.
  out.blocks = [];
  out.suggestions = (orderProblemGuard || leakedTool === 'order_management')
    ? (bn ? ['আমার অর্ডার ট্র্যাক করুন', 'সাপোর্টে যোগাযোগ করুন'] : ['Track my order', 'Contact support'])
    : [];
}
const replyClean = neutralizeAddress(
  normalizeCurrency(plainText(stripFooter(replyTxt))).replace(/[\u03b1\u00ba\u2502]{2,3}/g, '\u09f3').slice(0, 8000),
  addressGender,
);
out.reply = replyClean;
// Customer contact echoed for API/n8n-MCP readers (AI Ops also reads the
// Save Customer Data Table and the Prepare Input execution data).
try {
  const ci = $('Prepare Input').first().json || {};
  if (ci.customer) out.customer = ci.customer;
  if (ci.customer_name != null) out.customer_name = ci.customer_name;
  if (ci.customer_phone != null) out.customer_phone = ci.customer_phone;
  if (ci.customer_email != null) out.customer_email = ci.customer_email;
} catch {}
// messages left today under the daily limit (null = no limit / not counted)
try { const a = $('Apply Notebook').first().json; if (typeof a.remaining === 'number') out.remaining = a.remaining; } catch {}
// token_usage stays null on this n8n version and that is not fixable in-workflow:
// the Agent node's output is {output, intermediateSteps} (it never emits
// tokenUsage), and n8n's data proxy cannot reach the ai_languageModel sub-node
// where the per-call usage actually lives — every accessor ($('OpenAI Chat Model'),
// $node[...], .all()/.first()) throws "No data found from main input".
// The real per-turn cost is read out-of-band from n8n's Postgres runData by
// dev/prod-bench.mjs (orchestrator + child specialist executions). See README.
let usage = null;
try { usage = $('AI Agent').first().json.tokenUsage; } catch {}
if (usage) out.token_usage = { promptTokens: usage.promptTokens || 0, completionTokens: usage.completionTokens || 0, totalTokens: usage.totalTokens || 0 };
return [{ json: out }];
`;

// ---------------------------------------------------------------------------
// Assemble workflow
// ---------------------------------------------------------------------------
function modelNode(x, y) {
  return node({ ...modelNodeFields(), position: pos(x, y) });
}

const nodes = [];
const connections = {};

nodes.push(
  node({
    // responseNode (not lastNode): a missing user_id must come back as a real
    // HTTP 400 with the documented error body, not whatever the last node that
    // happened to run produced. lastNode mode has no per-execution status code,
    // so the "clean 400" Prepare Input already builds as DATA never reached the
    // client as one — the malformed item just flowed into AI Agent, which has no
    // chatInput to work with, and crashed into an opaque 500 "Error in workflow"
    // instead (verified live 2026-10-13, see dev/eval-harness.mjs "contract" group).
    // authentication: 'jwtAuth' gates this public endpoint behind a static
    // shared-secret bearer token (see WEBHOOK_JWT_CRED above). Every caller
    // (widget, eval-harness, any other integration) must send
    // Authorization: Bearer <token> or n8n rejects the request before it ever
    // reaches Prepare Input - see WIDGET-CONTRACT.md for the caller-side change.
    parameters: { httpMethod: 'POST', path: 'spike/agent-chat', responseMode: 'responseNode', authentication: 'jwtAuth', options: {} },
    name: 'Webhook',
    type: 'n8n-nodes-base.webhook',
    typeVersion: 2,
    position: pos(0, 0),
    webhookId: WEBHOOK_ID,
    credentials: { jwtAuth: WEBHOOK_JWT_CRED },
  }),
);
nodes.push(
  node({
    // Server-side "allergy cleared" memory: the browser profile keeps sending
    // an old profile-form allergy answer even after the customer corrects it in
    // chat ("no allergy"/"amr allergy nai"), so the last cleared/confirmed state
    // is read here before Prepare Input builds the profile.
    parameters: {
      resource: 'row',
      operation: 'get',
      dataTableId: { __rl: true, mode: 'name', value: 'chat_customers', cachedResultName: 'chat_customers' },
      filters: { conditions: [{ keyName: 'user_id', condition: 'eq', keyValue: "={{ ($json.body || {}).user_id || ($json.body || {}).userId || '' }}" }] },
      returnAll: true,
    },
    name: 'Load Customer',
    type: 'n8n-nodes-base.dataTable',
    typeVersion: 1.1,
    position: pos(110, 0),
    onError: 'continueRegularOutput',
    alwaysOutputData: true,
  }),
);
nodes.push(
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: PREPARE_CODE },
    name: 'Prepare Input',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(240, 0),
  }),
);
nodes.push(
  node({
    // True branch = Prepare Input's { error, status } shape (missing user_id) —
    // respond 400 immediately and never reach AI Agent/PG Memory, which have
    // nothing to work with and were what actually threw the 500 before this.
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 3 },
        combinator: 'and',
        conditions: [
          {
            id: 'user-id-missing',
            leftValue: "={{ $json.error || '' }}",
            rightValue: 'user_id is required',
            operator: { type: 'string', operation: 'equals' },
          },
        ],
      },
      options: {},
    },
    name: 'User ID Present?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2.3,
    position: pos(340, 0),
  }),
);
nodes.push(
  node({
    parameters: {
      respondWith: 'json',
      responseBody: '={{ $json }}',
      options: { responseCode: 400 },
    },
    name: 'Respond 400',
    type: 'n8n-nodes-base.respondToWebhook',
    typeVersion: 1.4,
    position: pos(460, 200),
  }),
);
nodes.push(
  node({
    parameters: {
      respondWith: 'json',
      responseBody: '={{ $json }}',
      options: {},
    },
    name: 'Respond Success',
    type: 'n8n-nodes-base.respondToWebhook',
    typeVersion: 1.4,
    position: pos(940, 0),
  }),
);
// Staff notebook + daily limit. notebook-tools returns the guidance block
// (golden rules + most similar staff examples) and the limit decision; it
// fails open (onError continue) so a notebook problem never blocks a reply.
nodes.push(
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: NOTEBOOK_REQUEST_CODE },
    name: 'Notebook Request',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(400, -620),
  }),
);
nodes.push(
  node({
    parameters: {
      source: 'database',
      workflowId: { __rl: true, mode: 'id', value: NOTEBOOK_TOOLS_ID },
      mode: 'once',
      options: { waitForSubWorkflow: true },
    },
    name: 'Notebook Check',
    type: 'n8n-nodes-base.executeWorkflow',
    typeVersion: 1.2,
    position: pos(560, -620),
    onError: 'continueRegularOutput',
    alwaysOutputData: true,
  }),
);
nodes.push(
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: APPLY_NOTEBOOK_CODE },
    name: 'Apply Notebook',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(720, -620),
  }),
);
nodes.push(
  node({
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 3 },
        combinator: 'and',
        conditions: [{ id: 'limited', leftValue: '={{ $json.limited === true }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
      },
      options: {},
    },
    name: 'Over Daily Limit?',
    type: 'n8n-nodes-base.if',
    typeVersion: 2.3,
    position: pos(880, -620),
  }),
);
nodes.push(
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: LIMIT_REPLY_CODE },
    name: 'Limit Reply',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(1040, -760),
  }),
);
nodes.push(
  node({
    parameters: {
      promptType: 'define',
      text: '={{ $json.chatInput }}',
      // Cap orchestrator round-trips. The default (10) let a single "add random
      // products" turn spend 8 LLM calls chasing out-of-stock items.
      options: { systemMessage: '={{ $json.systemPrompt }}', returnIntermediateSteps: true, maxIterations: 8 },
    },
    name: 'AI Agent',
    type: '@n8n/n8n-nodes-langchain.agent',
    typeVersion: 2,
    position: pos(460, 0),
  }),
);
nodes.push(
  node({
    // Admin-editable source of the profile-questions block's field definitions
    // (label/type/options per field — see RESPONSE_CODE below) — deliberately
    // an n8n Data Table, not a hardcoded list in this file, so a non-developer
    // can add/remove/reword a question (or add a new profile field entirely)
    // from n8n's own Data Tables UI without a code change or redeploy. Runs in
    // parallel with AI Agent (not gating it) and is read by name, never a
    // baked-in id — same "resolve by name on whatever instance this is" rule
    // as every credential/sub-workflow reference elsewhere in this file (see
    // AGENTS.md §2 on why a copied literal id breaks across instances).
    // onError: a missing/misconfigured table must NEVER take down the whole
    // chat turn — RESPONSE_CODE already falls back to a plain-text question
    // when this comes back empty, so continuing past a node error here just
    // means "no form block this turn", not a broken reply.
    parameters: {
      resource: 'row',
      operation: 'get',
      dataTableId: { __rl: true, mode: 'name', value: 'profile_questions', cachedResultName: 'profile_questions' },
      filters: { conditions: [{ keyName: 'active', condition: 'eq', keyValue: true }] },
      returnAll: true,
      orderBy: true,
      orderByColumn: 'sort_order',
      orderByDirection: 'ASC',
    },
    name: 'Profile Questions Table',
    type: 'n8n-nodes-base.dataTable',
    typeVersion: 1.1,
    position: pos(460, 200),
    onError: 'continueRegularOutput',
  }),
);
nodes.push(modelNode(460, -200));

nodes.push(
  node({
    parameters: {
      sessionIdType: 'customKey',
      sessionKey: '={{ $json.sessionId }}',
      tableName: 'chat_memory_fastmart',
      contextWindowLength: 14,
    },
    name: 'PG Memory',
    type: '@n8n/n8n-nodes-langchain.memoryPostgresChat',
    typeVersion: 1.4,
    position: pos(460, -420),
    credentials: { postgres: PG_CRED },
  }),
);

let ty = 200;
// Cart-add (direct on orchestrator)
const cartAddNode = node({
  parameters: CART_ADD_TOOL.params,
  name: CART_ADD_TOOL.name,
  type: 'n8n-nodes-base.httpRequestTool',
  typeVersion: 4.2,
  position: pos(760, ty),
});
nodes.push(cartAddNode);
connections[cartAddNode.name] = { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] };
ty += 160;

// Specialist tools
for (const t of SPECIALIST_TOOLS) {
  const tn = node({
    parameters: t.params,
    name: t.name,
    type: t.params.workflowId ? '@n8n/n8n-nodes-langchain.toolWorkflow' : 'n8n-nodes-base.httpRequestTool',
    typeVersion: t.params.workflowId ? 2.1 : 4.2,
    position: pos(760, ty),
  });
  nodes.push(tn);
  connections[tn.name] = { ai_tool: [[{ node: 'AI Agent', type: 'ai_tool', index: 0 }]] };
  ty += 160;
}

nodes.push(
  node({
    parameters: { language: 'javaScript', jsCode: RESPONSE_CODE, mode: 'runOnceForAllItems' },
    name: 'Response',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(760, 0),
  }),
);
// Waits for BOTH parallel branches (AI Agent + Profile Questions Table,
// triggered together off "User ID Present?") before Response ever runs, then
// passes AI Agent's item through unchanged. Needed because a plain second
// connection straight into Response's own input does NOT make n8n wait and
// merge - verified live 2026-10-24: with Profile Questions Table wired
// directly into Response, Response (and the webhook response after it) fired
// TWICE, once as soon as EACH branch completed. The first firing (racing
// ahead of the slower table read) is what the webhook actually responds
// with - "Respond to Webhook" can only answer once, so the second, complete
// run (with the profile-questions block) was computed but never reached the
// customer. chooseBranch/waitForAll is the node built specifically to wait
// for every input before releasing exactly one set of items downstream.
nodes.push(
  node({
    parameters: { mode: 'chooseBranch', numberInputs: 2, chooseBranchMode: 'waitForAll', output: 'specifiedInput', useDataOfInput: '1' },
    name: 'Wait For Profile Questions',
    type: 'n8n-nodes-base.merge',
    typeVersion: 3.2,
    position: pos(610, 0),
  }),
);

// Every guest/customer contact upserted for AI Ops / n8n Data Tables API.
// Runs in parallel with the main flow (errors never affect the reply) and
// is skipped only if chat_customers doesn't exist yet on the instance.
nodes.push(
  node({
    parameters: {
      resource: 'row',
      operation: 'upsert',
      dataTableId: { __rl: true, mode: 'name', value: 'chat_customers', cachedResultName: 'chat_customers' },
      matchType: 'allConditions',
      filters: { conditions: [{ keyName: 'user_id', condition: 'eq', keyValue: '={{ $json.userId }}' }] },
      columns: {
        mappingMode: 'defineBelow',
        value: {
          user_id: '={{ $json.userId }}',
          name: '={{ $json.customer.name }}',
          phone: '={{ $json.customer.phone }}',
          email: '={{ $json.customer.email }}',
          skin: '={{ $json.customer.skin }}',
          age: '={{ $json.customer.age }}',
          concern: '={{ $json.customer.concern }}',
          budget: '={{ $json.customer.budget }}',
          gender: '={{ $json.customer.gender }}',
          allergy: '={{ $json.allergy }}',
          is_guest: '={{ $json.customer.is_guest }}',
          contact_ready: '={{ $json.customer.contact_ready }}',
          last_conversation_id: '={{ $json.conversationId }}',
          last_question: '={{ $json.chatInput }}',
          last_seen: '={{ $now.toISO() }}',
        },
        schema: [
          { id: 'user_id', displayName: 'user_id', required: true, defaultMatch: true, display: true, type: 'string', canBeUsedToMatch: true },
          { id: 'name', displayName: 'name', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'phone', displayName: 'phone', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'email', displayName: 'email', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'skin', displayName: 'skin', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'age', displayName: 'age', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'concern', displayName: 'concern', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'budget', displayName: 'budget', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'gender', displayName: 'gender', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'allergy', displayName: 'allergy', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'is_guest', displayName: 'is_guest', required: false, defaultMatch: false, display: true, type: 'boolean', canBeUsedToMatch: false },
          { id: 'contact_ready', displayName: 'contact_ready', required: false, defaultMatch: false, display: true, type: 'boolean', canBeUsedToMatch: false },
          { id: 'last_conversation_id', displayName: 'last_conversation_id', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'last_question', displayName: 'last_question', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
          { id: 'last_seen', displayName: 'last_seen', required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false },
        ],
      },
      options: {},
    },
    name: 'Save Customer',
    type: 'n8n-nodes-base.dataTable',
    typeVersion: 1.1,
    position: pos(1040, -620),
    onError: 'continueRegularOutput',
    alwaysOutputData: true,
  }),
);

connections['Webhook'] = { main: [[{ node: 'Load Customer', type: 'main', index: 0 }]] };
connections['Load Customer'] = { main: [[{ node: 'Prepare Input', type: 'main', index: 0 }]] };
connections['Prepare Input'] = { main: [[{ node: 'User ID Present?', type: 'main', index: 0 }]] };
// If output 0 = true (error present) -> Respond 400; output 1 = false (normal) -> AI Agent.
connections['User ID Present?'] = { main: [[{ node: 'Respond 400', type: 'main', index: 0 }], [{ node: 'Notebook Request', type: 'main', index: 0 }]] };
connections['Notebook Request'] = { main: [[{ node: 'Notebook Check', type: 'main', index: 0 }]] };
connections['Notebook Check'] = { main: [[{ node: 'Apply Notebook', type: 'main', index: 0 }]] };
connections['Apply Notebook'] = { main: [[{ node: 'Over Daily Limit?', type: 'main', index: 0 }, { node: 'Save Customer', type: 'main', index: 0 }]] };
// true -> polite limit reply (no LLM call); false -> the normal turn
connections['Over Daily Limit?'] = { main: [[{ node: 'Limit Reply', type: 'main', index: 0 }], [{ node: 'AI Agent', type: 'main', index: 0 }, { node: 'Profile Questions Table', type: 'main', index: 0 }]] };
connections['Limit Reply'] = { main: [[{ node: 'Respond Success', type: 'main', index: 0 }]] };
connections[MODEL_NODE.nodeName] = { ai_languageModel: [[{ node: 'AI Agent', type: 'ai_languageModel', index: 0 }]] };
connections['PG Memory'] = { ai_memory: [[{ node: 'AI Agent', type: 'ai_memory', index: 0 }]] };
connections['AI Agent'] = { main: [[{ node: 'Wait For Profile Questions', type: 'main', index: 0 }]] };
connections['Profile Questions Table'] = { main: [[{ node: 'Wait For Profile Questions', type: 'main', index: 1 }]] };
connections['Wait For Profile Questions'] = { main: [[{ node: 'Response', type: 'main', index: 0 }]] };
connections['Response'] = { main: [[{ node: 'Respond Success', type: 'main', index: 0 }]] };

const wf = {
  name: 'agent-chat (prod webhook)',
  nodes,
  connections,
  settings: { executionOrder: 'v1' },
};
fs.writeFileSync(`${OUT}/agentChat.json`, JSON.stringify(wf, null, 2));
console.log('built agentChat.json');
console.log('model:', MODEL_NODE.provider, '->', MODEL_NODE.model);
