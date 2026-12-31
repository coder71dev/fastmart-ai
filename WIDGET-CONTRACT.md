# Widget ⇄ n8n Contract (Spike Step 5)

Ends the spike: this is the agreed **webhook contract** the kept React widget will call instead of Laravel's `/widget/chat`. Fork work happens in `biz-buddy` (store repo — no auto-commits there).

---

## Endpoint

```
POST {N8N_BASE_URL}/webhook/spike/agent-chat
Content-Type: application/json
Authorization: Bearer {WEBHOOK_JWT_TOKEN}
```

- `N8N_BASE_URL` = where n8n is reachable from the browser.
  - Local: `http://localhost:5678`
  - VPS (Part 3): `https://ai.your-domain.com` behind a Caddy/nginx reverse proxy.
- **Always copy the exact URL from the Webhook node's "Production URL" field in the n8n editor.** n8n registers the path exactly as saved in the workflow (here: `spike/agent-chat`, no workflow-id prefix). If a future edit changes the path or adds a `webhookId`, n8n may register `{workflowId}/webhook/spike/agent-chat` instead — the node's Production URL field is the single source of truth.
- **`Authorization: Bearer <token>` is REQUIRED as of 2026-10-14.** The Webhook node uses n8n's JWT Auth (credential `fastmart Webhook JWT`, HS256/Passphrase, secret in `N8N_WEBHOOK_JWT_SECRET`). This is a **static shared secret, not per-user login** — one long-lived token, signed with that secret, gets embedded in every caller (the widget's `CFG.AUTH_TOKEN`, `dev/eval-harness.mjs`'s `AUTH_TOKEN`) the same way an API key would be. It stops casual scanners/bots hitting the raw webhook URL; it does **not** stop someone who reads the widget's own JS and extracts the token — that's an inherent limit of any client-embedded secret, not something JWT fixes. Missing token → `401 "No token provided"`; wrong signature → `403 "invalid signature"`. Mint a new token with the same secret (`node dev/create-webhook-jwt-cred.mjs` creates/updates the credential; see its comments for the token itself) if you ever need to rotate it — rotating means updating every caller at the same time, since there's only one token.
- **Verified live 2026-09-02**, re-verified **2026-10-12** and **2026-10-14** (JWT Auth added), against workflow `agent-chat (prod webhook)` (workflow id `oAlPFsGVYAlhZami`). The 2026-10-12 pass found `user_id` had become required (see below) and that `cart-add`'s URL had a typo breaking every add-to-cart call — both are now fixed in the live workflow and in `dev/build-main.mjs`.

## Request body

```jsonc
{
  "message": "find me a serum under 2000 taka",   // user text (falls back to "Hi" if omitted)
  "user_id": "tmp-widget-<uuid>",                   // REQUIRED — the workflow 400s with {"error":"user_id is required"} if missing
  "conversation_id": "tmp-widget-<uuid>",           // optional — the chat-memory key; falls back to user_id when omitted
  "profile": { "name": "Rahim", "phone": "01712345678", "email": "rahim@example.com", "skin": "Oily", "age": "25-34", "concern": "Acne", "budget": "Under Tk 1500", "gender": "female" }, // optional, quiz + guest contact; email and gender are optional
  "action": { "type": "variant-selected", "product_id": 100, "variant": "45ml", "quantity": 1 } // optional; resumes a human-in-the-loop step
}
```

`action` is how the widget answers a `variant-picker` / `approval` block (see **Human-in-the-loop** below). Omit it for a normal turn.

`user_id` must be minted and persisted by the widget itself. It owns the guest **cart** (`/api/v3/carts/{user_id}`) — this must be a *per-browser* (or per-account) value; reusing one fixed id across different customers shares their guest cart.

