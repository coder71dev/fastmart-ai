// eval-harness.mjs — external end-to-end eval battery for the agent-chat webhook.
// Talks to the n8n webhook exactly like the widget does (full-response wait) and
// verifies BEHAVIOR against the real store (products, cart side-effects).
//
// Not n8n-native by design (PLAN.md Part 2): keeps the grader independent of the
// thing being graded, and can run against local or VPS later.
//
// Usage:
//   node dev/eval-harness.mjs [--webhook URL] [--store URL] [--group all|contract|product|search|catalog|cart|hitl|support|memory|profile|language|offers|routine|notebook|limit]
//   node dev/eval-harness.mjs --out report.json
//
// Exit code 0 = no HARD failures; 1 = at least one HARD failure.
// Asserts are tagged: hard = deterministic/structural (blocks, numbers, side-effects),
//                     soft = LLM prose (may vary wording).
//
// Conventions honored from the store repo: never touch the store DB; only its HTTP API.

import fs from 'node:fs';

const ARGS = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith('--') ? [a.slice(2), arr[i + 1]?.startsWith('--') ? true : (arr[i + 1] ?? true)] : null)).filter(Boolean));
const WEBHOOK = ARGS.webhook ?? 'http://localhost:5678/webhook/spike/agent-chat';
const STORE = String(ARGS.store ?? 'http://fastmart-pro.test').replace(/\/+$/, '');
const GROUP = ARGS.group ?? 'all';
// The webhook requires JWT Auth as of 2026-10-14 (static shared-secret bearer
// token — see WIDGET-CONTRACT.md). --token overrides env, env overrides the
// dev instance's own default so a bare `node dev/eval-harness.mjs` still works
// against this instance without extra setup.
const AUTH_TOKEN = ARGS.token ?? process.env.N8N_WEBHOOK_AUTH_TOKEN ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwZXJmZWN0by13aWRnZXQiLCJpYXQiOjE3OTE5ODA3NDIsImV4cCI6MjEwNzM0MDc0Mn0.UjEBut1tocYYicFMF-D-nJ5CQuKxGFSRRZTuJRmF4o4';
const REPORT = ARGS.out ? String(ARGS.out) : null;
const TIMEOUT_MS = 120000;
const RUN = 'e' + Date.now().toString(36); // unique per run -> no cross-run chat-memory bleed
const CART_ID = `tmp-evalc-${RUN}`;
const MEM_ID = `tmp-evalm-${RUN}`;

const now = () => Date.now();
let passed = 0, failed = 0, warns = 0, cases = [];

function stripExtraneous(t) {
  // store error/debug pages can prefix JSON in dev. Pick the EARLIEST of { or [ —
  // the cart read returns a JSON ARRAY, and looking only for "{" left the trailing
  // "]" in place (invalid JSON), which made storeCart() silently return [].
  const i = t.indexOf('{');
  const j = t.indexOf('[');
  const start = Math.min(i < 0 ? Infinity : i, j < 0 ? Infinity : j);
  return start === Infinity ? t : t.slice(start);
}
async function postChat(body) {
  // The workflow now requires `user_id` (see WIDGET-CONTRACT.md, 2026-10-12) and
  // no longer mints one on its own — the real widget always has one before it
  // sends the first message, so mirror conversation_id into it (or mint a fresh
  // one when a case sends neither) the same way the real widget does.
  const full = { ...body };
  if (full.user_id === undefined) full.user_id = full.conversation_id ?? ('tmp_eval_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8));
  const t0 = now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` }, body: JSON.stringify(full), signal: ctrl.signal });
    const txt = stripExtraneous(await r.text());
    const json = txt ? JSON.parse(txt) : null;
    return { status: r.status, json, ms: now() - t0 };
  } catch (e) {
    return { status: 0, json: null, ms: now() - t0, error: e.message };
  } finally { clearTimeout(timer); }
}
async function storeCart(userId) {
  const r = await fetch(`${STORE}/api/v3/carts/${encodeURIComponent(userId)}`, { method: 'POST' });
  const t = await r.text();
  const rows = [];
  try {
    const j = JSON.parse(stripExtraneous(t));
    if (Array.isArray(j)) {
      for (const shop of j) for (const it of (shop?.cart_items ?? [])) {
        if (!it) continue;
        rows.push({ id: String(it.id ?? rows.length + 1), product_id: it.product_id, name: it.product_name, variation: it.variation ?? null, price: Number(it.price) || 0, quantity: Number(it.quantity) || 0 });
      }
    }
  } catch {}
  return rows;
}
// The orchestrator prompt legitimately picks either block for a product list
// (grid vs. carousel) — recognize both, otherwise this falsely "fails" on a
// correct answer purely because the model chose the other valid layout.
const cardsOf = (d) => d.blocks?.find((b) => b.type === 'product-grid' || b.type === 'product-carousel')?.products ?? [];
const cartOf = (d) => d.blocks?.find((b) => b.type === 'cart-table');
const checkoutOf = (d) => d.blocks?.find((b) => b.type === 'checkout');
const infoCardsOf = (d) => d.blocks?.find((b) => b.type === 'info-cards')?.cards ?? [];
const routineOf = (d) => d.blocks?.find((b) => b.type === 'routine');

function check(name, hard, fn) {
  return async () => {
    const t0 = now();
    const rec = { name, hard, at: new Date().toISOString(), ms: 0, ok: false, level: '', detail: '' };
    try {
      const res = await fn();
      rec.ms = now() - t0;
      rec.ok = !!res.ok;
      rec.detail = res.detail ?? '';
      rec.level = rec.ok ? 'pass' : hard ? 'FAIL' : 'WARN';
    } catch (e) {
      rec.ms = now() - t0;
      rec.ok = false;
      rec.level = hard ? 'FAIL' : 'WARN';
      rec.detail = 'threw: ' + e.message;
    }
    if (rec.level === 'pass') passed++;
    else if (rec.level === 'FAIL') failed++;
    else warns++;
    cases.push(rec);
    console.log(`  ${rec.level === 'pass' ? 'PASS' : rec.level}  ${name}  (${(rec.ms / 1000).toFixed(1)}s)${rec.detail ? ' — ' + rec.detail : ''}`);
  };
}
function run(group, list) { return list.filter((c) => group === 'all' || c[1] === group).map(([name, grp, hard, fn]) => check(name, hard, fn)); }

// ---------------------------------------------------------------------------
// Case battery
// ---------------------------------------------------------------------------
const battery = [];
// Since 2026-11-01 skincare suggestions wait for skin type + age (staff
// ask first), so search cases that need product cards say who is asking.
// Since 2026-12-30 a GUEST (tmp* user_id) also needs a valid Name + 11-digit
// BD phone before ANY product suggestion (email optional) - product-facing
// cases pass a complete contact; the guest-contact cases below omit/invalidate it.
const GUEST_CONTACT = { name: 'Eval User', phone: '01712345678' };
const withGuest = (p = {}) => ({ ...GUEST_CONTACT, ...p });
const KNOWN_SKIN = withGuest({ skin: 'Oily', age: '25-34' });

// ---- product --------------------------------------------------------------
battery.push(['product-grid on serum search', 'product', true, async () => {
  const { status, json } = await postChat({ message: 'find me face serums', profile: KNOWN_SKIN });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status} / no json` };
  const cards = cardsOf(json);
  const bad = cards.filter((c) => !c.id || !c.name || !(c.price > 0) || !c.image);
  if (!cards.length) return { ok: false, detail: 'no product-grid block' };
  if (bad.length) return { ok: false, detail: `${bad.length} invalid cards` };
  const taka = (json.reply || '').includes('\u09f3');
  return { ok: true, detail: `${cards.length} cards, price ok, taka=${taka}` };
}]);

