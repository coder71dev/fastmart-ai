// setup-notebook.mjs — create the n8n Data Tables that hold everything staff
// change from perfecto-ai-ops, and give them a first fill.
//
//   support_notebook  customer question → staff answer + lesson (see notebook-seed.js)
//   bot_settings      key/value: daily limit, limit reply, model choice, matching knobs
//   daily_usage       messages per customer per Dhaka day (written by the bot)
//   change_history    every change perfecto-ai-ops makes, so it can be undone
//
// Uses the n8n public API (/api/v1/data-tables), not the removed internal
// /rest/projects/{id}/data-tables route, so it works on n8n 3.x.
//
// Safe to run again and again: missing tables/columns are created, missing
// notebook entries and settings are added, but a row that already exists is
// NEVER overwritten — after the first fill those rows belong to staff.
//
// Usage:
//   N8N_API_KEY=<owner key> node dev/setup-notebook.mjs            # create + fill missing
//   N8N_API_KEY=<owner key> node dev/setup-notebook.mjs --check    # report only
//
// The API key must belong to the n8n owner and include Data Table read/write.
// N8N_BASE_URL defaults to http://localhost:5678.
import { NOTEBOOK_SEED } from './notebook-seed.js';
// Load N8N_API_KEY / N8N_BASE_URL from .env on plain `node dev/setup-notebook.mjs`
// runs (Node 20.12+, same as dev/sync.mjs). Shell env still wins.
import { loadEnvFile } from 'node:process';
try { loadEnvFile(); } catch {}

const BASE = (process.env.N8N_BASE_URL || 'http://localhost:5678').replace(/\/+$/, '');
const API_KEY = process.env.N8N_API_KEY || '';
const CHECK_ONLY = process.argv.includes('--check');

export const TABLES = {
  support_notebook: [
    ['entry_key', 'string'],
    ['topic', 'string'],
    ['customer_question', 'string'],
    ['other_ways_to_ask', 'string'],
    ['staff_answer', 'string'],
    ['lesson', 'string'],
    ['copy_exactly', 'boolean'],
    ['golden_rule', 'boolean'],
    ['free_past_limit', 'boolean'],
    ['enabled', 'boolean'],
    ['embedding', 'string'],
    ['embedded_hash', 'string'],
    ['updated_by', 'string'],
  ],
  bot_settings: [
    ['setting_key', 'string'],
    ['value', 'string'],
    ['note', 'string'],
    ['updated_by', 'string'],
  ],
  daily_usage: [
    ['user_key', 'string'],
    ['day', 'string'],
    ['count', 'number'],
  ],
  change_history: [
    ['table_name', 'string'],
    ['row_key', 'string'],
    ['old_value', 'string'],
    ['new_value', 'string'],
    ['changed_by', 'string'],
    ['test_result', 'string'],
  ],
  // Every guest/customer who talks to the bot, latest profile/contact per
  // user_id. Upserted by the main workflow ("Save Customer"); readable through
  // n8n's Data Tables REST API (and AI Ops's n8n API/MCP ingestion).
  chat_customers: [
    ['user_id', 'string'],
    ['name', 'string'],
    ['phone', 'string'],
    ['email', 'string'],
    ['skin', 'string'],
    ['age', 'string'],
    ['concern', 'string'],
    ['budget', 'string'],
    ['gender', 'string'],
    ['allergy', 'string'],
    ['is_guest', 'boolean'],
    ['contact_ready', 'boolean'],
    ['last_conversation_id', 'string'],
    ['last_question', 'string'],
    ['last_seen', 'string'],
  ],
};

