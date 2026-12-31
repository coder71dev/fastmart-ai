// Recompute existing token_cost_log rows from n8n execution data so every
// execution records ALL Gemini calls, not just the last metadata.tracing call.
// Server-only (reads the n8n Postgres container).
//
// Usage:
//   node dev/recompute-token-cost.mjs [--days 7] [--execution 94591] [--limit 1000] [--apply]
import { spawnSync } from 'node:child_process';
import { PRICING, decodeExecutionData, computeExecutionUsage } from './token-usage-core.mjs';

const ARGS = Object.fromEntries(process.argv.slice(2).map((a, i, arr) => (a.startsWith('--') ? [a.slice(2), arr[i + 1]?.startsWith('--') ? true : (arr[i + 1] ?? true)] : null)).filter(Boolean));
const container = process.env.N8N_PG_CONTAINER || 'fastmart-n8n-postgres';
const user = process.env.N8N_PG_USER || 'n8n';
const db = process.env.N8N_DB || 'fastmart_n8n';
const apply = ARGS.apply === true || ARGS.apply === 'true';
const days = Math.max(1, Math.min(30, parseInt(ARGS.days ?? '7', 10) || 7));
const limit = Math.max(1, Math.min(5000, parseInt(ARGS.limit ?? '1000', 10) || 1000));
const singleExec = ARGS.execution != null ? parseInt(String(ARGS.execution), 10) : null;
if (ARGS.execution != null && (!Number.isFinite(singleExec) || singleExec <= 0)) {
  console.error('--execution must be a positive integer');
  process.exit(1);
}

function psqlRun(sql, input) {
  const args = ['exec'];
  if (input != null) args.push('-i');
  args.push(container, 'psql', '-U', user, '-d', db);
  if (input == null) args.push('-t', '-A', '-c', sql);
  else args.push('-v', 'ON_ERROR_STOP=1');
  const r = spawnSync('docker', args, {
    encoding: 'utf8',
    input: input == null ? undefined : input,
    maxBuffer: 128 * 1024 * 1024,
  });
  if (r.error) throw new Error(`docker not available: ${r.error.message}`);
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || 'psql failed').trim());
  return r.stdout || '';
}

const sqlStr = (s) => (s == null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);
const round6 = (v) => (v == null ? null : Math.round(Number(v) * 1e6) / 1e6);
const fmtMoney = (v) => (v == null ? 'null' : '$' + Number(v).toFixed(6));

let cursor = 0;
let processed = 0;
let changed = 0;
let oldTokTotal = 0;
let newTokTotal = 0;
let oldCostTotal = 0;
let newCostTotal = 0;
const updates = [];

while (processed < limit) {
  const batch = Math.min(50, limit - processed);
  const filter = singleExec != null ? `AND t.execution_id = ${singleExec}` : `AND t.execution_id > ${cursor}`;
  const sql = `
SELECT json_build_object(
  'execution_id', t.execution_id,
  'workflow_name', t.workflow_name,
  'old_input_tokens', t.input_tokens,
  'old_cached_tokens', t.cached_tokens,
  'old_output_tokens', t.output_tokens,
  'old_total_tokens', t.total_tokens,
  'old_cost_usd', t.cost_usd,
  'data', ed.data
)
FROM token_cost_log t
JOIN execution_data ed ON ed."executionId" = t.execution_id
WHERE t.started_at > now() - interval '${days} days'
  ${filter}
ORDER BY t.execution_id
LIMIT ${batch};`;
  const out = psqlRun(sql);
  const lines = out.split(/\r?\n/).filter(Boolean);
  if (!lines.length) break;
  let maxId = cursor;
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch (e) { continue; }
    processed++;
    if (row.execution_id > maxId) maxId = row.execution_id;
    let root;
    try { root = decodeExecutionData(row.data); } catch (e) {
      console.error(`exec ${row.execution_id}: could not decode execution data (${e.message})`);
      continue;
    }
    let u;
    try { u = computeExecutionUsage(root, { pricing: PRICING, env: process.env }); } catch (e) {
      console.error(`exec ${row.execution_id}: could not compute usage (${e.message})`);
      continue;
    }
    const newCost = round6(u.cost_usd);
    const old = [row.old_input_tokens, row.old_cached_tokens, row.old_output_tokens, row.old_total_tokens, row.old_cost_usd].map((v) => (v == null ? null : Number(v)));
    const fresh = [u.input_tokens, u.cached_tokens, u.output_tokens, u.total_tokens, newCost];
    const differs = old.some((v, i) => (v == null) !== (fresh[i] == null) || (v != null && Math.abs(v - fresh[i]) > 1e-9));
    oldTokTotal += old[3] || 0;
    newTokTotal += fresh[3] || 0;
    oldCostTotal += old[4] || 0;
    newCostTotal += fresh[4] || 0;
    if (!differs) continue;
    changed++;
    console.log(
      `${row.execution_id} ${row.workflow_name}: tokens ${old[3] ?? 'null'} -> ${fresh[3]} ` +
      `(in ${old[0] ?? 'null'} -> ${u.input_tokens}, out ${old[2] ?? 'null'} -> ${u.output_tokens}), ` +
      `cost ${fmtMoney(old[4])} -> ${fmtMoney(newCost)}`,
    );
    updates.push(
      `UPDATE token_cost_log SET input_tokens=${u.input_tokens}, cached_tokens=${fresh[1] == null ? 'NULL' : fresh[1]}, ` +
      `output_tokens=${u.output_tokens}, total_tokens=${u.total_tokens}, ` +
      `cost_usd=${newCost == null ? 'NULL' : Number(newCost).toFixed(6)}, ` +
      `provider=${sqlStr(u.provider)}, model=${sqlStr(u.model)} WHERE execution_id=${Number(row.execution_id)};`,
    );
  }
  if (singleExec != null) break;
  cursor = maxId;
  if (lines.length < batch) break;
}

console.log(`\nprocessed ${processed} execution(s); ${changed} need correction`);
console.log(`tokens ${oldTokTotal.toLocaleString('en-US')} -> ${newTokTotal.toLocaleString('en-US')}`);
console.log(`cost   ${fmtMoney(oldCostTotal)} -> ${fmtMoney(newCostTotal)}`);
if (!changed) process.exit(0);
if (!apply) {
  console.log('dry run — rerun with --apply to write corrections (then node dev/cost-report.mjs for per-turn totals)');
  process.exit(0);
}
for (let i = 0; i < updates.length; i += 200) {
  psqlRun(null, 'BEGIN;\n' + updates.slice(i, i + 200).join('\n') + '\nCOMMIT;\n');
}
console.log(`updated ${updates.length} row(s) in token_cost_log`);