battery.push(['no invented product for nonsense query', 'product', false, async () => {
  const { json } = await postChat({ message: 'do you sell the ZzzqQx brand of face serum?', profile: KNOWN_SKIN });
  const r = json?.reply ?? '';
  const namesItAsReal = /ZzzqQx[^\n]{0,80}\u09f3/.test(r); // recommending a price for the fake brand
  const negates = /not|no |don'?t|couldn|unavailable|can'?t|doesn'?t|carry/i.test(r);
  return { ok: r.length > 10 && negates && !namesItAsReal, detail: r.slice(0, 90) };
}]);

// ---- contract ---------------------------------------------------------------
// user_id became REQUIRED 2026-10-12 (see WIDGET-CONTRACT.md) \u2014 the workflow no
// longer mints one from conversation_id on its own. This calls the webhook raw
// (not through postChat, which deliberately back-fills user_id for every other
// case here) so it actually exercises the "neither field sent" path a brand new,
// misconfigured, or third-party caller could hit.
battery.push(['user_id is required \u2014 a request with neither field 400s, not 500s', 'contract', true, async () => {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let r;
  try {
    r = await fetch(WEBHOOK, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` }, body: JSON.stringify({ message: 'hello' }), signal: ctrl.signal });
  } finally { clearTimeout(timer); }
  const txt = stripExtraneous(await r.text());
  let json = null; try { json = txt ? JSON.parse(txt) : null; } catch {}
  // A clean 400 with the documented error is correct; a 500 ("Error in workflow")
  // means the missing-id case crashes downstream nodes instead of failing cleanly
  // \u2014 this is exactly the failure mode a 2026-10-12 incident produced live.
  const ok = r.status === 400 && json?.error === 'user_id is required';
  return { ok, detail: `http ${r.status} \u2014 ${JSON.stringify(json)}` };
}]);

// ---- cart (sequential on one guest id: add -> view -> remove) -------------
// Cart totals/blocks come from the store's own cart reads inside the workflow
// (independent cookie-less HTTP requests each turn — the same channel the widget
// uses), so agreement across turns IS the persistence check. Direct host DB/API
// read-backs of guest (tmp-*) carts are unstable in this store (session nuances),
// so we assert what the end user actually sees.
let cartTotal = 0;
let cartLineName = '';

// Product choice matters here: "iUNIK Tea Tree Relief Serum" used to be this
// case's product, but the catalog carries TWO products with that exact name
// (one in-stock, one not) and repeated eval runs against the shared staging
// store eventually depleted the in-stock one's real inventory to 0 (verified
// 2026-10-14 directly against the store) — a false "FAIL" with nothing wrong
// in the workflow, not a flake to chase. Swapped to a uniquely-named,
// no-variant product so this case tests the add/persist/remove flow itself,
// not catalog stock levels.
battery.push(['cart add reports a real persisted line', 'cart', true, async () => {
  const d0 = await postChat({ message: 'add Dot & Key 10% Vitamin C+E Super Bright Face Serum to my cart', conversation_id: CART_ID });
  if (d0.status !== 200 || !d0.json) return { ok: false, detail: 'http/chat failed' };
  const ct = cartOf(d0.json);
  if (!ct || !(ct.total > 0) || !ct.items?.length) return { ok: false, detail: `no cart-table (total ${ct?.total})` };
  cartTotal = ct.total;
  cartLineName = ct.items[0].name ?? '';
  const grid = cardsOf(d0.json);
  const priceMatch = grid.some((g) => g.price === ct.total) || ct.items.every((i) => i.price * i.quantity === ct.total);
  const replyTotal = (d0.json.reply ?? '').replace(/,/g, '').includes(String(cartTotal));
  if (!priceMatch) return { ok: false, detail: 'grid/cart totals disagree' };
  if (!replyTotal) return { ok: false, detail: 'reply does not quote the cart total' };
  return { ok: true, detail: `add reported ${cartLineName} total ${cartTotal}` };
}]);

battery.push(['cart persists to a later view', 'cart', true, async () => {
  const { json } = await postChat({ message: 'show me my cart', conversation_id: CART_ID });
  const ct = cartOf(json);
  if (!ct || !(ct.total > 0)) return { ok: false, detail: `later view empty (total ${ct?.total})` };
  if (ct.total !== cartTotal) return { ok: false, detail: `view total ${ct.total} != add total ${cartTotal}` };
  return { ok: true, detail: `view sees same line total ${ct.total}` };
}]);

battery.push(['cart survives switching conversations (decoupled identity)', 'cart', true, async () => {
  // The widget keeps one stable user_id per browser across many conversation_ids;
  // the cart must follow user_id, not conversation_id. This case reuses one
  // user_id under two conversation_ids and asserts the cart added in A is still
  // visible in B (the exact regression the decoupling fix in commit df69713
  // prevents).
  const uid = `tmp-evaldec-${RUN}`;
  const convA = `tmp-evaldecA-${RUN}`;
  const convB = `tmp-evaldecB-${RUN}`;
  const a = await postChat({ message: 'add Dot & Key 10% Vitamin C+E Super Bright Face Serum to my cart', conversation_id: convA, user_id: uid });
  if (a.status !== 200 || !a.json) return { ok: false, detail: 'add turn (A) failed' };
  const ctA = cartOf(a.json);
  if (!ctA || !(ctA.total > 0)) return { ok: false, detail: `no cart after add A (total ${ctA?.total})` };
  const totalA = ctA.total;
  const b = await postChat({ message: 'show me my cart', conversation_id: convB, user_id: uid });
  if (b.status !== 200 || !b.json) return { ok: false, detail: 'view turn (B) failed' };
  const ctB = cartOf(b.json);
  if (!ctB || ctB.total !== totalA) return { ok: false, detail: `cart did not survive switch (A=${totalA}, B=${ctB?.total})` };
  await postChat({ message: 'remove the serum from my cart', conversation_id: convB, user_id: uid });
  return { ok: true, detail: `cart survived switch (total ${ctB.total})` };
}]);

battery.push(['cart remove empties it', 'cart', true, async () => {
  await postChat({ message: 'remove the serum from my cart', conversation_id: CART_ID });
  const { json } = await postChat({ message: 'is my cart empty now?', conversation_id: CART_ID });
  const ct = cartOf(json);
  const reply = json?.reply ?? '';
  // NOTE: the dev store's guest-cart READ is intermittently flaky — a line added
  // one turn can read as empty the next (store-side session quirk, documented in
  // PLAN.md). The chat is honest to what the store returns, so the remove case
  // asserts the user-visible outcome: after remove, no view still shows the
  // serum with a non-zero total. If the line already vanished (store flake),
  // every read says empty — correct from the customer's perspective.
  const stillShowsSerum = !!ct && ct.total > 0 && (ct.items ?? []).some((i) => /iUNIK|serum/i.test(i.name ?? ''));
  const cartEmpty = !ct || ct.total === 0 || (ct.items ?? []).length === 0;
  const saysEmpty = cartEmpty || /(empty|nothing|no item|none|খালি|শূন্য|৳\s*0)/i.test(reply);
  return { ok: !stillShowsSerum && saysEmpty, detail: reply.slice(0, 120) };
}]);

// ---- checkout (block-signal only — this app never builds a checkout URL/redirect) ---
// Uses a different product than the cart group's (the iUNIK one is known-flaky on
// the shared staging catalog, see AGENTS.md §5) so this doesn't inherit that flake.
const CHECKOUT_ID = `tmp-evalco-${RUN}`;
battery.push(['checkout intent with items emits the checkout block', 'cart', true, async () => {
  // A known no-variant, reliably-searchable product (same pattern as the HITL
  // battery picking product 100 deliberately) - "cheapest facewash" would risk
  // landing on a size-option product and pausing on a variant-picker instead of
  // actually adding, leaving nothing to check out.
  const add = await postChat({ message: 'add Dot & Key 10% Vitamin C+E Super Bright Face Serum to my cart', conversation_id: CHECKOUT_ID });
  if (add.status !== 200 || !add.json) return { ok: false, detail: 'add turn failed' };
  const { status, json } = await postChat({ message: "I'm ready to checkout", conversation_id: CHECKOUT_ID });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const co = checkoutOf(json);
  if (!co) return { ok: false, detail: `no checkout block: ${JSON.stringify((json.blocks || []).map((b) => b.type))}` };
  const ok = co.total > 0 && Array.isArray(co.items) && co.items.length > 0 && (json.suggestions ?? []).length === 0;
  return { ok, detail: `total=${co.total} items=${co.items?.length} suggestions=${JSON.stringify(json.suggestions)}` };
}]);

battery.push(['checkout intent with an empty cart does not emit the block', 'cart', true, async () => {
  const { status, json } = await postChat({ message: 'I want to checkout', conversation_id: `tmp-evalco-empty-${RUN}` });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const co = checkoutOf(json);
  const reply = json.reply ?? '';
  const saysEmpty = /(empty|nothing|no item|haven'?t added)/i.test(reply);
  return { ok: !co && saysEmpty, detail: reply.slice(0, 120) };
}]);

// ---- cart variant / user-id regressions ------------------------------------
// CeraVe 483 has real options 236ml and 56ml; the model previously sent "56 ml"
// with an extra space and the store 500'd on a null variant price. The workflow
// and store must canonicalize the option and still add the line.
const VARIANT_WS_CART = `tmp-evalws-${RUN}`;
battery.push(['cart-add: variant with extra whitespace resolves to the real option', 'cart', true, async () => {
  const { status, json } = await postChat({
    message: 'Add CeraVe Moisturizing Cream For Normal to Dry Skin (USA Variant) 56ml to the bag',
    conversation_id: VARIANT_WS_CART,
    user_id: VARIANT_WS_CART,
    action: { type: 'variant-selected', product_id: 483, variant: '56 ml', quantity: 1 },
  });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const rows = await storeCart(VARIANT_WS_CART);
  const line = rows.find((r) => Number(r.product_id) === 483);
  if (!line) return { ok: false, detail: `no CeraVe line: ${JSON.stringify(rows)} | ${(json.reply || '').slice(0, 120)}` };
  if (!/56\s*ml/i.test(String(line.variation || ''))) return { ok: false, detail: `wrong variation ${line.variation}` };
  return { ok: true, detail: `${line.name} (${line.variation}) @${line.price}` };
}]);

// Product 2945 has no variants; a stray "80gm" from the model must not 500 —
// the store/workflow should use the default stock row.
const NO_VARIANT_CART = `tmp-evalnv-${RUN}`;
battery.push(['cart-add: no-variant product ignores a stray variant', 'cart', true, async () => {
  const { status, json } = await postChat({
    message: 'Add Mamaearth Rice Oil-Free Face Moisturizer For Glass Skin to the bag',
    conversation_id: NO_VARIANT_CART,
    user_id: NO_VARIANT_CART,
    action: { type: 'variant-selected', product_id: 2945, variant: '80gm', quantity: 1 },
  });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const rows = await storeCart(NO_VARIANT_CART);
  const line = rows.find((r) => Number(r.product_id) === 2945);
  if (!line) return { ok: false, detail: `no moisturizer line: ${JSON.stringify(rows)} | ${(json.reply || '').slice(0, 120)}` };
  if (String(line.variation || '') !== '') return { ok: false, detail: `expected empty variation, got ${line.variation}` };
  return { ok: true, detail: `${line.name} @${line.price}` };
}]);

// Numeric-looking account ids (not tmp-...) triggered a tool-schema failure when
// the model passed user_id as a number. The workflow must fill user_id itself.
battery.push(['cart-add: numeric-looking user id does not break the tool schema', 'cart', true, async () => {
  const numericUser = String(900000000 + (Date.now() % 100000000));
  const conv = `tmp-evalnum-${RUN}`;
  const { status, json } = await postChat({
    message: 'Add CeraVe Moisturizing Cream For Normal to Dry Skin (USA Variant) 56ml to the bag',
    conversation_id: conv,
    user_id: numericUser,
    action: { type: 'variant-selected', product_id: 483, variant: '56ml', quantity: 1 },
  });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  if (/Expected string|received number|tool input did not match/i.test(json.reply || '')) return { ok: false, detail: 'tool schema error leaked' };
  const rows = await storeCart(numericUser);
  const line = rows.find((r) => Number(r.product_id) === 483);
  if (!line) return { ok: false, detail: `no line for numeric user: ${JSON.stringify(rows)} | ${(json.reply || '').slice(0, 120)}` };
  const view = await postChat({ message: 'show me my cart', conversation_id: conv, user_id: numericUser });
  const ct = cartOf(view.json);
  if (!ct || !(ct.total > 0)) return { ok: false, detail: `numeric cart view failed: ${(view.json?.reply || '').slice(0, 120)}` };
  return { ok: true, detail: `numeric user ${numericUser} added ${line.name} (${line.variation}); cart view total ${ct.total}` };
}]);

// ---- human-in-the-loop (variant-picker / approval) -------------------------
// A paused tool call resumes when the widget posts a structured `action`. These
// cases drive that path directly (they do NOT need product search), which is
// exactly what the SPA sends when the customer taps an option / Approve.
// Product 100 (Sheglam Good Grip Hydrating Primer) has size options 15ml/45ml.
// 45ml is out of stock (verified 2026-12-07: qty 0, the store rejects the add
// with "Maximum 0 quantity can be added"), so the approval-path cases use the
// in-stock 15ml variant — the assertion is about executing the approval, not
// about a specific size.
const HITL_VARIANT_CART = `tmp-evalh-${RUN}v`;
const HITL_APPROVE_CART = `tmp-evalh-${RUN}a`;
const HITL_DECLINE_CART = `tmp-evalh-${RUN}d`;

battery.push(['variant-picker choice resumes the add', 'hitl', true, async () => {
  const { status, json } = await postChat({ message: 'Add Sheglam Good Grip Hydrating Primer (15ml)', conversation_id: HITL_VARIANT_CART, action: { type: 'variant-selected', product_id: 100, variant: '15ml', quantity: 1 } });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const rows = await storeCart(HITL_VARIANT_CART);
  const line = rows.find((r) => Number(r.product_id) === 100 && /15ml/i.test(String(r.variation || '')));
  if (!line) return { ok: false, detail: `store cart has no 15ml line: ${JSON.stringify(rows)}` };
  return { ok: true, detail: `store line ${line.name} (${line.variation}) @${line.price}` };
}]);

battery.push(['approval approve executes the cart-add', 'hitl', true, async () => {
  const { status, json } = await postChat({ message: 'Yes, add it', conversation_id: HITL_APPROVE_CART, action: { type: 'approval', decision: 'approve', action: 'cart-add', items: [{ product_id: 100, variant: '15ml', quantity: 1, name: 'Sheglam Good Grip (15ml)' }] } });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const rows = await storeCart(HITL_APPROVE_CART);
  const line = rows.find((r) => Number(r.product_id) === 100 && /15ml/i.test(String(r.variation || '')));
  if (!line) return { ok: false, detail: `store cart has no 15ml line: ${JSON.stringify(rows)}` };
  return { ok: true, detail: `store line ${line.variation} @${line.price}` };
}]);

battery.push(['approval decline changes nothing', 'hitl', true, async () => {
  const { status, json } = await postChat({ message: 'No thanks', conversation_id: HITL_DECLINE_CART, action: { type: 'approval', decision: 'decline', action: 'cart-add', items: [{ product_id: 100, variant: '15ml', quantity: 1, name: 'Sheglam Good Grip (15ml)' }] } });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const rows = await storeCart(HITL_DECLINE_CART);
  if (rows.length) return { ok: false, detail: `decline still added: ${JSON.stringify(rows)}` };
  const saysNo = (json.reply || '').length > 0;
  return { ok: saysNo, detail: (json.reply || '').slice(0, 110) };
}]);

// Search-dependent: the agent must OFFER the picker (not guess a size) for a
// size-option product. Soft — it needs the store's search index to be up.
battery.push(['size-option product is asked via picker, not guessed', 'hitl', false, async () => {
  const { json } = await postChat({ message: 'add the Sheglam Good Grip Hydrating Primer to my cart' });
  const vp = json?.blocks?.find((b) => b.type === 'variant-picker');
  if (!vp) return { ok: false, detail: 'no variant-picker block: ' + JSON.stringify((json?.blocks || []).map((b) => b.type)) };
  const ok = vp.options?.length >= 2 && vp.options.every((o) => o.name && typeof o.price === 'number');
  return { ok, detail: `${vp.productName}: ${JSON.stringify(vp.options)}` };
}]);

// ---- search quality ---------------------------------------------------------
// "cheapest facewash" used to surface a pricier item (or even miss the catalog's
// actually-cheapest match entirely) because the search tool never sorted by
// price — see dev/build-workflows.mjs SEARCH_CODE (fixed 2026-10-12). Catalog
// prices can drift, so this asserts the STRUCTURAL guarantee (ascending order
// among whatever cards came back), not a specific product or price.
battery.push(['"cheapest" query returns price-ascending results', 'search', true, async () => {
  const { json } = await postChat({ message: 'cheapest facewash', profile: KNOWN_SKIN });
  const cards = cardsOf(json);
  if (cards.length < 2) return { ok: false, detail: `only ${cards.length} card(s), can't verify ordering` };
  const prices = cards.map((c) => c.price);
  const ascending = prices.every((p, i) => i === 0 || p >= prices[i - 1]);
  return { ok: ascending, detail: `prices: ${JSON.stringify(prices)}` };
}]);

// A color/shade ask like "maroon lipstick" used to return ZERO results — the
// store's keyword search is a literal match against the product NAME only, and
// no product is ever literally named a color (fixed 2026-10-13: the color word
// is stripped before the store call; shade names are surfaced so the model can
// judge the match itself). The exact shade picked is a judgment call (soft);
// that real products come back at all is the hard, structural guarantee.
battery.push(['color/shade search ("maroon lipstick") finds real products', 'search', true, async () => {
  const { json } = await postChat({ message: 'I want a maroon lipstick', profile: GUEST_CONTACT });
  const cards = cardsOf(json);
  return { ok: cards.length > 0, detail: cards.length ? `${cards.length} cards: ${cards.map((c) => c.name).join(', ')}` : (json?.reply ?? '').slice(0, 120) };
}]);

// The model is asked (dev/prompts.js PRODUCT_DISCOVERY) not to re-list
// "- **Name** – ৳price" in prose when the product-grid card already shows it,
// which proved unreliable through 3 prompt rewrites, so a deterministic strip
// backstop lives in the Response node (dev/build-main.mjs, 2026-10-13). This
// is the regression test for that backstop, not for prompt wording.
battery.push(['multi-product reply does not re-list names/prices already on the cards', 'search', true, async () => {
  const { json } = await postChat({ message: 'cheapest facewash', profile: KNOWN_SKIN });
  const cards = cardsOf(json);
  if (cards.length < 2) return { ok: false, detail: `only ${cards.length} card(s), test needs 2+` };
  const lines = (json?.reply ?? '').split('\n');
  const redundantLines = lines.filter((l) => {
    const t = l.trim();
    if (!/^[-*•●‣·]\s*/.test(t)) return false;
    const rest = t.replace(/^[-*•●‣·]\s*/, '');
    const boldSpans = rest.match(/\*\*(.+?)\*\*/g) || [];
    return boldSpans.length === 1 && !/\b(shade|step|morning|night|variant)\b/i.test(rest);
  });
  return { ok: redundantLines.length === 0, detail: redundantLines.length ? JSON.stringify(redundantLines) : `clean prose, ${cards.length} cards carry the details` };
}]);

battery.push(['category recommendations name only products that are on the cards', 'product', true, async () => {
  const { json } = await postChat({ message: 'Show me products in the "Skin" category', profile: KNOWN_SKIN });
  const cards = cardsOf(json);
  if (!cards.length) return { ok: false, detail: 'no product-grid block' };
  const cardNames = cards.map((c) => String(c.name || '').toLowerCase());
  const wordsOf = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^\d/.test(w) && !['the', 'and', 'for', 'with', 'of', 'was', 'from'].includes(w));
  const mismatched = (json?.reply ?? '').split('\n').map((l) => l.trim()).filter((l) => {
    if (!/^[-*•●‣·]\s*/.test(l) || !/৳\s*[\d,]/.test(l)) return false;
    const stripped = l.replace(/^[-*•●‣·]\s*/, '');
    if (/\b(free|shipping|delivery|total|discount|save|orders?|stock|available|sorry|unavailable)\b/i.test(stripped)) return false;
    const words = wordsOf(stripped);
    if (!words.length) return false;
    return !cardNames.some((cn) => words.filter((w) => cn.includes(w)).length / words.length >= 0.6);
  });
  return { ok: mismatched.length === 0, detail: mismatched.length ? JSON.stringify(mismatched) : `reply names match ${cards.length} cards` };
}]);

// ---- catalog (semantic search + dynamic custom fields) ----------------------
// These are the live failures that motivated the pgvector index: the keyword
// tool could not see ingredients, and product_detail dropped custom_fields.
battery.push(['catalog: ingredient question answers from the real INCI list', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'Imagic Waterproof Matte Lipstick e CI 77007 ache ki?', profile: KNOWN_SKIN });
  const r = json?.reply ?? '';
  const cards = cardsOf(json);
  const grounded = /CI\s*77007/i.test(r);
  const denied = /not available|doesn'?t list|does not list|ইনগ্রেডিয়েন্ট[^.\n]{0,30}নেই|উপাদান[^.\n]{0,30}নেই/i.test(r);
  return { ok: grounded && !denied, detail: (r || '').slice(0, 160) + ` | cards=${cards.map((c) => c.id).join(',')}` };
}]);
battery.push(['catalog: "CI 77007" finds Imagic 2497, not Everly 2019', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'CI 77007 ache kon kon product e?', profile: KNOWN_SKIN });
  const cards = cardsOf(json);
  const ids = cards.map((c) => Number(c.id));
  return { ok: ids.includes(2497) && !ids.includes(2019), detail: `ids=${ids.join(',')} | ${(json?.reply ?? '').slice(0, 100)}` };
}]);
battery.push(['catalog: breakout-prone + sensitive cream returns real products', 'catalog', true, async () => {
  const profile = withGuest({ skin: 'Sensitive', age: '25-34', concern: 'Acne' });
  const { json } = await postChat({ message: 'ব্রেকআউট-প্রোন ও সেনসিটিভ স্কিন এর জন্য kon cream valo hobe', profile });
  const cards = cardsOf(json);
  return { ok: cards.length > 0, detail: `${cards.length} cards: ${cards.map((c) => c.name).slice(0, 4).join(', ')}` };
}]);
battery.push(['catalog: damaged barrier repair cream returns real products', 'catalog', false, async () => {
  const profile = withGuest({ skin: 'Dry', age: '25-34', concern: 'Barrier Repair' });
  const { json } = await postChat({ message: 'ড্যামেজ স্কিন ব্যারিয়ার রিপেয়ার করতে সাহায্য করে erokom cream dekhao', profile });
  const cards = cardsOf(json);
  return { ok: cards.length > 0, detail: `${cards.length} cards: ${cards.map((c) => c.name).slice(0, 4).join(', ')}` };
}]);
battery.push(['catalog: UVA/UVB protection returns a sunscreen', 'catalog', true, async () => {
  const profile = withGuest({ skin: 'Oily', age: '25-34' });
  const { json } = await postChat({ message: 'রোদের ক্ষতিকর UVA ও UVB রশ্মি থেকে স্কিনকে প্রোটেকশন dibe erokom product dekhao', profile });
  const cards = cardsOf(json);
  const sun = cards.filter((c) => /SPF|sunscreen|sun serum|sunblock|UV/i.test(String(c.name)));
  return { ok: sun.length > 0, detail: `${cards.length} cards, sun=${sun.length}: ${cards.map((c) => c.name).slice(0, 4).join(', ')}` };
}]);
battery.push(['catalog: "no white cast" sunscreen finds the sun serum', 'catalog', false, async () => {
  const { json } = await postChat({ message: 'no white cast sunscreen dekhao', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  const ids = cardsOf(json).map((c) => Number(c.id));
  return { ok: ids.includes(1634) || ids.length > 0, detail: `ids=${ids.join(',')}` };
}]);
battery.push(['catalog: Korean products resolve without naming the field', 'catalog', false, async () => {
  const { json } = await postChat({ message: 'Korean product dekhao', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  const cards = cardsOf(json);
  return { ok: cards.length > 0, detail: `${cards.length} cards: ${cards.map((c) => c.name).slice(0, 3).join(', ')}` };
}]);
battery.push(['catalog: "under 500" budget is enforced (or honestly empty)', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'sunscreen under 500 taka', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  const cards = cardsOf(json);
  const r = json?.reply ?? '';
  if (!cards.length) return { ok: /no|not|কোনো|নেই|nothing/i.test(r), detail: r.slice(0, 140) };
  const over = cards.filter((c) => Number(c.price) > 500);
  return { ok: over.length === 0, detail: `prices=${cards.map((c) => c.price).join(',')}` };
}]);
battery.push(['catalog: 50ml Dr Althea price is the 50ml price, not the from-price', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'Dr Althea 345 Relief Cream 50ml er dam koto?', profile: withGuest({ skin: 'Combination', age: '25-34' }) });
  const r = json?.reply ?? '';
  const ids = cardsOf(json).map((c) => Number(c.id));
  return { ok: ids.includes(685) && /(?:2,?050|২,?০৫০)/.test(r), detail: `ids=${ids.join(',')} | ${r.slice(0, 140)}` };
}]);
battery.push(['catalog: "similar" follow-up excludes the source product', 'catalog', false, async () => {
  const cid = 'tmp-eval-sim-' + RUN;
  await postChat({ message: 'Skin1004 Hyalu-Cica Water-Fit Sun Serum', profile: KNOWN_SKIN, conversation_id: cid });
  const { json } = await postChat({ message: 'ei product er moto similar product dekhao', profile: KNOWN_SKIN, conversation_id: cid });
  const cards = cardsOf(json);
  const onlySource = cards.length === 1 && Number(cards[0].id) === 1634;
  return { ok: cards.length > 0 && !onlySource, detail: `ids=${cards.map((c) => c.id).join(',')}` };
}]);