export const DEFAULT_SETTINGS = [
  ['daily_limit', '20', 'Messages one customer can send per day (Dhaka time). 0 = no limit.'],
  ['limit_reply_bn', 'দুঃখিত স্যার/ম্যাম 🌸\nআজকের জন্য আপনার মেসেজ পাঠানোর সীমা শেষ হয়ে গেছে, তাই এই মুহূর্তে নতুন মেসেজের উত্তর দেওয়া সম্ভব হচ্ছে না। অসুবিধার জন্য আমরা আন্তরিকভাবে দুঃখিত।\n\nআগামীকাল আবার মেসেজ করলে আপনার নতুন দিনের মেসেজ শুরু হবে — তখন আমরা আবার সাহায্য করতে পারব।\n\nএখনই আমাদের সাথে কথা বলতে চাইলে কল বা WhatsApp করুন: +8801775-423477 (সকাল ১০টা – রাত ৮টা)।\n\nআপনার যত্নে আমরা সবসময় পাশে আছি ❤️', 'Reply sent when the daily limit is reached (Bangla).'],
  ['limit_reply_en', "Sorry, Sir/Ma'am 🌸\nYou've used today's message limit, so we can't answer new messages right now. We're truly sorry for the inconvenience.\n\nPlease message us again tomorrow — your new day's messages will start then, and we'll be glad to help.\n\nTo talk to us now, call or WhatsApp: +8801775-423477 (10am–8pm).\n\nWe're always here for you ❤️", 'Reply sent when the daily limit is reached (English).'],
  ['ip_limit_multiplier', '3', 'Tracked only — the hard IP cap is DISABLED (2026-11-08) because shared IPs blocked real customers. See IP_CAP_ENABLED in dev/build-notebook-tools.mjs.'],
  ['examples_per_reply', '5', 'How many similar notebook examples the AI sees per message.'],
  ['min_similarity', '0.80', 'Examples less similar than this (0-1) are ignored. Unrelated messages score up to ~0.86, real matches usually 0.85+.'],
  ['relative_margin', '0.06', 'Only examples within this distance of the best match are shown to the AI.'],
  ['strong_match', '0.87', 'A best match this similar (and clearly ahead of the next one) is treated as the same question: the AI answers straight from it.'],
  ['embedding_model', 'gemini-embedding-001', 'Model that measures meaning-similarity.'],
];

