export const PRICING = { 'gemini-3.5-flash-lite': { in: 0.24, cached: 0.03, out: 1.50 } };

export function decodeExecutionData(data) {
  const parsed = typeof data === 'string' ? JSON.parse(data) : data;
  if (!Array.isArray(parsed)) return parsed;
  const table = parsed;
  const memo = new Map();
  function res(v) {
    if (typeof v === 'string' && /^\d+$/.test(v)) {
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

export function computeExecutionUsage(root, opts) {
  const options = opts || {};
  const pricingTable = options.pricing || {};
  const env = options.env || {};
  const runData = (root && root.resultData && root.resultData.runData) || {};
  const agentRuns = runData['AI Agent'] || [];
  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  let inTok = 0, outTok = 0, cachedTok = 0, cachedSeen = false, llmCalls = 0;
  const seenMsgs = new Set();
  for (const run of agentRuns) {
    let runIn = 0, runOut = 0, msgCalls = 0;
    let lastU = null;
    const steps = run && run.data && run.data.main && run.data.main[0] && run.data.main[0][0] && run.data.main[0][0].json && run.data.main[0][0].json.intermediateSteps;
    for (const step of (steps || [])) {
      const log = step && step.action && step.action.messageLog;
      for (const msg of (log || [])) {
        const kw = (msg && msg.kwargs) || {};
        const um = kw.usage_metadata || (msg && msg.usage_metadata);
        if (!um) continue;
        const mid = kw.id || (msg && msg.id) || null;
        if (mid && seenMsgs.has(mid)) continue;
        if (mid) seenMsgs.add(mid);
        const ui = num(um.input_tokens != null ? um.input_tokens : (um.prompt_tokens != null ? um.prompt_tokens : um.promptTokens));
        const uo = num(um.output_tokens != null ? um.output_tokens : (um.completion_tokens != null ? um.completion_tokens : um.completionTokens));
        if (!ui && !uo) continue;
        runIn += ui; runOut += uo; msgCalls++; lastU = { i: ui, o: uo };
        const cr = um.input_token_details && um.input_token_details.cache_read;
        if (cr != null && Number.isFinite(Number(cr))) { cachedTok += Number(cr); cachedSeen = true; }
      }
    }
    const t = run && run.metadata && run.metadata.tracing;
    if (t) {
      const ti = num(t['llm.tokens.in']);
      const to = num(t['llm.tokens.out']);
      const dupLast = lastU && lastU.i === ti && lastU.o === to;
      const dupAll = msgCalls > 0 && ti === runIn && to === runOut;
      if ((ti || to) && !dupLast && !dupAll) { runIn += ti; runOut += to; llmCalls++; }
    }
    inTok += runIn; outTok += runOut;
    llmCalls += msgCalls;
  }
  let provider = 'unknown', model = null;
  if (runData['Gemini Model']) { provider = 'gemini'; model = String(env.GEMINI_MODEL_LABEL || 'gemini-3.5-flash-lite').replace(/^models\//, ''); }
  else if (runData['Google Gemini Chat Model']) { provider = 'gemini'; model = 'gemini (legacy node)'; }
  else if (runData['OpenAI Chat Model']) { provider = 'commandcode'; model = 'deepseek-v4.1-flash'; }
  const cachedOut = cachedSeen ? cachedTok : null;
  const totalTok = inTok + outTok;
  let cost = null;
  const p = pricingTable[model];
  if (p) {
    const cached = cachedOut || 0;
    const fresh = Math.max(inTok - cached, 0);
    cost = (fresh / 1e6) * p.in + (cached / 1e6) * p.cached + (outTok / 1e6) * p.out;
  }
  let sessionUserId = null, sessionConversationId = null;
  try {
    const prep = runData['Prepare Input'] && runData['Prepare Input'][0];
    const pj = prep && prep.data && prep.data.main && prep.data.main[0] && prep.data.main[0][0] && prep.data.main[0][0].json;
    if (pj) {
      sessionUserId = pj.userId ? String(pj.userId) : null;
      sessionConversationId = pj.conversationId ? String(pj.conversationId) : null;
    }
  } catch (err) {}
  const parentExecutionId = (root && root.parentExecution && root.parentExecution.executionId) ? Number(root.parentExecution.executionId) : null;
  return {
    parent_execution_id: parentExecutionId,
    provider,
    model,
    input_tokens: inTok,
    cached_tokens: cachedOut,
    output_tokens: outTok,
    total_tokens: totalTok,
    cost_usd: cost,
    llm_calls: llmCalls,
    user_id: sessionUserId,
    conversation_id: sessionConversationId,
  };
}