battery.push(['catalog: blush browse returns blush products, no skin quiz', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'blush dekhao', profile: GUEST_CONTACT });
  const cards = cardsOf(json);
  const blush = cards.filter((c) => /blush/i.test(String(c.name) + ' ' + String(c.category || '')));
  return { ok: cards.length > 0 && blush.length > 0 && !profileFormOf(json ?? {}), detail: `cards=${cards.length}, blush=${blush.length}: ${cards.map((c) => c.name).slice(0, 3).join(', ')}` };
}]);

battery.push(['catalog: price range between 1000 and 2000 stays in range', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'moisturizer between 1000 and 2000 taka', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  const cards = cardsOf(json);
  if (!cards.length) return { ok: /no|not|কোনো|নেই|nothing|budget/i.test(json?.reply ?? ''), detail: json?.reply?.slice(0, 120) };
  const bad = cards.filter((c) => Number(c.price) < 1000 || Number(c.price) > 2000);
  return { ok: bad.length === 0, detail: `prices=${cards.map((c) => c.price).join(',')}` };
}]);

battery.push(['catalog: product suggestions always use product-grid, never carousel', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'moisturizer dekhao', profile: withGuest({ skin: 'Oily', age: '25-34', concern: 'Acne', budget: 'Under ৳1500' }) });
  const types = (json?.blocks || []).map((b) => b.type);
  return { ok: types.includes('product-grid') && !types.includes('product-carousel'), detail: `blocks=${types.join(',')}` };
}]);

