// Per-message token/cost report. A "message" is one agent-chat execution plus
// every specialist sub-execution it spawned: token_cost_log.parent_execution_id
// carries the parent execution id, so COALESCE(parent_execution_id, execution_id)
// is the per-message key. Server-only (reads the n8n Postgres container).
//
// Usage:
//   node dev/cost-report.mjs [--days 7] [--limit 20] [--conversation tmp-...] [--json]
import { psql } from './psql.mjs';

const ARGS = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith('--') ? [a.slice(2), arr[i + 1]?.startsWith('--') ? true : (arr[i + 1] ?? true)] : null)).filter(Boolean));
const days = Math.max(1, Math.min(365, parseInt(ARGS.days ?? '7', 10) || 7));
const limit = Math.max(1, Math.min(500, parseInt(ARGS.limit ?? '20', 10) || 20));
const conversation = ARGS.conversation ? String(ARGS.conversation).replace(/'/g, "''") : '';

const where = [`started_at > now() - interval '${days} days'`];
if (conversation) where.push(`conversation_id = '${conversation}'`);
const whereSql = 'WHERE ' + where.join(' AND ');

const base = `
SELECT COALESCE(parent_execution_id, execution_id) AS message_id,
       MAX(user_id)                                  AS user_id,
       MAX(conversation_id)                          AS conversation_id,
       COUNT(*)                                      AS model_calls,
       COALESCE(SUM(input_tokens), 0)                AS input_tokens,
       COALESCE(SUM(cached_tokens), 0)               AS cached_tokens,
       COALESCE(SUM(output_tokens), 0)               AS output_tokens,
       COALESCE(SUM(total_tokens), 0)                AS total_tokens,
       ROUND(COALESCE(SUM(cost_usd), 0)::numeric, 6) AS cost_usd,
       MIN(started_at)                               AS started_at
FROM token_cost_log
${whereSql}
GROUP BY COALESCE(parent_execution_id, execution_id)
ORDER BY MIN(started_at) DESC
LIMIT ${limit}`;

if (ARGS.json) {
  const out = psql(`SELECT COALESCE(json_agg(t), '[]'::json) FROM (${base}) t;`);
  console.log(out);
  process.exit(0);
}

const rows = psql(base)
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [message_id, user_id, conversation_id, model_calls, input_tokens, cached_tokens, output_tokens, total_tokens, cost_usd, started_at] = line.split('\t');
    return { message_id, user_id, conversation_id, model_calls, input_tokens, cached_tokens, output_tokens, total_tokens, cost_usd, started_at };
  });

if (!rows.length) {
  console.log(`No token rows in the last ${days} day(s).`);
  process.exit(0);
}

const n = (v) => Number(v) || 0;
const fmt = (v) => n(v).toLocaleString('en-US');
const money = (v) => '$' + n(v).toFixed(6);
const when = (v) => String(v || '').replace('T', ' ').slice(0, 19);

console.log(`Per-message cost, last ${days} day(s)${conversation ? ` for conversation ${conversation}` : ''}\n`);
console.log('started_at            message  calls  input     cached    output   total     cost');
for (const r of rows) {
  console.log(
    when(r.started_at).padEnd(20),
    String(r.message_id).padEnd(8),
    String(r.model_calls).padEnd(6),
    fmt(r.input_tokens).padEnd(9),
    fmt(r.cached_tokens).padEnd(9),
    fmt(r.output_tokens).padEnd(8),
    fmt(r.total_tokens).padEnd(9),
    money(r.cost_usd),
  );
}

const sum = rows.reduce((a, r) => {
  a.calls += n(r.model_calls);
  a.input += n(r.input_tokens);
  a.cached += n(r.cached_tokens);
  a.output += n(r.output_tokens);
  a.total += n(r.total_tokens);
  a.cost += n(r.cost_usd);
  return a;
}, { calls: 0, input: 0, cached: 0, output: 0, total: 0, cost: 0 });

const hit = sum.input ? (100 * sum.cached / sum.input) : 0;
console.log(`\n${rows.length} messages, ${sum.calls} model calls`);
console.log(`avg ${fmt(Math.round(sum.total / rows.length))} tokens/message, ${money(sum.cost / rows.length)}/message`);
console.log(`cache: ${fmt(sum.cached)} / ${fmt(sum.input)} input tokens (${hit.toFixed(1)}% hit)`);
console.log(`total: ${fmt(sum.total)} tokens, ${money(sum.cost)}`);