`conversation_id` owns the **chat memory** partition (PG Memory's session key) — it is a SEPARATE identity from `user_id`, not an alias for it. The demo widget (`perfecto-ai-demo.html`) mints ONE stable `user_id` per browser (localStorage `perfecto_user_id`, set once in `boot()`) that every saved conversation shares, and a DIFFERENT `conversation_id` per conversation (its existing `cid`, one per entry in the history drawer) — so the cart is the same no matter which chat thread is open, but each thread keeps its own agent memory. Any caller follows the same shape: a stable `user_id` per customer/account (so the same cart follows them everywhere) and a fresh `conversation_id` per chat thread, or every thread collapses into one shared memory session — verified live 2026-10-24 as a real bug before this fix (`conversation_id` used to be read nowhere in the workflow and the memory key was hardcoded to `user_id`). When `conversation_id` is omitted, it falls back to `user_id`. The response always echoes back whichever value was actually used.

## Response (HTTP 200, `application/json`)

```jsonc
{
  "reply": "string",                 // agent text (mirror of $fromAI('output'))
  "conversation_id": "string",       // exact echo of the `user_id` sent in the request
  "blocks": [ ...OutputBlock... ],   // may be empty array
  "suggestions": ["string", ...],    // optional; guided next-step chips (<=3 shown)
  "customer": { "user_id": "tmp-widget-<uuid>", "name": "Rahim", "phone": "01712345678", "email": "rahim@example.com", "skin": "Oily", "age": "25-34", "concern": "Acne", "budget": "Under Tk 1500", "gender": "", "is_guest": true, "contact_ready": true },
  "customer_name": "Rahim", "customer_phone": "01712345678", "customer_email": "rahim@example.com",
  "token_usage": null,               // reserved; see note below
  "remaining": 17,                   // optional; messages this customer has left today (absent = not counted)
  "limited": true                    // only on the daily-limit reply; reply then holds the polite limit message
}
```

- **Daily message limit (2026-11-01).** Each `user_id` may send `daily_limit` messages per Dhaka calendar day (n8n Data Table `bot_settings`, default 20, edited from perfecto-ai-ops). Past the limit the turn returns HTTP 200 with `limited: true`, `remaining: 0`, empty `blocks`, and the staff-written limit message in `reply` — no LLM call. Simple facts marked "free after limit" in the staff notebook are still answered. Requests with `"eval": true` (eval harness, perfecto-ai-ops auto-tests) and `user_id`s starting `ops-test-` are never counted. **The shared-IP backup cap is DISABLED (2026-11-08):** `ip:<address>` rows are still written to `daily_usage` but not enforced (`IP_CAP_ENABLED = false` in `dev/build-notebook-tools.mjs`), because customers on one public IP (family, office, mobile-carrier NAT) blocked each other. Per-customer `user_id` is the only enforced daily limit.

- `suggestions` is **optional**. When present, the widget renders them as the "Suggested next steps" chips under the reply and they take precedence over the client-derived ones. When absent, the widget derives contextual chips from the turn's blocks and the customer's profile, so every reply still offers a clear next step. A legacy `chips` array is also accepted.

- **No token streaming, no inline approvals.** The widget waits for the full body (plain `response.json()`), shows a spinner meanwhile.
- `token_usage` is **always `null`** — re-verified on n8n `2.40.5` (2026-09-22, the current `latest` image) and it was `null` on `2.37.6` before that, so it is a platform limit rather than a bug we can fix in the workflow: the Agent node's output is only `{output, intermediateSteps}` (this version never emits `tokenUsage`), and n8n's expression data proxy cannot read the `ai_languageModel` sub-node that actually holds the per-call usage — `$('OpenAI Chat Model')`, `$node[...]` and `.all()`/`.first()` all throw `No data found from 'main' input`. The field is kept in the response so a future n8n that does expose it needs no contract change. **For real per-turn cost, read n8n's own Postgres** (`metadata.tracing['llm.tokens.in'|'out']` per execution), which is what `dev/prod-bench.mjs` does — it sums the orchestrator **and** its child specialist executions.
- **Customer contact exposure (AI Ops):** the response carries `customer`, `customer_name`, `customer_phone`, `customer_email` (guest values from the profile form; for logged-in numeric `user_id`s filled from the store's `POST /api/v3/get-user-data` when available). The same `customer` object and flat fields are on the main workflow's `Prepare Input` execution output, and every turn upserts the latest row into the `chat_customers` n8n Data Table (columns: `user_id, name, phone, email, skin, age, concern, budget, gender, allergy, is_guest, contact_ready, last_conversation_id, last_question, last_seen`) via the `Save Customer` node — readable through n8n's Data Tables REST API (`GET /api/v1/data-tables`, then `GET /api/v1/data-tables/{id}/rows`) and execution-data ingestion.
- **Profile corrections in chat:** the caller's `profile` is client-managed, so an earlier profile-form answer (e.g. `allergy: "Yes"`) can ride along after the customer corrects it in the message ("no allergy", "amr allergy nai", "allergy nei", Bangla "এলার্জি নেই"). The workflow treats the latest words as authoritative: it clears the allergy field for that turn, reads/writes the cleared state in `chat_customers.allergy` (`Load Customer` + `Save Customer`) so later turns do not re-trigger the allergy safety rule, and the allergy safety guard ignores the stale profile `Yes` when the message negates it. Typing a positive allergy statement or submitting the profile form with `allergy=Yes` sets it back to `Yes`.
- `reply` may be empty when `blocks` is non-empty (a blocks-only turn, e.g. cart table).
- `blocks` types are the widget's existing `OutputBlock` union:
  `product-grid` | `product-carousel` | `comparison` | `category-carousel` | `rich-text` | `info-cards` | `chips` | `cart-table` | `checkout` | `order-status` | `variant-picker` | `approval` | `profile-questions` | `routine`.
  Note (2026-12-22): product recommendations are always emitted as `product-grid` (vertical grid); `product-carousel` is retired and no longer emitted.

### `routine` (a full skincare routine/regimen, split by time of day)

Emitted instead of `product-grid`/`product-carousel` when the customer asks for a full routine or regimen (not a single product) — e.g. "build me a routine", "what should my morning and night routine look like". Replaces the old plain-text Morning/Night list with a structured block so the UI can render numbered steps with a product image, step role and time-of-day icon per step (see the reference mock the FE team was given — numbered circle, product thumbnail, role label + brand/name, sun/moon icon, chevron, with a Morning/Night tab toggle above the list).

```jsonc
{ "type": "routine",
  "morning": [
    { "step": 1, "role": "Cleanser", "product": { "id": 101, "name": "Toleriane Hydrating Gentle Cleanser", "brand": "La Roche-Posay", "price": 1450, "image": "uploads/all/file_a.jpg", "in_stock": true, "...": "rest of the same ProductCardData shape as product-grid" } },
    { "step": 2, "role": "Toner", "product": { "id": 102, "name": "Heartleaf 77% Soothing Toner", "brand": "Anua", "...": "..." } },
    { "step": 3, "role": "Serum", "product": { "id": 103, "name": "Niacinamide 10% + Zinc 1%", "brand": "The Ordinary", "...": "..." } },
    { "step": 4, "role": "Moisturizer", "product": { "id": 104, "name": "Water Bank Cream", "brand": "Laneige", "...": "..." } },
    { "step": 5, "role": "Sunscreen", "product": { "id": 105, "name": "Relief Sun: Rice + Probiotics SPF 50+ PA++++", "brand": "Beauty of Joseon", "...": "..." } }
  ],
  "night": [
    { "step": 1, "role": "Cleanser", "product": { "id": 101, "...": "same product object as morning's step 1 — most steps repeat between times" } },
    { "step": 2, "role": "Toner", "product": { "id": 102, "...": "..." } },
    { "step": 3, "role": "Serum", "product": { "id": 103, "...": "..." } },
    { "step": 4, "role": "Moisturizer", "product": { "id": 104, "...": "..." } }
  ]
}
```

- `morning`/`night` are each an ordered array of steps; either can be empty (but not both — the block is only emitted when at least one has a step). `step` is 1-based and local to its own array (morning and night each number from 1).
- `role` is the agent's own short label for what the product is for ("Cleanser", "Toner", "Serum", "Moisturizer", "Sunscreen", "Treatment", …) — free text, not an enum, since a specific routine can call for a step type the examples above don't cover.
- `product` is the **exact same `ProductCardData` shape** `product-grid`/`product-carousel` already use (id, name, brand, price, image, rating, in_stock, variants, …) — re-fetched live from the store the same way, so it's ground truth, not the agent's own copy. The same product commonly appears in both `morning` and `night` with the same `id` (e.g. cleanser/toner/moisturizer used both times) — the FE can key on `product.id` to dedupe lookups if useful, but each step is a fully independent object.
- Only in-stock products are included; a step whose product sold out between search and this block being built is silently dropped rather than shown as unbuyable.
- A routine turn's `suggestions` behave like any other recommendation turn (not suppressed) — e.g. "Add the full routine to my cart" is a reasonable chip.
- Verified via `node dev/eval-harness.mjs --group routine`.

### `checkout` (customer wants to complete their purchase)

Emitted when the customer says they're ready to checkout/pay/place the order, from a non-empty cart. This app's job stops at the signal — where or how to actually send the customer to checkout (a storefront URL, a native screen, merging the guest cart into a session, anything else) is entirely the caller's decision; this workflow does not build or return a checkout URL.

```jsonc
{ "type": "checkout", "items": [ { "key": "127985", "product_id": 765, "variation_id": null,
    "name": "Dot & Key 10% Vitamin C+E Super Bright Face Serum", "variant_name": null, "price": 1050, "quantity": 1 } ],
  "total": 1050, "count": 1 }
```

Same `items`/`total`/`count` shape as `cart-table` (re-read live from the store, ground truth), so the caller never has to cross-reference another block. A checkout turn's reply still renders its own `cart-table` block too — the agent only needs to emit `[BLOCK checkout]`; the workflow shows both from a single cart read. `suggestions` is always empty on a checkout turn (same reasoning as `variant-picker`/`approval`: the next step is already the block itself).

The block also carries the attribution fields the caller needs when it places the order:

```jsonc
{ "type": "checkout", "items": [ … ], "total": 1050, "count": 1,
  "order_source": "AI_CHAT",
  "ai_session_id": "tmp-widget-<uuid>",       // the guest cart id
  "ai_conversation_id": "tmp-widget-<uuid>" } // the chat-memory key
```

When the customer proceeds, the caller places the order through the store API
(`POST /api/v3/order/store`) with `order_source: "AI_CHAT"` — that value is what
the AI OPS orders report counts. `ai_session_id` / `ai_conversation_id` are optional;
send them only if the store keeps them, so an order can be traced back to its chat.

**Caveat (verified against the store's own code, not guessed):** the chat's guest cart is written via the store's API with an explicit `user_id` param (`tmp-widget-<uuid>`), but the storefront's own web checkout flow (`CartController`) keys off `session()->get('temp_user_id')` — a value the store mints into the browser's own session, unrelated to the chat's guest id. There is currently no store-side route that adopts a given guest id into that session. A caller that just redirects to the storefront's `/checkout` page as-is will see an empty cart, not the one shown in chat — bridging that (a store-side change, or the caller's own cart-transfer call) is explicitly out of this app's scope per the above, but worth knowing before wiring up a redirect.

#### Reference checkout integration (demo)

`perfecto-ai-demo.html` (local: `http://127.0.0.1:8888/perfecto-ai-demo.html`)
implements the handoff end to end for the storefront team:

1. The `checkout` block renders a **Continue to checkout** button.
2. The customer fills name, phone, address and country/state/city/area. No login or registration.
3. `POST /api/v3/validate-data` with `name`, `phone`, `temp_user_id = ai_session_id`; the store
   creates or finds the guest customer (`TempUser` maps the chat cart to it) and sends an OTP.
4. `POST /api/v3/verify-phone` with the phone + OTP returns the guest access token.
5. The demo creates or reuses the authenticated shipping address, attaches it to the cart with
   `POST /api/v3/update-address-in-cart`, and places the order with
   `POST /api/v3/order/store` (guest token, `user_id`, **`order_source: "AI_CHAT"`**). The
   store's `temp_user_id` mapping merges the chat guest cart and marks the order guest.

The store's `guest_order_activation` setting must be on. A live storefront can use this guest
flow or its existing customer session, but it must merge the chat guest cart and send
`order_source: "AI_CHAT"` on the order call.

### `order-status` (order tracking)

Emitted when the order specialist finds an order. **It carries no personal data** — the specialist strips identity before building it, so the customer's name, phone, email and address never leave the n8n host:

```jsonc
{ "type": "order-status", "order": {
  "code": "TEST2026080810292989",
  "placedAt": "08-08-2026",
  "status": "pending",              // store delivery_status -> drives the progress stepper
  "statusLabel": "Order Placed",
  "paymentStatus": "unpaid", "paymentStatusLabel": "Unpaid", "paymentMethod": "Sslcommerz Payment",
  "shippingType": "Home Delivery", "shippingMethod": "Pathao",
  "eta": "1-2 business days",
  "itemCount": 1, "subtotal": 1900, "shippingCost": 60, "discount": 0, "tax": 0, "total": 1960,
  "items": [ { "name": "Anua Peach 77 Niacin Essence Toner", "variant": null, "quantity": 1, "price": 1900, "image": "uploads/all/1(31).jpg" } ]
} }
```

The widget maps `status` onto a 5-step fulfilment flow (Order Placed → Confirmed → **Packaging** → Out for Delivery → Delivered; `cancelled`/`returned`/`failed` render as a terminal state). Keep that map in step with the store's own `delivery_status` values — they are the store's, not ours (`pending`, `confirmed`, `hold`, `packaging`, `picked_up`, `on_the_way`, `shipped`, `delivered` — confirmed against the `orders` table). The ETA line is hidden once the order is delivered or terminal.

### `profile-questions` (the in-chat skin quiz + required guest contact)

> **Changed 2026-12-30:** before suggesting **any** product, a guest (`user_id` starting `tmp`) must provide **Name** (minimum 3 characters, must include a letter) and a valid **11-digit Bangladeshi phone number** (`01[3-9]\d{8}`, e.g. `01712345678`; spaces/hyphens and `+880`/`880` prefixes are normalized). **Email is optional.** Until Name and Phone are valid in `profile`, the workflow holds all product blocks (product-grid/routine/comparison/deal product lists) and returns this form with the missing guest fields. Cart actions (view/add a named item/remove/checkout), support/order and greeting turns are exempt. A non-guest caller (account `user_id` not starting `tmp`) skips the guest contact fields.
>
> **Changed 2026-11-01 (client review):** for SKINCARE, staff always ask before suggesting, so when skin type or age is unknown the turn returns this block with **no product cards** (makeup, hair, body and fragrance are not held back by the skin quiz, but guests still need Name + Phone first). `age` is a new field (`field_key: "age"`).

Emitted on a product-recommendation turn when guest contact is missing/invalid, or when the orchestrator decides some of **skin type / age / concern / budget** aren't known yet — from `CURRENT SHOPPING CONTEXT`'s saved profile or anything the customer already said this conversation. When skin type and age are already known, the skin fields never block a recommendation; guest contact always does for a guest.

```jsonc
{ "type": "profile-questions",
  "fields": [
    { "key": "name", "label": "Your name", "type": "text", "options": [], "required": true, "placeholder": "Your name" },
    { "key": "phone", "label": "Phone number (11 digits)", "type": "text", "options": [], "required": true, "placeholder": "01XXXXXXXXX" },
    { "key": "email", "label": "Email (optional)", "type": "text", "options": [], "required": false, "placeholder": "you@example.com (optional)" },
    { "key": "skin", "label": "What's your skin type?", "type": "select", "options": ["Oily", "Dry", "Combination", "Sensitive", "Normal"] },
    { "key": "concern", "label": "What's your main concern?", "type": "select", "options": ["Acne", "Dark spots", "Dryness", "Aging", "Dullness"] }
  ],
  "submitLabel": "Continue" }
```

- The agent never writes this JSON itself — it only decides *which* built-in fields are missing, as a `META_PROFILE_ASK: ["skin type", "concern", "budget"]` footer line (allowed values: `name` | `phone` | `skin type` | `age` | `concern` | `budget`). The workflow's Code node turns that into the block above.
- `fields` (label wording, `type`, `options`) are **not hardcoded** — they're read live from an n8n Data Table ("Profile Questions Table") keyed by `field_key` (`name` | `phone` | `email` | `skin` | `age` | `concern` | `budget` plus any staff-added key such as `allergy`), ordered by `sort_order`, so an admin can add, reword, or remove a question from n8n's own Data Tables UI with no code change or redeploy. Whenever the form is shown, every active row is included — the built-in fields the agent asked for plus any other active field not already answered (e.g. `allergy`), and already-answered fields are skipped. Guest contact rows (`name`/`phone`/`email`) are shown only to guests and only while contact is incomplete. They use `type: "text"` with a `placeholder`; a caller may render `phone` as `inputmode="tel"` / `type="tel"` and `email` as `type="email"` based on `key` (validation is still server-side). A `key: yes` answer for an allergy field is treated like the customer saying they have an allergy (no products; notebook golden rules apply). If a wanted field has no row in the table (table missing, empty, or incomplete), that field is silently dropped from `fields`, and if none end up with a row, the block isn't emitted at all — the agent's own prose question (plain text, no block) still covers it, so a misconfigured table degrades gracefully rather than breaking the turn.
- **Validation:** the caller should validate before submitting (name ≥ 3 chars with a letter; phone normalizes to 11 digits `01[3-9]\d{8}`; email optional but if provided must look like an email). The workflow validates again server-side: an invalid/missing name or phone re-holds products and re-emits the form for only the invalid field(s).
- `suggestions` is empty on a turn that emits this block (same reasoning as `variant-picker`/`approval` — the form itself is the next step).

#### What the widget sends back

The tap posts a normal turn with all answered fields at once:

```jsonc
{ "type": "profile-answers", "answers": { "name": "Rahim", "phone": "01712345678", "email": "rahim@example.com", "skin": "Oily", "concern": "Acne", "budget": "Under Tk 1500" } }
```

The workflow merges **every** `answers` key straight into the saved customer profile (same shape/keys as the request body's own `profile` field — see above; any custom field key rides along, not only the built-in/guest keys) before the agent's context is built, so `CURRENT SHOPPING CONTEXT` already reflects the new answers on the resumed turn (Name/Phone/Email have fixed slots; other extras appear as `| Allergy: Yes` etc.). If Name and Phone are valid and the needed profile fields are present, the agent proceeds straight to the recommendation and does not re-ask; if a required guest field is still missing or invalid, the workflow holds product blocks and re-emits this form for just the missing/invalid field(s).

## Human-in-the-loop (variant-picker / approval)

Two things pause a cart action and hand it to the customer. Both work the same way: the agent ends its turn with a blocks-only answer, the widget renders buttons, and the customer's tap starts the **next** turn carrying an `action` that resumes the exact call. The cart tool does not run until the customer acts.

This is the in-widget equivalent of n8n's *Human review for tools*. n8n's own version needs an external channel (Slack/Telegram/…); here the customer is the reviewer, inside the widget.

### When the agent asks

| Situation | Block | META footer the agent emits |
|---|---|---|
| Product has size options and the customer hasn't chosen one | `variant-picker` | `META_VARIANT_PRODUCT_ID: <id>` + `[BLOCK variant-picker]` |
| Not a clear single-product buy (ideas / "add some random products"), 2+ products at once, or it would replace the cart | `approval` | `META_APPROVAL_JSON: {…}` + `[BLOCK approval]` |

A single product the customer clearly names and asks to buy is added directly — no gate. The agent prompt carries the exact rules.

### Blocks

```jsonc
// variant-picker — options are re-fetched live from /api/v3/products/{id} (ground truth)
{ "type": "variant-picker", "productId": 100, "productName": "Sheglam Good Grip Hydrating Primer",
  "image": "uploads/all/file_xxx.jpg",
  "options": [ { "name": "15ml", "price": 700, "qty": 5 }, { "name": "45ml", "price": 1250, "qty": 4 } ] }

// approval — items are exactly the cart-add(s) the agent will run on approve
{ "type": "approval", "action": "cart-add", "summary": "Add 2 items to your cart",
  "items": [ { "product_id": 100, "name": "Sheglam Good Grip", "variant": "45ml", "quantity": 1, "price": 1250 } ],
  "approveLabel": "Add to cart", "denyLabel": "Cancel" }
```

### What the widget sends back

The tap posts a normal turn with a structured `action` (same `conversation_id`, so the cart and memory stay put):

```jsonc
// a variant option was tapped -> the agent calls cart-add with these exact values
{ "type": "variant-selected", "product_id": 100, "variant": "45ml", "quantity": 1 }

// approve / decline -> the agent runs (or skips) each item in `items`
{ "type": "approval", "decision": "approve", "action": "cart-add",
  "items": [ { "product_id": 100, "name": "Sheglam Good Grip", "variant": "45ml", "quantity": 1 } ] }
{ "type": "approval", "decision": "decline", "items": [ … ] }
```

The workflow's `Prepare Input` node turns `action` into a `CUSTOMER ACTION: …` line in the agent's context, so the resumed turn executes the add verbatim instead of re-deciding. On decline the agent acknowledges and adds nothing.

> **Verified live 2026-09-28:** variant-selected → store line `Sheglam Good Grip (15ml) @700`; approve → `(45ml) @1250`; decline → no cart change. `node dev/eval-harness.mjs --group hitl` covers all three.

## Guest cart plumbing (verified in Step 2)

The widget's cart IS the store's guest cart. Cart identity is `user_id` (stable per browser), not `conversation_id`:

- `user_id` `tmp-widget-<uuid>` → guest cart `user_id=tmp-widget-<uuid>` (store's `is_guest_user` middleware reads `tmp*` as `temp_user_id`). One stable id per browser, shared across every conversation in the history drawer, so the cart never changes when switching chats.
- `conversation_id` keys chat memory only (PG Memory). Each conversation keeps its own, so switching chats switches the agent's memory but not the cart.
- n8n **echoes** `conversation_id` back (see above). If the widget doesn't send one, n8n falls back to `user_id`.

## Blocks JSON helpers (what the agent can emit)

The agent (system prompt) can end its answer with **block markers** the workflow's Code node turns into `blocks`. Full-build enriches these (price-guard copy of `richTextTotalMismatch`); the spike supports two of the widget's block types:

- `[BLOCK product-grid]` → `{type:'product-grid', products:[...]}`
- `[BLOCK cart-table]` → `{type:'cart-table', items:[...]}`

Products in blocks come from the store search result; cart-table items are mapped from the store's cart read-back.

---

## File inventory (this spike)

| File | Purpose |
|---|---|
| `wf4-agent-chat.json` | **Production** workflow: Webhook `spike/agent-chat` → Prepare Input → **Tools Agent** (v2, Gemini) with `search-products` + `get-cart` tools | → Response (contract JSON). **Live-verified** 2026-09-02. Notes: tool URLs are hardcoded to the local store (n8n's tool sandbox denies `{{ $env }}`); system instructions live in Options → System Message; blocks are built from the Agent's `intermediateSteps` observations. Agent-level **add-to-cart is deferred to full build** (JSON-body `$fromAI` schema broke Gemini in Step 4). |
| `wf5-test-bucket.json` | **Test-bucket** helper workflow (immediate webhook round-trip check) — optional |
| `scratchpad-verify.mjs` | Fires test conversations (product search, product-grid blocks, cart view) at the webhook URL and prints `reply` + `blocks` + timing. Usage: `node scratchpad-verify.mjs [webhook-url]` (defaults to `http://localhost:5678/webhook/spike/agent-chat`) |

The widget fork (in `biz-buddy`, `storefront-widget.tsx`) POSTs `{message, user_id, conversation_id, profile?}` to this webhook by default and renders `{reply, blocks}` as an `answer` bubble. Set `window.__PERFECTO_CHAT_MODE = 'laravel'` on the host page to keep the old SSE brain; override the URL via `window.__PERFECTO_N8N_CHAT_WEBHOOK`.

### How to see it in a browser (verify the widget fork)

1. Start the stack: `docker compose up -d` in `biz-buddy` (app/web/postgres/redis) **and** in `fastmart-ai` (n8n already up). 
2. Rebuild the widget asset from biz-buddy: `docker compose exec node npm run build`.
3. Open the widget page (`http://localhost:8000/widget` per biz-buddy `.env` `APP_URL`) or the page that embeds `biz-buddy-widget.js`.
4. Type "find me a serum under 2000 taka" → expect a real product answer + product grid; "what is in my cart" with a guest cart → expect a cart table.
5. Browser DevTools → Network → the POST to `localhost:5678/webhook/spike/agent-chat` should be 200 and show the contract JSON.

### How to update the workflow in n8n after changing this JSON

n8n's Public API key for this project is read-only (`workflow:list`). To apply a changed `wf4-agent-chat.json`: open the workflow in the editor → menu (⋮) → **Import from File…** → pick the new JSON → Save. (Import into the *same* workflow replaces its nodes; the Active toggle stays.)