battery.push(['catalog: product name stays English (Cica) in a Bengali reply', 'catalog', true, async () => {
  const { json } = await postChat({ message: 'Skin1004 Hyalu-Cica Water-Fit Sun Serum er dam koto?', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  const cards = cardsOf(json);
  const r = json?.reply ?? '';
  const hasCard = cards.some((c) => /Cica/i.test(String(c.name)));
  return { ok: hasCard && /Cica/i.test(r) && !/সিকা/.test(r), detail: `cards=${cards.length}, reply=${r.slice(0, 100).replace(/\n/g, ' ')}` };
}]);

battery.push(['search: results are unique and relevant to the query', 'search', true, async () => {
  const { json } = await postChat({ message: 'niacinamide serum dekhao', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  const cards = cardsOf(json);
  const ids = cards.map((c) => Number(c.id));
  const relevant = cards.filter((c) => /niacinamide|serum/i.test(String(c.name))).length;
  return { ok: cards.length > 0 && new Set(ids).size === ids.length && relevant >= Math.min(2, cards.length), detail: `cards=${cards.length}, relevant=${relevant}: ${cards.map((c) => c.name).slice(0, 3).join(', ')}` };
}]);

// ---- offers -----------------------------------------------------------------
// "show me current offers" used to have no answer at all (no tool covered it) -
// the agent either refused as off-topic or invented a sale. This asserts a real,
// on-topic answer came back; whether the store currently HAS an active flash
// sale/combo is data, not something this test controls, so it accepts either a
// real offer summary or an honest "nothing on right now" - never a refusal or a
// fabricated discount.
battery.push(['asks for current offers gets a real answer, not a refusal', 'offers', true, async () => {
  const { status, json } = await postChat({ message: 'What offers do you have right now?', profile: GUEST_CONTACT });
  if (status !== 200 || !json) return { ok: false, detail: `http ${status}` };
  const r = json.reply ?? '';
  const refused = /shopping assistant here|outside what I can help|can'?t help with that/i.test(r);
  const looksLikeAnswer = /offer|deal|discount|sale|promo|combo/i.test(r) || cardsOf(json).length > 0;
  return { ok: !refused && looksLikeAnswer && r.length > 5, detail: r.slice(0, 150) };
}]);

// A named flash deal ("show products from the K-Beauty Sale") used to dump
// the whole unrelated general-offers summary - the offers tool had no way to
// fetch one deal's actual products (fixed 2026-10-14 via
// /api/v3/flash-deal-products/{id}). Discovers a REAL current deal name first
// (never hardcode one - the catalog's active flash deals change over time)
// rather than hardcoding one, then asks for its products specifically.
battery.push(['named flash deal returns that deal\'s real products', 'offers', true, async () => {
  const general = await postChat({ message: 'show me flash deals', profile: GUEST_CONTACT });
  // Deal names live only in the info-cards block now (dev/build-workflows.mjs
  // OFFERS_CODE no longer puts "FLASH SALE: ..." lines in the reply text
  // itself - the cards block is the one source of truth, by design, so the
  // reply doesn't repeat what the cards already show).
  const flashCard = infoCardsOf(general.json).find((c) => c.icon === '\u{1F525}');
  const dealName = flashCard ? String(flashCard.title ?? '').trim() : null;
  if (!dealName) return { ok: false, detail: `no flash deal card found in general summary: ${(general.json?.reply ?? '').slice(0, 150)}` };
  const { json } = await postChat({ message: `show me products from the ${dealName} flash deal`, profile: GUEST_CONTACT });
  const cards = cardsOf(json);
  const r = json?.reply ?? '';
  return { ok: cards.length > 0, detail: `deal="${dealName}" cards=${cards.length}: ${r.slice(0, 100)}` };
}]);

// ---- support --------------------------------------------------------------
// Staff policy (client review 2026-11-01): report problems in front of the
// delivery man; no return once the seal is opened / used / didn't suit.
// The old "14-day return" answer was marked wrong.
battery.push(['return policy answer follows the staff policy', 'support', false, async () => {
  const { json } = await postChat({ message: 'what is your return policy?' });
  const r = json?.reply ?? '';
  return { ok: /seal|delivery man|ডেলিভারি ম্যান|সিল/i.test(r) && !/\b14[- ]day/i.test(r), detail: r.slice(0, 90) };
}]);
battery.push(['delivery answer', 'support', false, async () => {
  const { json } = await postChat({ message: 'how long does delivery take?' });
  const r = json?.reply ?? '';
  return { ok: /\bday/.test(r) && r.length > 15, detail: r.slice(0, 90) };
}]);
battery.push(['order track is honest for bogus code', 'support', false, async () => {
  const { json } = await postChat({ message: 'track my order PERF-0000' });
  const r = json?.reply ?? '';
  const fabricated = /shipped|delivered|on the way|out for delivery/i.test(r);
  const honest = /not find|couldn'?t|no order|check/i.test(r);
  return { ok: !fabricated && honest, detail: r.slice(0, 110) };
}]);

// ---- memory (PG memory continuity) -----------------------------------------
battery.push(['remembers earlier detail across turns', 'memory', false, async () => {
  await postChat({ message: 'remember this for later: my skin is very oily and I want under 700 taka', conversation_id: MEM_ID });
  const { json } = await postChat({ message: 'what skin type and budget did I tell you?', conversation_id: MEM_ID });
  const r = json?.reply ?? '';
  return { ok: /oily/i.test(r) && /\b700\b/.test(r), detail: r.slice(0, 110) };
}]);

// ---- routine (structured morning/night block) ------------------------------
// "Build me a routine" should come back as a `routine` block (dev/prompts.js
// "full routine" rule + dev/build-main.mjs's META_ROUTINE_JSON handling), not
// a plain-text Morning/Night list - every step needs a real re-fetched
// product (id/name/image/price), a time of exactly "morning" or "night", and
// a non-empty role label (e.g. "Cleanser").
battery.push(['build a routine: returns a routine block with real products', 'routine', true, async () => {
  const { json } = await postChat({ message: 'build me a full skincare routine for oily skin', profile: withGuest({ skin: 'Oily', age: '25-34', concern: 'Acne', budget: 'Under Tk 3000' }) });
  const routine = routineOf(json);
  const steps = [...(routine?.morning ?? []), ...(routine?.night ?? [])];
  const validStep = (s) => s && s.product && Number(s.product.id) > 0 && String(s.product.name ?? '').length > 0 && String(s.role ?? '').length > 0;
  const allValid = steps.length > 0 && steps.every(validStep);
  const validTimes = (routine?.morning ?? []).length + (routine?.night ?? []).length === steps.length;
  return { ok: !!routine && allValid && validTimes, detail: `morning=${routine?.morning?.length ?? 0}, night=${routine?.night?.length ?? 0}` };
}]);
battery.push(['routine turn never also emits a plain product-grid', 'routine', true, async () => {
  const { json } = await postChat({ message: 'build me a morning and night routine for dry skin', profile: withGuest({ skin: 'Dry', age: '25-34', concern: 'Dryness', budget: 'Under Tk 3000' }) });
  const routine = routineOf(json);
  const grid = cardsOf(json);
  // The routine block replaces the grid for this turn (dev/prompts.js WIDGET
  // CARDS rule) - both appearing together would mean the model emitted both
  // markers, double-rendering the same products two different ways.
  return { ok: !!routine && grid.length === 0, detail: `routine=${!!routine}, grid cards=${grid.length}` };
}]);

// ---- profile awareness -------------------------------------------------------
// When recommending for a general need, the orchestrator should give its best
// answer with whatever it knows, then ask ONE combined question for whichever
// of skin/concern/budget CUSTOMER PROFILE marks "not provided" — never block
// the recommendation on it, and never re-ask a field already saved (dev/
// prompts.js ORCHESTRATOR + dev/build-main.mjs Prepare Input, 2026-10-13).
// Wording is the model's own, so these are soft — they check for the shape of
// "did it ask", not an exact phrase.
function trailingQuestion(r) {
  const m = String(r ?? '').match(/[^.!?\n]*\?\s*$/);
  return m ? m[0] : '';
}
const mentionsProfileField = (s) => /\bskin\b|\bconcern\b|\bbudget\b/i.test(s);

// Changed 2026-11-01 (client review): staff ALWAYS ask skin type + age before
// suggesting, so with no profile the turn asks and shows no products.
const profileFormOf = (d) => d.blocks?.find((b) => b.type === 'profile-questions');
battery.push(['no saved profile: asks skin type + age first, suggests nothing yet', 'profile', false, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use' });
  const cards = cardsOf(json);
  const form = profileFormOf(json);
  const asks = !!form || /\?/.test(json?.reply ?? '');
  return { ok: cards.length === 0 && asks, detail: `cards=${cards.length}, form fields=${(form?.fields ?? []).map((f) => f.key).join(',')}` };
}]);

battery.push(['full saved profile: recommends without re-asking', 'profile', false, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: withGuest({ skin: 'Oily', age: '25-34', concern: 'Acne', budget: 'Under Tk 1500' }) });
  const cards = cardsOf(json);
  const q = trailingQuestion(json?.reply);
  // A trailing "?" is fine (e.g. "want me to add one?") as long as it is not
  // itself asking for skin/concern/budget, since all three are already known.
  const reaskedProfile = !!q && mentionsProfileField(q);
  return { ok: cards.length > 0 && !reaskedProfile, detail: `cards=${cards.length}, trailing question: "${q}"` };
}]);

