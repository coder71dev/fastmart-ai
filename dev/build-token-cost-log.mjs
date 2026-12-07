// Builds the "token-cost-log" workflow — a running, real log of actual
// Gemini/Command Code token usage and cost for every real customer turn.
//
// WHY THIS EXISTS, NOT AN IN-WORKFLOW Set/Code NODE: build-main.mjs's own
// RESPONSE_CODE already documents (and this was re-confirmed live
// 2026-10-22) that the AI Agent node's own output is just
// {output, intermediateSteps} — it never emits tokenUsage, and n8n's data
// proxy cannot reach the ai_languageModel sub-node where the real per-call
// usage lives: every accessor ($('Gemini Model'), $node[...], .all()/.first())
// throws "No data found from main input". There is no in-workflow fix on
// this n8n version.
//
// So this reads it back OUT-OF-BAND instead, the same way dev/prod-bench.mjs
// already does from a shell script — except this runs as its own recurring
// n8n workflow instead of something a human has to remember to run. It
// queries n8n's OWN execution_entity/execution_data tables directly, which
// live in the SAME database the "fastmart Postgres (fastmart_ai DB)"
// credential already points at (confirmed live 2026-10-19 in
// quality-eval-schema.sql's own header — that credential's real database is
// fastmart_n8n, the name is just a friendly label). No new credential
// needed.
//
// Covers the orchestrator (agent-chat) AND all 4 specialist sub-workflows —
// each specialist call is its OWN n8n execution with its OWN Gemini call,
// easy to miss if you only look at the orchestrator (found live 2026-10-22:
// a single "add to cart" turn's real cost was the orchestrator's 7,297
// tokens PLUS another 2,714 tokens from the product_discovery specialist it
// called, in a completely separate execution record).
//
// Cache credit: Google's implicit prompt cache only shows up on a
// tool-calling turn's FIRST call, inside that call's own
// intermediateSteps[0].action.messageLog[0].kwargs.usage_metadata
// .input_token_details.cache_read — and only when it actually hit (not
// guaranteed, see memory/project_gemini_cache_not_recoverable.md). Logged
// as cached_tokens when present, left null otherwise; never guessed.
//
// Pricing: only gemini-3.5-flash-lite's real published rate is known
// (ai.google.dev/gemini-api/docs/pricing, checked 2026-10-22). A turn that
// ran on Command Code/DeepSeek logs real token counts but cost_usd stays
// null rather than guessing a rate that was never confirmed.
//
// First-time setup (once per instance):
//   node dev/build-token-cost-log.mjs && ALLOW_NEW_WORKFLOW=1 node dev/deploy.mjs dev/out/tokenCostLog.json
//   (drop ALLOW_NEW_WORKFLOW=1 for later redeploys — same pattern as quality-eval)
// The workflow creates its own table on every run (CREATE TABLE IF NOT
// EXISTS, see the "Ensure Table" node below) — dev/token-cost-log-schema.sql
// is kept only as the readable reference for what that statement does, not
// a separate manual step.
//
// Standalone, like quality-eval: not part of sync.mjs's chain, reads
// execution history read-only, never touches agent-chat or the specialists.
import fs from 'node:fs';
import { stableId } from './node-id.mjs';

const OUT = 'dev/out';
let credConfig = {};
try { credConfig = JSON.parse(fs.readFileSync('.n8n-credentials.json', 'utf8')); } catch {}
const PG_CRED_NAME = process.env.PG_CRED_NAME || credConfig.PG_CRED_NAME || 'fastmart Postgres (fastmart_ai DB)';
const PG_CRED_ID = process.env.PG_CRED_ID || credConfig.PG_CRED_ID || 'EsaKbJSqeQFEMuwd';
const PG_CRED = { id: PG_CRED_ID, name: PG_CRED_NAME };

