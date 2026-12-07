// Verifies the orchestrator's cacheable prompt prefix. Gemini's implicit cache
// only works when the same bytes are the FIRST thing in the system prompt on
// every call. This checks the static prefix exists, is embedded before the
// dynamic shopping context, and reports the real cache-hit rate from
// token_cost_log. Server-only for --live.
//
// Usage:
//   node dev/cache-prefix.mjs [--live]
import fs from 'node:fs';
import crypto from 'node:crypto';
import * as P from './prompts.js';

const ARGS = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith('--') ? [a.slice(2), arr[i + 1]?.startsWith('--') ? true : (arr[i + 1] ?? true)] : null)).filter(Boolean));
const prefix = P.ORCHESTRATOR;
const chars = prefix.length;
const tokens = Math.round(chars / 4);
const hash = crypto.createHash('sha256').update(prefix).digest('hex').slice(0, 16);

console.log(`fixed prefix: ${chars.toLocaleString('en-US')} chars (~${tokens.toLocaleString('en-US')} tokens)`);
console.log(`sha256:       ${hash}`);
console.log(`cache minimum: ${tokens >= 1024 ? 'OK' : 'TOO SHORT'} (Gemini Flash implicit cache needs >= 1,024 tokens)`);

const builder = fs.readFileSync('dev/build-main.mjs', 'utf8');
const builderOrderOk = builder.includes("JSON.stringify(P.ORCHESTRATOR)} + '\\\\n\\\\n' + ctx");
console.log(`builder order: ${builderOrderOk ? 'OK — fixed prompt first, dynamic ctx appended' : 'FAIL — systemPrompt is not P.ORCHESTRATOR + ctx'}`);

let generatedOk = false;
try {
  const wf = JSON.parse(fs.readFileSync('dev/out/agentChat.json', 'utf8'));
  const prep = wf.nodes.find((n) => n.name === 'Prepare Input');
  const code = prep && prep.parameters && prep.parameters.jsCode ? prep.parameters.jsCode : '';
  const line = code.split('\n').find((l) => l.includes('const systemPrompt =')) || '';
  generatedOk = line.includes(prefix.slice(0, 60)) && line.includes('+ ctx');
  const model = wf.nodes.find((n) => String(n.type || '').includes('lmChat'));
  console.log(`generated:     ${generatedOk ? 'OK — fixed prompt appears before the shopping context' : 'FAIL — prefix not found or not first'}`);
  console.log(`model:         ${model ? model.name + ' (' + (model.parameters?.modelName || model.parameters?.model || '?') + ')' : 'none'}`);
} catch (e) {
  console.log(`generated:     SKIP — ${e.message}`);
}

if (ARGS.live) {
  try {
    const { psql } = await import('./psql.mjs');
    const row = psql(`
SELECT COUNT(*) AS messages,
       COALESCE(SUM(input_tokens), 0) AS input_tokens,
       COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
       ROUND(100.0 * COALESCE(SUM(cached_tokens), 0) / NULLIF(SUM(input_tokens), 0), 2) AS hit_pct,
       ROUND(COALESCE(SUM(cost_usd), 0)::numeric, 6) AS cost_usd
FROM token_cost_log
WHERE started_at > now() - interval '24 hours';`);
    const [messages, input, cached, hit, cost] = row.split('\t');
    console.log(`live 24h:      ${messages} model calls, ${Number(input).toLocaleString('en-US')} input, ${Number(cached).toLocaleString('en-US')} cached (${hit || 0}% hit), $${Number(cost || 0).toFixed(6)}`);
  } catch (e) {
    console.log(`live 24h:      SKIP — ${e.message}`);
  }
}