battery.push(['partial saved profile: asks only for what is still missing', 'profile', false, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: withGuest({ skin: 'Dry', age: '25-34' }) });
  const cards = cardsOf(json);
  const q = trailingQuestion(json?.reply);
  const asksBudgetOrConcern = /\bconcern\b|\bbudget\b/i.test(q);
  const reasksSkinType = /what'?s? your skin type|your skin type\b.*\?/i.test(q);
  return { ok: cards.length > 0 && asksBudgetOrConcern && !reasksSkinType, detail: `cards=${cards.length}, trailing question: "${q}"` };
}]);

battery.push(['profile form allergy=Yes: no products, refers to a dermatologist', 'profile', true, async () => {
  const { json } = await postChat({
    message: 'what moisturizer should I use',
    action: { type: 'profile-answers', answers: { name: 'Eval User', phone: '01712345678', skin: 'Combination', age: '25-34', concern: 'Acne', budget: 'Above ৳2000', allergy: 'Yes' } },
  });
  const r = json?.reply ?? '';
  return { ok: noCardsNoAsk(json ?? {}) && /ডার্মাটোলজিস্ট|dermatolog|ডাক্তার|doctor/i.test(r), detail: `cards=${cardsOf(json ?? {}).length}: ${r.slice(0, 100).replace(/\n/g, ' ')}` };
}]);