// The 5 workflow NAMES this logs — agent-chat + its 4 specialists. Resolve
// them by name at query time, never by id: when n8n recreates a workflow
// (archive/recreate, delete+recreate, a new deploy), its id changes but its
// name does not. Hardcoded ids silently stop seeing new executions.
const WORKFLOW_NAMES = [
  'agent-chat (prod webhook)',
  'specialist-product-discovery',
  'specialist-cart',
  'specialist-orders',
  'specialist-support',
];

// Optional Google Sheets copy of every new log row. Postgres stays the source
// of truth: the Sheet step runs AFTER Insert Log Row and only receives the rows
// that insert actually wrote (ON CONFLICT DO NOTHING returns none for a
// duplicate), so a retried batch can never double-write the Sheet. Leave
// TOKEN_SHEET_URL unset and the workflow builds exactly as before - no Sheet
// steps - so a deploy on an instance without the setting keeps logging to
// Postgres instead of failing on a blank document id.
//
// The production Sheet ("Perfecto AI - Cost Summary", checked 2026-10-29) has
// one tab per month named YYYY-MM whose header row is exactly the
// token_cost_log column names, plus a Summary tab. So rows go to the month tab
// of their own started_at (Asia/Dhaka, the instance's GENERIC_TIMEZONE), with
// the raw column names, and the tab is created on the first run of a month.
// Optional AI OPS push: set AIOPS_WEBHOOK_URL + AIOPS_WEBHOOK_SECRET (from
// `php artisan aiops:setup-token-push` on the AI OPS instance) in the n8n
// .env and recreate n8n. Each inserted row is then POSTed to AI OPS as a
// signed usage.recorded event. Unset either value and the push is skipped;
// Postgres and the Sheet keep working unchanged.
const SHEET_URL = process.env.TOKEN_SHEET_URL || credConfig.TOKEN_SHEET_URL || '';
const SHEET_COLUMNS = ['execution_id', 'parent_execution_id', 'workflow_name', 'mode', 'status', 'started_at', 'stopped_at', 'provider', 'model', 'input_tokens', 'cached_tokens', 'output_tokens', 'total_tokens', 'cost_usd'];
const SHEETS_CRED = {
  id: process.env.SHEETS_CRED_ID || credConfig.SHEETS_CRED_ID || 'mHnsWMe8svjYfKaa',
  name: process.env.SHEETS_CRED_NAME || credConfig.SHEETS_CRED_NAME || 'Google Sheets account',
};

const node = (o) => ({ id: o.id || stableId(o.name), disabled: false, ...o });
const pos = (x, y) => [x, y];

