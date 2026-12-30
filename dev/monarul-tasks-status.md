# Monarul Islam tasks — implementation status

Updated 2026-12-22. Plan: `~/.commandcode/plans/perfecto-ai-monarul-tasks.md`.

## Done / hardened in code

| ID | Status | What changed / evidence |
|---|---|---|
| 6097 | Done | Dermatologist support in prompts, deterministic support reply, notebook, evals. |
| 6101 | Done | Live `profile_questions` has active `allergy` question. `build-main.mjs` now forces a bilingual no-product / consult-dermatologist reply when allergy=Yes comes from the profile form (not only when the text mentions allergy), clears cards/asks, and keeps the allergy=No guard. Eval cases added for form allergy Yes/No. |
| 6106 | Done | Offers tool returns active flash deals and named-deal products; evals cover it. |
| 6118 | Done | Live `store-settings` lookup + notebook delivery charges + eval. |
| 6107 | Done | Makeup/non-skincare skip skin quiz and have NO age verification/age restriction; ONLY skincare is 18+. Prompts, notebook seed, deterministic response gate and evals updated. Existing `profile_questions` age options are sufficient (Under 18 vs 18+). Update live `age-18-plus` / `serum-age-17` rows and add `non-skincare-no-age` in AI Ops (or `setup-notebook.mjs` adds missing rows). |
| 6117 | Done | Prompts + context now require product/brand/shade names and URLs to stay exactly as returned (English/Latin), no translation/transliteration. Eval case: Cica stays `Cica`, not `সিকা`. |
| guest-contact | Done | Guest contact gate (2026-12-30): before suggesting ANY product to a guest (`user_id` starting `tmp`), require Name (min 3 chars with a letter) and valid 11-digit BD phone (`01[3-9]\d{8}`; `+880`/`880`/spaces normalized); email optional. Deterministic hold of product blocks + `profile-questions` form in `build-main.mjs`, prompt rules in `prompts.js`, `name`/`phone`/`email` rows added via `setup-notebook.mjs`, reference widget validation, `WIDGET-CONTRACT.md`, and `profile` evals. |
| customers-dashboard | Done | Guest/customer name+phone+email exposed for AI Ops: merged `customer` object + flat fields on Prepare Input and Response outputs; `chat_customers` Data Table upserted by the `Save Customer` node every turn; logged-in numeric customers enriched via store `POST /api/v3/get-user-data`; readable through n8n Data Tables API / execution ingestion. |
| 6114 | Verify | Server/n8n TZ is Asia/Dhaka and daily limit uses Dhaka day. If the complaint was about admin/order timestamps, it belongs to the store repo. |

## Verification evals added (run after deploy)

- `catalog`: blush browse returns blush products without skin quiz (6131).
- `catalog`: price range 1000–2000 stays in range (6099); parser tests for `between 1000 and 2000`, `৳1000-৳2000`, `above 2000`.
- `catalog`: Cica product name stays English in a Bengali reply (6117).
- `search`: results are unique and relevant to the query (5906).
- `profile`: allergy form Yes/No, under-18 skincare blocked, makeup/non-skincare allowed with no age restriction or skin quiz (6101, 6107).
- `catalog`: product suggestions always use `product-grid`, never `product-carousel`.
- `support`: Naogaon ৳100, Dhanmondi ৳60, uncertain area gets both rates; social links case.
- Existing `cart` / `hitl` groups cover cart-add paths (6100); add the specific failing repro if still reported.
- Existing notebook evals cover delivery/return/authenticity answers (6102).

## Open / outside fastmart-ai

- **6133** — company founded 2018 and authorized distributors (Iunik, Imagic, Beauty Glazed, Phoera, Pink Flash, Focallure, Maange) added to notebook seed, support policies and evals. Deploy adds the new notebook rows and refreshes embeddings.
- **6094** — deferred separate plan with storefront (`page_context` contract).
- **6105** — AI conversationally offers optional phone/email when it makes sense (done in prompts); actual contact capture/storage and storefront persistence remain widget/storefront work.
- **6132** — social links added to AI policies/notebook/fallback; adding the TikTok link to the storefront website footer remains website work.

## 2026-12-22 follow-up requirements
- **Age policy (updated):** ONLY skincare is age-gated (18+). Makeup/lip/eye/nail/hair/body/fragrance need NO age verification or age restriction and never show the skin quiz. Prompts, notebook seed, response gate and evals updated.
- **Profile:** asked at most once; fields already known/answered are never re-asked. Product recommendations use the saved profile and include a short "based on your profile" line.
- **Guest contact:** orchestrator (+ cart checkout) optionally asks for phone/email only when it genuinely helps; never mandatory, never blocks the chat, never asked more than once.
- **Delivery charge by area:** new `tool-delivery-charge` workflow (`deliveryTool.json`) wired to support specialist. Looks up `/api/v3/cities` + `/api/v3/areas-by-city/{id}`: Dhaka City areas ৳60, all other cities (including Savar/Narayanganj/Tongi/Gazipur) ৳100; uncertain/not-sure asks get both rates explained indirectly. Deterministic support fallback in `build-main.mjs` uses the same lookup (no more ৳60 for Naogaon).
- **Product cards:** always `product-grid` (vertical), never `product-carousel` (`build-main.mjs` fixed).
- **Social links:** TikTok/Instagram/YouTube/Facebook added to support policies, notebook seed and deterministic fallback.

## Deploy checklist

1. Add/update the live notebook rows in perfecto-ai-ops (`age-18-plus`, `serum-age-17`, `non-skincare-no-age`, `social-links`, delivery lesson) — `node dev/setup-notebook.mjs` adds missing rows only. For the guest-contact gate, `node dev/setup-notebook.mjs` also adds the `name`, `phone` and `email` rows to `profile_questions` and the `guest-contact-required` notebook row; run it before deploying `sync.mjs`.
2. On n8n host: `git pull`, backup Postgres. First deploy must run `node dev/sync.mjs` directly (it creates the new `tool-delivery-charge` workflow before building specialists); after that `node dev/sync.mjs --check` works normally.
3. Run `node dev/test-catalog-search.mjs` and targeted `node dev/eval-harness.mjs --group ...` against the deployed store.