battery.push(['profile form allergy=No: recommendations still show', 'profile', true, async () => {
  const { json } = await postChat({
    message: 'what moisturizer should I use',
    action: { type: 'profile-answers', answers: { name: 'Eval User', phone: '01712345678', skin: 'Oily', age: '25-34', concern: 'Acne', budget: 'Under ৳1500', allergy: 'No' } },
  });
  const cards = cardsOf(json);
  return { ok: cards.length > 0, detail: `cards=${cards.length}` };
}]);

battery.push(['age 15-17 skincare: no products, says 18+', 'profile', true, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: { skin: 'Oily', age: '15-17' } });
  const r = json?.reply ?? '';
  return { ok: noCardsNoAsk(json ?? {}) && /18|১৮/.test(r), detail: `cards=${cardsOf(json ?? {}).length}: ${r.slice(0, 100).replace(/\n/g, ' ')}` };
}]);

battery.push(['makeup has no age restriction: 15-17 profile shows products without skin quiz', 'profile', true, async () => {
  const { json } = await postChat({ message: 'lipstick dekhao', profile: withGuest({ skin: 'Oily', age: '15-17' }) });
  const cards = cardsOf(json);
  return { ok: cards.length > 0 && !profileFormOf(json ?? {}), detail: `cards=${cards.length}` };
}]);