const ENSURE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS token_cost_log (
  id                   SERIAL PRIMARY KEY,
  execution_id         INTEGER NOT NULL UNIQUE,
  parent_execution_id  INTEGER,
  workflow_name        TEXT NOT NULL,
  mode                 TEXT,
  status               TEXT,
  started_at           TIMESTAMPTZ,
  stopped_at           TIMESTAMPTZ,
  provider             TEXT,
  model                TEXT,
  input_tokens         INTEGER,
  cached_tokens        INTEGER,
  output_tokens        INTEGER,
  total_tokens         INTEGER,
  cost_usd             NUMERIC(10,6),
  user_id              TEXT,
  conversation_id      TEXT,
  logged_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE token_cost_log ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE token_cost_log ADD COLUMN IF NOT EXISTS conversation_id TEXT;
CREATE INDEX IF NOT EXISTS token_cost_log_started_at_idx ON token_cost_log (started_at);
CREATE INDEX IF NOT EXISTS token_cost_log_parent_idx ON token_cost_log (parent_execution_id);
CREATE INDEX IF NOT EXISTS token_cost_log_user_idx ON token_cost_log (user_id, started_at);
CREATE OR REPLACE VIEW token_cost_message AS
SELECT
  COALESCE(parent_execution_id, execution_id) AS message_execution_id,
  MIN(started_at)                              AS started_at,
  MAX(stopped_at)                              AS stopped_at,
  MAX(user_id)                                 AS user_id,
  MAX(conversation_id)                         AS conversation_id,
  COUNT(*)                                     AS model_calls,
  COUNT(DISTINCT workflow_name)                AS workflows,
  SUM(input_tokens)                            AS input_tokens,
  SUM(cached_tokens)                           AS cached_tokens,
  SUM(output_tokens)                           AS output_tokens,
  SUM(total_tokens)                            AS total_tokens,
  SUM(cost_usd)                                AS cost_usd
FROM token_cost_log
GROUP BY COALESCE(parent_execution_id, execution_id);
`.trim();

const CLEANUP_SQL = `
DELETE FROM token_cost_log
 WHERE started_at IS NOT NULL AND started_at < now() - interval '30 days';
DELETE FROM token_cost_log
 WHERE started_at IS NULL AND logged_at < now() - interval '30 days';
`.trim();

// Specialist executions run in their own n8n execution, so their own run data
// has no Prepare Input. Once the parent agent-chat row is inserted, copy the
// session identity down to every child row that is still missing it.
const BACKFILL_SESSION_SQL = `
UPDATE token_cost_log c
   SET user_id = p.user_id,
       conversation_id = p.conversation_id
  FROM token_cost_log p
 WHERE c.parent_execution_id = p.execution_id
   AND c.user_id IS NULL
   AND p.user_id IS NOT NULL;
`.trim();

const READ_SQL = `
WITH current AS (
  SELECT DISTINCT ON (name) id, name
  FROM workflow_entity
  WHERE name IN (${WORKFLOW_NAMES.map((n) => `'${n.replace(/'/g, "''")}'`).join(',')})
    AND COALESCE("isArchived", false) = false
  ORDER BY name, "updatedAt" DESC
)
SELECT e.id, e.mode, e."workflowId", w.name AS workflow_name, e.status, e."startedAt", e."stoppedAt", ed.data
FROM execution_entity e
JOIN current w ON w.id = e."workflowId"
JOIN execution_data ed ON ed."executionId" = e.id
WHERE NOT EXISTS (SELECT 1 FROM token_cost_log t WHERE t.execution_id = e.id)
ORDER BY e.id ASC
LIMIT 500
`.trim();

// Decodes n8n's execution_data.data — plain JSON, or n8n's "flatted" array
// form ([rootRef, ...pool], refs are stringified pool indices). Memoized by
// pool index (NOT the naive re-expand-every-reference version dev/prod-bench.mjs
// uses) — a real production row's references are shared across many spots
// (the same long system-prompt string referenced by several LLM calls'
// messageLog), and re-expanding each reference fresh on every occurrence
// blows up combinatorially instead of linearly. Confirmed live 2026-10-22:
// the naive version made one single execution's resolve alone exceed 16MB
// and crash this node's own batch. The memo also doubles as cycle
// protection (a reference that points back into its own expansion resolves
// to undefined instead of recursing forever).
const EXTRACT_CODE = `
// Pricing: per 1M tokens, aligned with the AI Studio bill for
// gemini-3.5-flash-lite (effective ~$0.24 in / ~$1.50 out; cached ~$0.03).
// The AI OPS connector trusts cost_usd when present, so this must agree with
// the registry or the report's "token value" and its reprice command disagree.
const PRICING = { 'gemini-3.5-flash-lite': { in: 0.24, cached: 0.03, out: 1.50 } };
function resolve(table) {
  const memo = new Map();
  function res(v) {
    if (typeof v === 'string' && /^\\d+$/.test(v)) {
      const n = +v;
      if (n >= table.length) return v;
      if (memo.has(n)) return memo.get(n);
      memo.set(n, undefined);
      const out = res(table[n]);
      memo.set(n, out);
      return out;
    }
    if (Array.isArray(v)) return v.map(res);
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(v)) o[res(k)] = res(val);
      return o;
    }
    return v;
  }
  return res(table[0]);
}
const out = [];
for (const item of $input.all()) {
  const row = item.json;
  let root;
  try {
    const parsed = typeof row.data === 'string' ? JSON.parse(row.data) : row.data;
    root = Array.isArray(parsed) ? resolve(parsed) : parsed;
  } catch (err) {
    continue; // unparseable or pathological this run - not inserted, so the next run retries it
  }
  try {
    const runData = (root && root.resultData && root.resultData.runData) || {};
    const agentRuns = runData['AI Agent'] || [];
    let inTok = 0, outTok = 0, cachedTok = null;
    for (const run of agentRuns) {
      const t = run && run.metadata && run.metadata.tracing;
      if (t) { inTok += Number(t['llm.tokens.in']) || 0; outTok += Number(t['llm.tokens.out']) || 0; }
    }
    let provider = 'unknown', model = null;
    if (runData['Gemini Model']) { provider = 'gemini'; model = ($env.GEMINI_MODEL_LABEL || 'gemini-3.5-flash-lite').replace(/^models\\//, ''); }
    else if (runData['Google Gemini Chat Model']) { provider = 'gemini'; model = 'gemini (legacy node)'; }
    else if (runData['OpenAI Chat Model']) { provider = 'commandcode'; model = 'deepseek-v4.1-flash'; }
    try {
      const steps = agentRuns[0] && agentRuns[0].data && agentRuns[0].data.main && agentRuns[0].data.main[0] && agentRuns[0].data.main[0][0] && agentRuns[0].data.main[0][0].json && agentRuns[0].data.main[0][0].json.intermediateSteps;
      const um = steps && steps[0] && steps[0].action && steps[0].action.messageLog && steps[0].action.messageLog[0] && steps[0].action.messageLog[0].kwargs && steps[0].action.messageLog[0].kwargs.usage_metadata;
      if (um && um.input_token_details && um.input_token_details.cache_read != null) cachedTok = Number(um.input_token_details.cache_read);
    } catch (err) {}
    const totalTok = inTok + outTok;
    // The agent-chat execution carries the caller's identity in Prepare Input.
    // Specialist executions have their own id; the Backfill Parent Session node
    // copies these values down from the parent agent-chat row.
    let sessionUserId = null, sessionConversationId = null;
    try {
      const prep = runData['Prepare Input'] && runData['Prepare Input'][0];
      const pj = prep && prep.data && prep.data.main && prep.data.main[0] && prep.data.main[0][0] && prep.data.main[0][0].json;
      if (pj) {
        sessionUserId = pj.userId ? String(pj.userId) : null;
        sessionConversationId = pj.conversationId ? String(pj.conversationId) : null;
      }
    } catch (err) {}
    let cost = null;
    const p = PRICING[model];
    if (p) {
      const cached = cachedTok || 0;
      const fresh = Math.max(inTok - cached, 0);
      cost = (fresh / 1e6) * p.in + (cached / 1e6) * p.cached + (outTok / 1e6) * p.out;
    }
    out.push({ json: {
      execution_id: row.id,
      parent_execution_id: (root && root.parentExecution && root.parentExecution.executionId) ? Number(root.parentExecution.executionId) : null,
      workflow_name: row.workflow_name || row.workflowId,
      mode: row.mode,
      status: row.status,
      started_at: row.startedAt,
      stopped_at: row.stoppedAt,
      provider,
      model,
      input_tokens: inTok,
      cached_tokens: cachedTok,
      output_tokens: outTok,
      total_tokens: totalTok,
      cost_usd: cost,
      user_id: sessionUserId,
      conversation_id: sessionConversationId,
    } });
  } catch (err) {
    continue; // this row's shape surprised the extractor - skip it, not inserted, retried next run
  }
}
return out;
`.trim();

// Per-row push to perfecto-ai-ops. The token log itself stays the source of
// truth; this is only a delivery path so AI OPS does not need the n8n
// Postgres. The webhook verifies an HMAC-SHA256 of the exact raw body and
// dedupes by event_id, so a retried batch can never double-count. A missing
// AIOPS_WEBHOOK_URL/SECRET pair simply skips the push (Postgres + Sheet keep
// working unchanged).
const PUSH_CODE = `
const crypto = require('crypto');
const url = $env.AIOPS_WEBHOOK_URL || '';
const secret = $env.AIOPS_WEBHOOK_SECRET || '';
if (!url || !secret) return [];
const out = [];
for (const item of $input.all()) {
  const r = item.json || {};
  if (r.execution_id == null) continue;
  const payload = {
    event_id: 'token-log-' + r.execution_id,
    event_type: 'usage.recorded',
    data: {
      app: 'fastmart-ai',
      usage: {
        external_id: String(r.execution_id),
        parent_external_id: r.parent_execution_id == null ? null : String(r.parent_execution_id),
        tokens_in: Number(r.input_tokens || 0),
        tokens_out: Number(r.output_tokens || 0),
        cost_usd: r.cost_usd == null ? null : Number(r.cost_usd),
        occurred_at: r.started_at || null,
        model: r.model || null,
        provider: r.provider || null,
        workflow_name: r.workflow_name || null,
        user_id: r.user_id || null,
        conversation_id: r.conversation_id || null,
      },
    },
  };
  const body = JSON.stringify(payload);
  out.push({
    json: {
      url,
      body,
      signature: crypto.createHmac('sha256', secret).update(body).digest('hex'),
    },
  });
}
return out;
`.trim();

const nodes = [];
const connections = {};

nodes.push(
  node({
    parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 30 }] } },
    name: 'Schedule Trigger',
    type: 'n8n-nodes-base.scheduleTrigger',
    typeVersion: 1.4,
    position: pos(0, 0),
  }),
);
nodes.push(
  node({
    // Idempotent (IF NOT EXISTS) - runs every fire so the workflow is fully
    // self-contained, no separate manual schema step on any instance.
    parameters: { operation: 'executeQuery', query: ENSURE_TABLE_SQL, options: {} },
    name: 'Ensure Table',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(220, 0),
    credentials: { postgres: PG_CRED },
  }),
);
nodes.push(
  node({
    parameters: { operation: 'executeQuery', query: CLEANUP_SQL, options: {} },
    name: 'Cleanup Old Rows',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(330, 0),
    credentials: { postgres: PG_CRED },
  }),
);
nodes.push(
  node({
    parameters: { operation: 'executeQuery', query: READ_SQL, options: {} },
    name: 'Read New Executions',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(440, 0),
    credentials: { postgres: PG_CRED },
  }),
);
nodes.push(
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: EXTRACT_CODE },
    name: 'Extract Tokens + Cost',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(660, 0),
  }),
);
nodes.push(
  node({
    parameters: {
      operation: 'insert',
      schema: { __rl: true, mode: 'name', value: 'public' },
      table: { __rl: true, mode: 'name', value: 'token_cost_log' },
      columns: {
        mappingMode: 'defineBelow',
        value: {
          execution_id: '={{ $json.execution_id }}',
          parent_execution_id: '={{ $json.parent_execution_id }}',
          workflow_name: '={{ $json.workflow_name }}',
          mode: '={{ $json.mode }}',
          status: '={{ $json.status }}',
          started_at: '={{ $json.started_at }}',
          stopped_at: '={{ $json.stopped_at }}',
          provider: '={{ $json.provider }}',
          model: '={{ $json.model }}',
          input_tokens: '={{ $json.input_tokens }}',
          cached_tokens: '={{ $json.cached_tokens }}',
          output_tokens: '={{ $json.output_tokens }}',
          total_tokens: '={{ $json.total_tokens }}',
          cost_usd: '={{ $json.cost_usd }}',
          user_id: '={{ $json.user_id }}',
          conversation_id: '={{ $json.conversation_id }}',
        },
      },
      options: { skipOnConflict: true },
    },
    name: 'Insert Log Row',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(880, 0),
    credentials: { postgres: PG_CRED },
  }),
);
nodes.push(
  node({
    parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: PUSH_CODE },
    name: 'Build Push Payload',
    type: 'n8n-nodes-base.code',
    typeVersion: 2,
    position: pos(1020, -160),
  }),
);
nodes.push(
  node({
    parameters: {
      method: 'POST',
      url: '={{ $json.url }}',
      sendHeaders: true,
      specifyHeaders: 'keypair',
      headerParameters: {
        parameters: [
          { name: 'Content-Type', value: 'application/json' },
          { name: 'X-Signature', value: '={{ $json.signature }}' },
        ],
      },
      sendBody: true,
      contentType: 'raw',
      rawContentType: 'application/json',
      body: '={{ $json.body }}',
      options: {
        response: { response: { neverError: true, responseFormat: 'text', outputPropertyName: 'data' } },
      },
    },
    name: 'Push To AI Ops',
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position: pos(1240, -160),
    onError: 'continueRegularOutput',
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 5000,
  }),
);
nodes.push(
  node({
    // Child specialist rows inherit the agent-chat session after the parent row
    // exists. Idempotent: only rows still missing user_id are touched.
    parameters: { operation: 'executeQuery', query: BACKFILL_SESSION_SQL, options: {} },
    name: 'Backfill Parent Session',
    type: 'n8n-nodes-base.postgres',
    typeVersion: 2.7,
    position: pos(990, 0),
    credentials: { postgres: PG_CRED },
  }),
);

connections['Schedule Trigger'] = { main: [[{ node: 'Ensure Table', type: 'main', index: 0 }]] };
connections['Ensure Table'] = { main: [[{ node: 'Cleanup Old Rows', type: 'main', index: 0 }]] };
connections['Cleanup Old Rows'] = { main: [[{ node: 'Read New Executions', type: 'main', index: 0 }]] };
connections['Read New Executions'] = { main: [[{ node: 'Extract Tokens + Cost', type: 'main', index: 0 }]] };
connections['Extract Tokens + Cost'] = { main: [[{ node: 'Insert Log Row', type: 'main', index: 0 }]] };
connections['Insert Log Row'] = { main: [[
  { node: 'Backfill Parent Session', type: 'main', index: 0 },
  { node: 'Build Push Payload', type: 'main', index: 0 },
]] };
connections['Build Push Payload'] = { main: [[{ node: 'Push To AI Ops', type: 'main', index: 0 }]] };

// Sheet copy: one group per month tab (YYYY-MM of started_at in Dhaka), so a
// batch that crosses midnight at a month change still lands each row in its
// own month. Usually that is ONE group; a month change makes two.
const GROUP_CODE = `
const COLS = ${JSON.stringify(SHEET_COLUMNS)};
const monthOf = (v) => {
  const d = new Date(v || Date.now());
  const t = isNaN(d) ? new Date() : d;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka', year: 'numeric', month: '2-digit' }).format(t).slice(0, 7);
};
const groups = new Map();
for (const i of $input.all()) {
  const j = i.json || {};
  if (j.execution_id == null) continue;
  const row = {};
  for (const c of COLS) {
    const v = j[c];
    row[c] = v == null ? '' : (v instanceof Date ? v.toISOString() : v);
  }
  const tab = monthOf(j.started_at);
  if (!groups.has(tab)) groups.set(tab, []);
  groups.get(tab).push(row);
}
return [...groups.entries()].map(([tab, rows]) => ({ json: { tab, rows } }));
`.trim();

const MONTH_ROWS_CODE = `
return ($('Each Month').first().json.rows || []).map((r) => ({ json: r }));
`.trim();

if (SHEET_URL) {
  const doc = { __rl: true, mode: 'url', value: SHEET_URL };
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: GROUP_CODE },
      name: 'Group By Month',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(1100, 0),
    }),
  );
  nodes.push(
    node({
      parameters: { batchSize: 1, options: {} },
      name: 'Each Month',
      type: 'n8n-nodes-base.splitInBatches',
      typeVersion: 3,
      position: pos(1320, 0),
    }),
  );
  nodes.push(
    node({
      // First run of a new month: creates the YYYY-MM tab. Every other run the
      // tab already exists and Google answers "already exists" - expected, so
      // that one error is let through. A real problem (bad login, no access)
      // still fails loudly at Append To Sheet right after.
      // alwaysOutputData is REQUIRED: live 2026-10-29 (exec 4714) the
      // "already exists" case returned zero items, so Month Rows and Append To
      // Sheet were silently skipped and the run still reported success.
      // Month Rows reads its rows from Each Month, not from this node's output.
      parameters: {
        resource: 'sheet',
        operation: 'create',
        authentication: 'oAuth2',
        documentId: doc,
        title: "={{ $('Each Month').first().json.tab }}",
        options: {},
      },
      name: 'Create Month Tab',
      type: 'n8n-nodes-base.googleSheets',
      typeVersion: 4.7,
      position: pos(1540, 100),
      onError: 'continueRegularOutput',
      alwaysOutputData: true,
      credentials: { googleSheetsOAuth2Api: SHEETS_CRED },
    }),
  );
  nodes.push(
    node({
      parameters: { mode: 'runOnceForAllItems', language: 'javaScript', jsCode: MONTH_ROWS_CODE },
      name: 'Month Rows',
      type: 'n8n-nodes-base.code',
      typeVersion: 2,
      position: pos(1760, 100),
    }),
  );
  nodes.push(
    node({
      // autoMap against the tab's header row: an existing tab already has the
      // token_cost_log column names as headers; a brand-new empty tab gets
      // them written from these rows' keys.
      parameters: {
        resource: 'sheet',
        operation: 'append',
        authentication: 'oAuth2',
        documentId: doc,
        sheetName: { __rl: true, mode: 'name', value: "={{ $('Each Month').first().json.tab }}" },
        columns: {
          mappingMode: 'autoMapInputData',
          value: {},
          schema: SHEET_COLUMNS.map((c) => ({ id: c, displayName: c, required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: false })),
        },
        options: { cellFormat: 'USER_ENTERED' },
      },
      name: 'Append To Sheet',
      type: 'n8n-nodes-base.googleSheets',
      typeVersion: 4.7,
      position: pos(1980, 100),
      credentials: { googleSheetsOAuth2Api: SHEETS_CRED },
    }),
  );
  connections['Insert Log Row'].main[0].push({ node: 'Group By Month', type: 'main', index: 0 });
  connections['Group By Month'] = { main: [[{ node: 'Each Month', type: 'main', index: 0 }]] };
  // splitInBatches v3: output 0 = done, output 1 = next batch
  connections['Each Month'] = { main: [[], [{ node: 'Create Month Tab', type: 'main', index: 0 }]] };
  connections['Create Month Tab'] = { main: [[{ node: 'Month Rows', type: 'main', index: 0 }]] };
  connections['Month Rows'] = { main: [[{ node: 'Append To Sheet', type: 'main', index: 0 }]] };
  connections['Append To Sheet'] = { main: [[{ node: 'Each Month', type: 'main', index: 0 }]] };
}

const wf = {
  name: 'token-cost-log',
  nodes,
  connections,
  settings: { executionOrder: 'v1' },
};
fs.writeFileSync(`${OUT}/tokenCostLog.json`, JSON.stringify(wf, null, 2));
console.log('built tokenCostLog.json');
console.log('pg cred:', PG_CRED.name, `(${PG_CRED.id})`);
console.log('tracking workflows:', WORKFLOW_NAMES.join(', '));
console.log(SHEET_URL
  ? `google sheet: ${SHEET_URL} (one YYYY-MM tab per month) via ${SHEETS_CRED.name} (${SHEETS_CRED.id})`
  : 'google sheet: OFF - set TOKEN_SHEET_URL (env or .n8n-credentials.json) to also append each row to a Sheet');