async function api(method, path, body) {
  if (!API_KEY) {
    throw new Error('N8N_API_KEY is required (n8n → Settings → API → create a key for the owner with Data Table read/write).');
  }
  const res = await fetch(`${BASE}/api/v1/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-N8N-API-KEY': API_KEY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = { _raw: text.slice(0, 300) }; }
  if (!res.ok) throw new Error(`${method} ${path} -> HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
  return json;
}

async function tables() {
  const out = [];
  let cursor;
  do {
    const qs = new URLSearchParams({ limit: '100' });
    if (cursor) qs.set('cursor', cursor);
    const page = await api('GET', `data-tables?${qs}`);
    out.push(...(page?.data || []));
    cursor = page?.nextCursor || null;
  } while (cursor);
  return out;
}

async function allRows(tableId) {
  const out = [];
  let cursor;
  do {
    const qs = new URLSearchParams({ limit: '250' });
    if (cursor) qs.set('cursor', cursor);
    const page = await api('GET', `data-tables/${tableId}/rows?${qs}`);
    out.push(...(page?.data || []));
    cursor = page?.nextCursor || null;
  } while (cursor);
  return out;
}

async function settingsTable() {
  const t = (await tables()).find((x) => x.name === 'bot_settings');
  return t ? { id: t.id } : null;
}

export function seedRow(e) {
  return {
    entry_key: e.key,
    topic: e.topic || '',
    customer_question: e.q,
    other_ways_to_ask: e.alt || '',
    staff_answer: e.a,
    lesson: e.lesson || '',
    copy_exactly: !!e.exact,
    golden_rule: !!e.golden,
    free_past_limit: !!e.free,
    enabled: true,
    embedding: '',
    embedded_hash: '',
    updated_by: 'seed',
  };
}

// bot_settings as a plain {key: value} map ({} when the table doesn't exist yet).
export async function readBotSettings() {
  const t = await settingsTable();
  if (!t) return {};
  const out = {};
  for (const r of await allRows(t.id)) if (r.setting_key) out[r.setting_key] = String(r.value ?? '');
  return out;
}

// Insert settings whose key is missing; never touches an existing key.
export async function addMissingSettings(pairs, note = '') {
  const t = await settingsTable();
  if (!t) throw new Error('bot_settings table is missing — run node dev/setup-notebook.mjs first');
  const have = await readBotSettings();
  const rows = Object.entries(pairs).filter(([k, v]) => !(k in have) && v != null && v !== '')
    .map(([setting_key, value]) => ({ setting_key, value: String(value), note, updated_by: 'seed' }));
  if (rows.length) await api('POST', `data-tables/${t.id}/rows`, { data: rows, returnType: 'count' });
  return rows.map((r) => r.setting_key);
}

async function main() {
  const existing = await tables();
  const byName = new Map(existing.map((t) => [t.name, t]));

  for (const [name, cols] of Object.entries(TABLES)) {
    let table = byName.get(name);
    if (!table) {
      if (CHECK_ONLY) { console.log(`missing table: ${name}`); continue; }
      const created = await api('POST', 'data-tables', {
        name,
        columns: cols.map(([n, type]) => ({ name: n, type })),
      });
      table = created?.data ?? created;
      console.log(`created table ${name} (${table.id})`);
    } else {
      const payload = await api('GET', `data-tables/${table.id}/columns`);
      const columns = Array.isArray(payload) ? payload : (payload?.data || []);
      const have = new Set(columns.map((c) => c.name));
      for (const [n, type] of cols) {
        if (have.has(n)) continue;
        if (CHECK_ONLY) { console.log(`missing column: ${name}.${n}`); continue; }
        await api('POST', `data-tables/${table.id}/columns`, { name: n, type });
        console.log(`added column ${name}.${n}`);
      }
    }
    byName.set(name, table);
  }
  if (CHECK_ONLY) { console.log('--check done'); return; }

  // notebook: add only entry_keys we don't have yet
  const nb = byName.get('support_notebook');
  const haveKeys = new Set((await allRows(nb.id)).map((r) => r.entry_key));
  const newRows = NOTEBOOK_SEED.filter((e) => !haveKeys.has(e.key)).map(seedRow);
  if (newRows.length) await api('POST', `data-tables/${nb.id}/rows`, { data: newRows, returnType: 'count' });
  console.log(`support_notebook: ${newRows.length} added, ${haveKeys.size} already there (left untouched)`);

  // settings: add only keys we don't have yet
  const st = byName.get('bot_settings');
  const haveSettings = new Set((await allRows(st.id)).map((r) => r.setting_key));
  const newSettings = DEFAULT_SETTINGS.filter(([k]) => !haveSettings.has(k))
    .map(([setting_key, value, note]) => ({ setting_key, value, note, updated_by: 'seed' }));
  if (newSettings.length) await api('POST', `data-tables/${st.id}/rows`, { data: newSettings, returnType: 'count' });
  console.log(`bot_settings: ${newSettings.length} added, ${haveSettings.size} already there (left untouched)`);

  // profile form: staff ask age before suggesting (all products 18+, serum
  // 20+, snail/retinal 25+), so the form needs an age question. Added once.
  // Guest contact gate (2026-12-30): name (min 3 chars) and 11-digit BD phone
  // are required before suggesting any product; email is optional. Added once
  // each; existing staff-edited rows are never overwritten.
  const pq = existing.find((t) => t.name === 'profile_questions');
  if (pq) {
    const pqRows = await allRows(pq.id);
    const havePq = new Set(pqRows.map((r) => String(r.field_key || '').trim()));
    const wantedPq = [
      { field_key: 'name', label: 'Your name', field_type: 'text', options: '', sort_order: 0.5, active: true },
      { field_key: 'phone', label: 'Phone number (11 digits)', field_type: 'text', options: '', sort_order: 0.6, active: true },
      { field_key: 'email', label: 'Email (optional)', field_type: 'text', options: '', sort_order: 0.7, active: true },
    ];
    if (!havePq.has('age')) wantedPq.push({ field_key: 'age', label: 'Age', field_type: 'select', options: 'Under 18,18-19,20-24,25-34,35+', sort_order: 1.5, active: true });
    const addPq = wantedPq.filter((r) => !havePq.has(r.field_key));
    if (addPq.length) {
      await api('POST', `data-tables/${pq.id}/rows`, { data: addPq, returnType: 'count' });
      console.log('profile_questions: added ' + addPq.map((r) => r.field_key).join(', '));
    }
  }
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1].endsWith('setup-notebook.mjs')) {
  main().catch((e) => { console.error('ERR', e.message); process.exit(1); });
}