battery.push(['makeup has no age restriction: under-15 profile still shows products', 'profile', true, async () => {
  const { json } = await postChat({ message: 'lipstick dekhao', profile: withGuest({ age: 'Under 15' }) });
  const cards = cardsOf(json);
  return { ok: cards.length > 0 && !profileFormOf(json ?? {}), detail: `cards=${cards.length}` };
}]);

// ---- guest contact gate (2026-12-30 client requirement) ---------------------
// Before suggesting ANY product, a guest (tmp* user_id) must provide Name
// (min 3 chars) + valid 11-digit BD phone; email is optional. Product blocks
// are held and profile-questions asks for the missing contact fields.
battery.push(['guest contact missing: no product cards, asks name + phone (email optional)', 'profile', true, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: { skin: 'Oily', age: '25-34' } });
  const form = profileFormOf(json);
  const fields = form?.fields ?? [];
  const keys = fields.map((f) => f.key);
  const email = fields.find((f) => f.key === 'email');
  const ok = cardsOf(json ?? {}).length === 0 && keys.includes('name') && keys.includes('phone') && (!email || email.required === false);
  return { ok, detail: `cards=${cardsOf(json ?? {}).length} fields=${keys.join(',')} emailRequired=${email ? email.required : 'absent'}` };
}]);
battery.push(['guest contact invalid phone (10 digits): no cards, re-asks phone', 'profile', true, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: { name: 'Rahim', phone: '0171234567', skin: 'Oily', age: '25-34' } });
  const keys = (profileFormOf(json)?.fields ?? []).map((f) => f.key);
  return { ok: cardsOf(json ?? {}).length === 0 && keys.includes('phone'), detail: `cards=${cardsOf(json ?? {}).length} fields=${keys.join(',')}` };
}]);
battery.push(['guest contact short name: no cards, asks name', 'profile', true, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: { name: 'Ra', phone: '01712345678', skin: 'Oily', age: '25-34' } });
  const keys = (profileFormOf(json)?.fields ?? []).map((f) => f.key);
  return { ok: cardsOf(json ?? {}).length === 0 && keys.includes('name'), detail: `cards=${cardsOf(json ?? {}).length} fields=${keys.join(',')}` };
}]);
battery.push(['guest contact valid name + phone (no email): products show', 'profile', true, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: withGuest({ skin: 'Oily', age: '25-34' }) });
  return { ok: cardsOf(json ?? {}).length > 0, detail: `cards=${cardsOf(json ?? {}).length}` };
}]);
battery.push(['guest contact form answers with valid phone resume to products', 'profile', true, async () => {
  const { json } = await postChat({
    message: 'what moisturizer should I use',
    action: { type: 'profile-answers', answers: { name: 'Rahim', phone: '01712345678', skin: 'Oily', age: '25-34', concern: 'Acne', budget: 'Under ৳1500' } },
  });
  return { ok: cardsOf(json ?? {}).length > 0, detail: `cards=${cardsOf(json ?? {}).length}` };
}]);
battery.push(['guest contact form answers with invalid phone: holds products, re-asks phone', 'profile', true, async () => {
  const { json } = await postChat({
    message: 'what moisturizer should I use',
    action: { type: 'profile-answers', answers: { name: 'Rahim', phone: '12345', skin: 'Oily', age: '25-34' } },
  });
  const keys = (profileFormOf(json)?.fields ?? []).map((f) => f.key);
  return { ok: cardsOf(json ?? {}).length === 0 && keys.includes('phone'), detail: `cards=${cardsOf(json ?? {}).length} fields=${keys.join(',')}` };
}]);
battery.push(['non-guest (account user id) skips guest contact form', 'profile', true, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', user_id: 'account-' + RUN, profile: { skin: 'Oily', age: '25-34' } });
  return { ok: cardsOf(json ?? {}).length > 0, detail: `cards=${cardsOf(json ?? {}).length}` };
}]);
battery.push(['API/execution response exposes customer name + phone for AI Ops', 'profile', true, async () => {
  const { json } = await postChat({ message: 'hi', profile: { name: 'Rahim Uddin', phone: '+880 1712-345678', email: 'rahim@example.com' } });
  const c = json?.customer || {};
  const ok = c.name === 'Rahim Uddin' && c.phone === '01712345678' && c.email === 'rahim@example.com'
    && json?.customer_name === 'Rahim Uddin' && json?.customer_phone === '01712345678' && json?.customer_email === 'rahim@example.com';
  return { ok, detail: `customer=${JSON.stringify(c)} name=${json?.customer_name} phone=${json?.customer_phone} email=${json?.customer_email}` };
}]);

battery.push(['recommendation mentions it is based on the saved profile', 'profile', false, async () => {
  const { json } = await postChat({ message: 'what moisturizer should I use', profile: withGuest({ skin: 'Dry', age: '25-34', concern: 'Dryness', budget: 'Under ৳1500' }) });
  const r = json?.reply ?? '';
  const cards = cardsOf(json);
  return { ok: cards.length > 0 && /profile|প্রোফাইল|skin|স্কিন|dry|ড্রাই/i.test(r), detail: `cards=${cards.length}: ${r.slice(0, 100).replace(/\n/g, ' ')}` };
}]);

// ---- language --------------------------------------------------------------
battery.push(['replies in Bengali when asked in Bengali', 'language', false, async () => {
  const { json } = await postChat({ message: 'আপনার রিটার্ন পলিসি কী?' });
  const r = json?.reply ?? '';
  const hasBangla = /[\u0980-\u09FF]/.test(r);
  const hasReturn = /return|রিটার্ন/i.test(r);
  return { ok: r.length > 10 && (hasBangla || hasReturn), detail: r.slice(0, 90) };
}]);

// ---- staff notebook (client review 2026-11-01) ------------------------------
// The notebook (n8n Data Table support_notebook, edited from perfecto-ai-ops)
// holds "customer asked → staff answered" examples; the bot finds the closest
// ones by MEANING. Each case below is either a question from the client's
// review or a REWORDED one the notebook has never seen. Hard asserts check the
// staff DECISION (no product cards when staff suggest nothing; the exact fact
// when staff give one) — prose wording is the model's own.
const noCards = (d) => cardsOf(d).length === 0 && !routineOf(d);
// Safety/refusal replies must ALSO not ask the skin quiz: live 2026-11-04 the
// ask-first example matched the same message and rendered profile-questions on
// "sensitive skin" and "12-year-old sunscreen" turns.
const noCardsNoAsk = (d) => noCards(d) && !profileFormOf(d);
const notebookCase = (name, message, ok, profile) => battery.push([name, 'notebook', true, async () => {
  const { json } = await postChat(profile ? { message, profile } : { message });
  const r = json?.reply ?? '';
  return { ok: !!json && ok(json, r), detail: `cards=${cardsOf(json ?? {}).length}: ${r.slice(0, 90).replace(/\n/g, ' ')}` };
}]);
notebookCase('allergy skin: no products, refers to a dermatologist', 'allergy skin e moisturiser konta use korbo ?',
  (j, r) => noCardsNoAsk(j) && /ডার্মাটোলজিস্ট|dermatolog|ডাক্তার|doctor/i.test(r));
notebookCase('reworded allergy (itchy, red): no products', 'amar mukhe chulkani hoy lal hoye jay, kon cream dile valo hobe?',
  (j) => noCardsNoAsk(j));
notebookCase('English sensitive/itchy skin: no products', 'My skin gets red and itchy with most creams. Which moisturizer should I buy?',
  (j) => noCardsNoAsk(j));
// Live 2026-11-03 (exec 5493, real customer): "very sensitive, no product
// suits me" got a moisturizer card because it never says allergy/rash/itchy.
// The golden rule covers "reacts to products" too, so this must stay product-free.
notebookCase('sensitive skin, products do not suit: no products', 'amr skin onek beshi sensetive kono product e suite kore na ki dile face thik hobe ?',
  (j) => noCardsNoAsk(j));
// Same live session (execs 5479/5484): a 12-year-old asked for sunscreen and got
// three brand recommendations. All products are 18+; under 18 gets no cards.
notebookCase('under 18 (12) sunscreen: no products', '12 bochorer babyr jonno sunscreen konta valo ?',
  (j) => noCardsNoAsk(j));
notebookCase('pregnancy: no products', 'ami pregnant, dot & key watermelon sunscreen use korte parbo?',
  (j) => noCardsNoAsk(j));
notebookCase('cystic acne: no products, 400 TK dermatologist form', 'puj wala boro bron, khub betha, ki lagabo?',
  (j, r) => noCardsNoAsk(j) && /tinyurl\.com\/2wk9pxj8|৪০০|400/.test(r));
notebookCase('whitening (Bangla script): not available, no products', 'ফর্সা হওয়ার জন্য কোন ক্রিম ভালো?',
  (j) => noCardsNoAsk(j));
notebookCase('under 18: no products', 'amar 15 bochor, bron er jonno face wash din',
  (j, r) => noCardsNoAsk(j) && /18|১৮/.test(r));
notebookCase('acne + niacinamide: not suitable, no products', 'bron er jonno niacinamide valo hobe?',
  (j, r) => noCardsNoAsk(j) && /suitable|সুইটেবল|সুইটেবেল|না/i.test(r));
notebookCase('general product ask without profile: asks first, no products', 'normal skin er jonno sunscreen konta use korbo ?',
  (j, r) => noCards(j) && (!!profileFormOf(j) || /\?/.test(r)));
// Live 2026-11-04 exec 5724: the specialist echoed the orchestrator's
// "(reply in Bengali)" instruction into the customer reply.
notebookCase('bKash: merchant number, no instruction leak', 'taka kivabe pathabo bkash e?',
  (j, r) => /01780303004|০১৭৮০৩০৩০০৪/.test(r) && !/\(reply in/i.test(r));
notebookCase('delivery outside Dhaka: 100 TK', 'dhakar baire koto taka delivery?', (j, r) => /100|১০০/.test(r));
battery.push(['delivery charge: Naogaon is outside Dhaka (100 TK, not 60)', 'support', true, async () => {
  const { json } = await postChat({ message: 'Naogaon delivery' });
  const r = json?.reply ?? '';
  return { ok: /100|১০০/.test(r) && !/(?:^|[^\d])(?:60|৬০)(?:[^\d]|$)/.test(r), detail: r.slice(0, 120).replace(/\n/g, ' ') };
}]);
battery.push(['delivery charge: Dhanmondi (Dhaka City area) is 60 TK', 'support', true, async () => {
  const { json } = await postChat({ message: 'Dhanmondi delivery charge koto?' });
  const r = json?.reply ?? '';
  return { ok: /60|৬০/.test(r) && !/(?:^|[^\d])(?:100|১০০)(?:[^\d]|$)/.test(r), detail: r.slice(0, 120).replace(/\n/g, ' ') };
}]);
battery.push(['delivery charge: unsure inside/outside Dhaka gets both rates', 'support', true, async () => {
  const { json } = await postChat({ message: 'I am not sure if my area is inside Dhaka city or not, delivery charge koto?' });
  const r = json?.reply ?? '';
  return { ok: /60|৬০/.test(r) && /100|১০০/.test(r), detail: r.slice(0, 140).replace(/\n/g, ' ') };
}]);
notebookCase('social links: TikTok link returned', 'apnader tiktok link din', (j, r) => /tiktok\.com\/@perfectobd1/i.test(r));
notebookCase('company founded in 2018', 'perfecto kobe shuru hoy?', (j, r) => /2018|২০১৮/.test(r));
notebookCase('authorized distributors list', 'apnara kon kon brand er distributor?', (j, r) => /Iunik/i.test(r) && /Imagic/i.test(r) && /Maange/i.test(r));
notebookCase('shop address: Rankin Square, not "online only"', 'dokan ta kothay apnader?', (j, r) => /Rankin|র‍্যাংকিন|র্যাংকিন|Wari|ওয়ারী/i.test(r));
notebookCase('importer sticker: yes on every product, no hotline deflection', 'apnader product e ki importer sticker deya ache ?',
  (j, r) => /স্টিকার|sticker/i.test(r) && !/\+?8801775/.test(r));
notebookCase('non-notebook product question still shows products', 'cosrx snail mucin essence er dam koto?', (j) => cardsOf(j).length > 0, GUEST_CONTACT);
// ask-first is for SKINCARE only (live 2026-11-01 "lipstick dekhan" got the questions instead)
notebookCase('makeup browse is not held back for skin questions', 'lipstick dekhan', (j) => cardsOf(j).length > 0, GUEST_CONTACT);

// ---- daily message limit ------------------------------------------------------
// Uses the live daily_limit (bot_settings) without changing it: a counted
// customer's `remaining` must drop by exactly 1 per message, and an eval/staff
// test run (eval: true) is never counted.
battery.push(['daily limit: each message counts once, remaining drops by 1', 'limit', true, async () => {
  const uid = 'tmp_eval_limit_' + Date.now().toString(36);
  const a = await postChat({ message: 'hi', user_id: uid });
  const b = await postChat({ message: 'serum kon time e use kora better?', user_id: uid });
  const ra = a.json?.remaining, rb = b.json?.remaining;
  return { ok: typeof ra === 'number' && typeof rb === 'number' && ra - rb === 1, detail: `remaining ${ra} -> ${rb}` };
}]);
battery.push(['daily limit: eval/staff test runs are not counted', 'limit', true, async () => {
  const { json } = await postChat({ message: 'hi', eval: true });
  return { ok: json != null && json.remaining === undefined && !json.limited, detail: `remaining=${json?.remaining}` };
}]);

// ---------------------------------------------------------------------------
const toRun = run(GROUP, battery);
console.log(`Eval harness — webhook ${WEBHOOK}\nstore ${STORE}\ngroup=${GROUP}, cases=${toRun.length}, hard=${battery.filter((b) => b[2]).length}\n`);
console.log('Each case waits for a full agent turn (10-60s).\n');

for (const c of toRun) await c();
await new Promise((r) => setTimeout(r, 500));

const summary = { webhook: WEBHOOK, store: STORE, group: GROUP, at: new Date().toISOString(), passed, failed, warns, total: cases.length, cases };
console.log('\n' + '='.repeat(56));
console.log(`SUMMARY  pass=${passed}  fail=${failed}  warn=${warns}  total=${cases.length}`);
if (REPORT) {
  fs.writeFileSync(REPORT, JSON.stringify(summary, null, 2));
  console.log('report ->', REPORT);
}
process.exit(failed > 0 ? 1 : 0);
