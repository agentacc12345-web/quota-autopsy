/* Quota Autopsy — local JSONL autopsy parser.
 *
 * Reads Claude Code transcripts (~/.claude/projects/<dir>/<session>.jsonl plus
 * <session>/subagents/agent-*.jsonl and agent-*.meta.json) and Codex rollouts
 * (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl), and answers one question:
 * why did this session cost what it cost.
 *
 * No network, no DOM, no dependencies. Runs in a browser and in Node.
 * Every number in the output is tagged OBSERVED (a field states it) or
 * ESTIMATED (inferred from timing and token ratios). See PARSER-SPEC.md.
 *
 * Public API:
 *   QuotaAutopsy.parse(files)      files: [{name, text}] -> report
 *   QuotaAutopsy.PRICES            price table, USD per 1M tokens (editable)
 *   QuotaAutopsy.VERSION, PRICE_ASOF
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.QuotaAutopsy = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var VERSION = '1.0.1';
  var PRICE_ASOF = '2026-12-17';

  /* ---------------------------------------------------------------- prices */
  /* USD per 1M tokens. Claude: w5 / w1h are the 5-minute and 1-hour cache-write
   * rates. OpenAI: w5 is the 30-minute cache-write rate, w1h the 12-hour rate;
   * Codex usage records do not say which was used, so w5 is charged. */
  var PRICES = {
    claude: {
      'claude-opus-5-5':   { in: 4,    out: 20,  hit: 0.2,   w5: 5,      w1h: 8 },
      'claude-opus-5':     { in: 5,    out: 25,  hit: 0.5,   w5: 6.25,   w1h: 10 },
      'claude-opus-4-8':   { in: 5,    out: 25,  hit: 0.5,   w5: 6.25,   w1h: 10 },
      'claude-opus-4-7':   { in: 5,    out: 25,  hit: 0.5,   w5: 6.25,   w1h: 10 },
      'claude-opus-4-6':   { in: 5,    out: 25,  hit: 0.5,   w5: 6.25,   w1h: 10 },
      'claude-opus-4-5':   { in: 5,    out: 25,  hit: 0.5,   w5: 6.25,   w1h: 10 },
      'claude-sonnet-5-5': { in: 2,    out: 10,  hit: 0.1,   w5: 2.5,    w1h: 4 },
      'claude-sonnet-5':   { in: 2,    out: 10,  hit: 0.2,   w5: 2.5,    w1h: 4 },
      'claude-sonnet-4-6': { in: 3,    out: 15,  hit: 0.3,   w5: 3.75,   w1h: 6 },
      'claude-sonnet-4-5': { in: 3,    out: 15,  hit: 0.3,   w5: 3.75,   w1h: 6 },
      'claude-fable-5-2':  { in: 8,    out: 40,  hit: 0.2,   w5: 10,     w1h: 16 },
      'claude-fable-5-1':  { in: 10,   out: 50,  hit: 0.25,  w5: 12.5,   w1h: 20 },
      'claude-fable-5':    { in: 10,   out: 50,  hit: 1,     w5: 12.5,   w1h: 20 },
      'claude-mythos-5-2': { in: 8,    out: 40,  hit: 0.2,   w5: 10,     w1h: 16 },
      'claude-mythos-5-1': { in: 10,   out: 50,  hit: 0.25,  w5: 12.5,   w1h: 20 },
      'claude-mythos-5':   { in: 10,   out: 50,  hit: 1,     w5: 12.5,   w1h: 20 },
      'claude-haiku-5-5':  { in: 0.1,  out: 0.5, hit: 0.01,  w5: 0.125,  w1h: 0.2 },
      'claude-haiku-4-5':  { in: 1,    out: 5,   hit: 0.1,   w5: 1.25,   w1h: 2 }
    },
    openai: {
      'gpt-6.3-astra': { in: 8,   out: 40,  hit: 0.4,  w5: 10,    w1h: 20 },
      'gpt-6.2-sol':   { in: 2,   out: 10,  hit: 0.1,  w5: 2.5,   w1h: 5 },
      'gpt-6.1-sol':   { in: 2,   out: 10,  hit: 0.1,  w5: 2.5,   w1h: 5 },
      'gpt-6.1-terra': { in: 1,   out: 5,   hit: 0.05, w5: 1.25,  w1h: 2.5 },
      'gpt-6-luna':    { in: 0.1, out: 0.5, hit: 0.01, w5: 0.125, w1h: 0.25 }
    }
  };

  /* Family guesses, used only when the exact model is missing from the table.
   * Output is flagged priceKnown:false so the report never pretends. */
  var FAMILY = [
    [/opus-5\.5|opus-5-5/, 'claude', 'claude-opus-5-5'],
    [/opus/, 'claude', 'claude-opus-5'],
    [/sonnet-5\.5|sonnet-5-5/, 'claude', 'claude-sonnet-5-5'],
    [/sonnet/, 'claude', 'claude-sonnet-5'],
    [/fable/, 'claude', 'claude-fable-5-1'],
    [/mythos/, 'claude', 'claude-mythos-5-1'],
    [/haiku/, 'claude', 'claude-haiku-4-5'],
    [/astra/, 'openai', 'gpt-6.3-astra'],
    [/sol/, 'openai', 'gpt-6.1-sol'],
    [/terra/, 'openai', 'gpt-6.1-terra'],
    [/luna/, 'openai', 'gpt-6-luna']
  ];

  var TTL_5M = 5 * 60 * 1000;
  var TTL_1H = 60 * 60 * 1000;
  var TTL_CODEX = 10 * 60 * 1000;   // assumed read window, OpenAI prompt cache
  var HEAVY_MISS_TOKENS = 10000;
  var COMPACT_RATIO = 0.75;
  var COMPACT_FLOOR = 20000;
  var TTL_SLACK = 10000;

  var CAUSES = ['subagent_nesting', 'cache_rebuild', 'retry_loop', 'tool_schema_tax', 'model_switch'];
  var CAUSE_TITLES = {
    subagent_nesting: 'Subagent nesting',
    cache_rebuild:    'Cold resume / cache miss',
    retry_loop:       'Retry loop',
    tool_schema_tax:  'Tool and skill schema tax',
    model_switch:     'Model switch'
  };

  /* --------------------------------------------------------------- helpers */
  function num(x) { var n = typeof x === 'number' ? x : parseFloat(x); return isFinite(n) ? n : 0; }
  function ms(ts) {
    if (typeof ts === 'number') return ts;
    if (!ts) return NaN;
    var t = Date.parse(ts);
    return isFinite(t) ? t : NaN;
  }
  function round(n, d) { var p = Math.pow(10, d === undefined ? 2 : d); return Math.round(n * p) / p; }
  function sum(arr, f) { var s = 0; for (var i = 0; i < arr.length; i++) s += f ? f(arr[i], i) : arr[i]; return s; }
  function uniq(arr) { var seen = Object.create(null), out = []; for (var i = 0; i < arr.length; i++) { var k = String(arr[i]); if (!seen[k]) { seen[k] = 1; out.push(arr[i]); } } return out; }
  function hashStr(s) {
    var h = 5381;
    for (var i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
    return h.toString(16);
  }
  function fmtDur(msv) {
    if (!isFinite(msv) || msv < 0) return '—';
    var s = Math.round(msv / 1000);
    if (s < 60) return s + 's';
    var m = Math.floor(s / 60); s = s % 60;
    if (m < 60) return m + 'm ' + (s < 10 ? '0' + s : s) + 's';
    var h = Math.floor(m / 60); m = m % 60;
    return h + 'h ' + (m < 10 ? '0' + m : m) + 'm';
  }

  function price(model, providerHint) {
    var name = String(model || '').toLowerCase().trim();
    if (!name) return { key: null, provider: providerHint || null, p: null, known: false, guess: false };
    var prov = providerHint;
    if (/^(gpt-|o[0-9])/.test(name)) prov = 'openai';
    else if (/^(claude|opus|sonnet|haiku|fable|mythos)/.test(name)) prov = 'claude';

    var candidates = [name, name.replace(/-\d{8}$/, ''), name.replace(/-preview$/, ''), name.replace(/-\d{8}-preview$/, '')];
    var provs = prov ? [prov] : ['claude', 'openai'];
    for (var c = 0; c < candidates.length; c++) {
      for (var i = 0; i < provs.length; i++) {
        var tbl = PRICES[provs[i]];
        if (tbl && tbl[candidates[c]]) return { key: candidates[c], provider: provs[i], p: tbl[candidates[c]], known: true, guess: false };
      }
    }
    for (var f = 0; f < FAMILY.length; f++) {
      if (FAMILY[f][0].test(name)) {
        var pr = PRICES[FAMILY[f][1]][FAMILY[f][2]];
        if (pr) return { key: FAMILY[f][2], provider: FAMILY[f][1], p: pr, known: false, guess: true };
      }
    }
    return { key: null, provider: prov || null, p: null, known: false, guess: false };
  }

  /* ----------------------------------------------------------- file parsing */
  function parseJSONL(text) {
    var out = [], bad = 0, lines = String(text).split('\n');   // strict \n: raw U+2028 appears inside strings
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line || !line.trim()) continue;
      try {
        var rec = JSON.parse(line);
        if (rec && typeof rec === 'object') out.push(rec); else bad++;
      } catch (e) { bad++; }
    }
    return { records: out, badLines: bad, lines: lines.length };
  }

  function looksCodex(records, name) {
    if (/rollout-\d{4}-\d{2}-\d{2}T[^/]*\.jsonl$/.test(name)) return true;
    for (var i = 0; i < records.length; i++) {
      var t = records[i].type;
      if (t === 'session_meta' || t === 'token_usage_record' || t === 'turn_context' || t === 'response_item' || t === 'world_state') return true;
      if (t === 'event_msg' && records[i].payload && records[i].payload.type) return true;
    }
    return false;
  }
  function looksClaude(records, name) {
    if (/subagents\/agent-[0-9a-f]+\.jsonl$/i.test(name)) return true;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.sessionId || r.parentUuid !== undefined || r.isSidechain !== undefined) return true;
      if ((r.type === 'assistant' || r.type === 'user') && r.message) return true;
    }
    return false;
  }

  /* ============================================================ CLAUDE CODE */

  function claudeDedupe(records) {
    /* Resume and rewind rewrite records already written: the same uuid appears
     * several times, later copies mostly filling blanks. Keep the first
     * position, merge non-empty later values, but never let a replayed copy
     * overwrite promptId (resume stamps old records with the new prompt's id). */
    var byUuid = Object.create(null), order = [], noUuid = [], dups = 0;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (!r.uuid) { noUuid.push(r); continue; }
      var cur = byUuid[r.uuid];
      if (!cur) { byUuid[r.uuid] = r; order.push(r); continue; }
      dups++;
      for (var k in r) {
        if (k === 'promptId') { if (cur.promptId === undefined) cur.promptId = r.promptId; continue; }
        var v = r[k];
        if (v === null || v === undefined || v === '') continue;
        if (cur[k] === null || cur[k] === undefined || cur[k] === '') cur[k] = v;
      }
    }
    return { records: order.concat(noUuid), duplicates: dups };
  }

  /* Dedupe key for one Claude API response. Claude records are namespaced
   * with 'claude:' and a stable id. A record that carries none of
   * message.id, requestId or uuid gets its own explicit unknown-ID bucket:
   * before this, every such record shared the string key "undefined" and the
   * shared seen-set dropped later files' records as replays. */
  function claudeKey(m, r, fileKey, idx) {
    if (m.id) return { key: 'claude:' + m.id, source: 'message.id', synthesized: false };
    if (r.requestId) return { key: 'claude:' + r.requestId, source: 'requestId', synthesized: false };
    if (r.uuid) return { key: 'claude:' + r.uuid, source: 'uuid', synthesized: false };
    return {
      key: 'claude:unknown-id:' + (fileKey || 'file') + ':' + idx,
      source: 'unknown-id', synthesized: true
    };
  }

  function claudeCalls(records, ctx) {
    /* One API response is written as several assistant records sharing
     * message.id: same input figures, growing output_tokens. Group by
     * message.id (fallback requestId, then uuid; no ID at all -> its own
     * unknown-ID bucket) and keep max output_tokens. */
    var groups = Object.create(null), order = [], skippedSynthetic = 0, skippedZero = 0;

    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.type !== 'assistant') continue;
      var m = r.message || {};
      if (m.model === '<synthetic>' || r.isApiErrorMessage) { skippedSynthetic++; continue; }
      var u = m.usage;
      if (!u || typeof u !== 'object') { skippedZero++; continue; }
      var inTok = num(u.input_tokens), readTok = num(u.cache_read_input_tokens),
          ccTok = num(u.cache_creation_input_tokens), outTok = num(u.output_tokens);
      if (!inTok && !readTok && !ccTok && !outTok) { skippedZero++; continue; }

      var ck = claudeKey(m, r, ctx.fileKey || ctx.file, i);
      var key = ck.key;
      var cur = groups[key];
      if (!cur) {
        cur = groups[key] = {
          key: key, keySource: ck.source, synthesizedKey: ck.synthesized,
          id: m.id || null, requestId: r.requestId || null,
          ts: ms(r.timestamp), model: m.model || null,
          input: inTok, read: readTok, cc: ccTok, cc5: 0, cc1h: 0, output: outTok,
          splitKnown: false, thinking: 0, stop: m.stop_reason || null,
          diag: null, agentId: ctx.agentId || r.agentId || null, depth: ctx.depth || 0,
          session: ctx.sessionId, file: ctx.file, toolCalls: [], apiError: null
        };
        order.push(cur);
      }
      var t = ms(r.timestamp);
      if (isFinite(t) && (!isFinite(cur.ts) || t < cur.ts)) cur.ts = t;
      if (outTok > cur.output) {
        cur.output = outTok;
        cur.stop = m.stop_reason || cur.stop;
        cur.thinking = num(u.output_tokens_details && u.output_tokens_details.thinking_tokens) || cur.thinking;
      }
      if (u.cache_creation && typeof u.cache_creation === 'object') {
        cur.cc5 = num(u.cache_creation.ephemeral_5m_input_tokens);
        cur.cc1h = num(u.cache_creation.ephemeral_1h_input_tokens);
        cur.splitKnown = true;
      }
      if (m.diagnostics && m.diagnostics.cache_miss_reason) cur.diag = m.diagnostics.cache_miss_reason;
      if (Array.isArray(m.content)) {
        for (var b = 0; b < m.content.length; b++) {
          var blk = m.content[b];
          if (!blk || blk.type !== 'tool_use') continue;
          var dup = false;
          for (var e = 0; e < cur.toolCalls.length; e++) if (cur.toolCalls[e].id === blk.id) { dup = true; break; }
          if (!dup) cur.toolCalls.push({ id: blk.id, name: blk.name || '?', input: blk.input === undefined ? {} : blk.input });
        }
      }
      if (r.error || r.apiErrorStatus) cur.apiError = { error: r.error || null, status: r.apiErrorStatus || null };
    }

    /* When the cache_creation split object is absent, Claude Code was measured
     * writing the 1-hour cache for ~96-100% of it: charge 1h and say so. */
    var unresolved = 0;
    for (var j = 0; j < order.length; j++) {
      var c = order[j];
      if (!c.splitKnown && c.cc > 0) { c.cc1h = c.cc; c.cc5 = 0; c.estimatedSplit = true; }
      c.fresh = c.input;
      c.paid = c.input + c.cc;
      c.ctx = c.input + c.read + c.cc;
      c.provider = 'claude';
      c.thread = 'claude';
      if (c.synthesizedKey) unresolved++;
    }
    return { calls: order, skippedSynthetic: skippedSynthetic, skippedZero: skippedZero, unresolved: unresolved };
  }

  function parseClaude(files, metaByAgent, warnings) {
    var calls = [], seenKey = Object.create(null), sessionInfo = Object.create(null);
    var toolResults = Object.create(null), compactBySession = Object.create(null);
    var evidence = { mcpServers: [], skills: [], listedTools: [], memoryFiles: [], agents: {} };
    var fileReports = [], apiErrorNotices = [], replayDropped = 0;
    /* Independent distinct-key pass for reconciliation: usage-bearing records
     * are tallied by the same key function but without grouping above. */
    var recon = { rawUsageRecords: 0, keys: Object.create(null) };

    for (var f = 0; f < files.length; f++) {
      var file = files[f];
      var fileKey = file.name + '#' + f;
      var parts = file.name.split('/');
      var base = parts[parts.length - 1];
      var mAgent = /agent-([0-9a-f]+)\.jsonl$/i.exec(file.name);
      var agentId = (mAgent && /subagents\//.test(file.name)) ? mAgent[1] : null;
      var sessionId;
      if (mAgent) {
        // <session>/subagents/agent-x.jsonl  ->  folder three levels up
        sessionId = parts.length >= 3 ? parts[parts.length - 3] : base;
      } else {
        sessionId = base.replace(/\.jsonl$/, '');
      }

      var parsed = parseJSONL(file.text);
      var deduped = claudeDedupe(parsed.records);
      var recs = deduped.records;

      /* a loose file dropped without its folder: read the agent id off the records */
      if (!agentId) {
        for (var ai = 0; ai < recs.length; ai++) {
          if (recs[ai].agentId) { agentId = recs[ai].agentId; break; }
        }
        if (agentId) {
          for (var si = 0; si < recs.length; si++) {
            if (recs[si].sessionId) { sessionId = recs[si].sessionId; break; }
          }
        }
      }
      var meta = agentId && metaByAgent[agentId] ? metaByAgent[agentId] : null;
      var depth = meta && meta.spawnDepth !== undefined ? num(meta.spawnDepth) : (agentId ? 1 : 0);

      for (var i = 0; i < recs.length; i++) {
        var r = recs[i];
        if (!sessionInfo[sessionId]) sessionInfo[sessionId] = { cwd: null, title: null, version: null };
        if (r.cwd && !sessionInfo[sessionId].cwd) sessionInfo[sessionId].cwd = r.cwd;
        if (r.version && !sessionInfo[sessionId].version) sessionInfo[sessionId].version = r.version;

        if (r.type === 'ai-title' && !sessionInfo[sessionId].title) sessionInfo[sessionId].title = r.aiTitle || null;

        if (r.type === 'system' && r.subtype === 'compact_boundary') {
          (compactBySession[sessionId] = compactBySession[sessionId] || []).push({
            ts: ms(r.timestamp),
            pre: num(r.compactMetadata && r.compactMetadata.preTokens),
            post: num(r.compactMetadata && r.compactMetadata.postTokens),
            trigger: (r.compactMetadata && r.compactMetadata.trigger) || null
          });
        }
        if (r.type === 'system' && r.subtype === 'api_error') {
          apiErrorNotices.push({ ts: ms(r.timestamp), attempt: num(r.retryAttempt), status: r.apiErrorStatus || (r.error && r.error.apiErrorStatus) || null });
        }
        if (r.type === 'attachment' && r.attachment) {
          var a = r.attachment;
          if (a.type === 'deferred_tools_delta' && Array.isArray(a.addedNames)) evidence.listedTools = evidence.listedTools.concat(a.addedNames);
          if (a.type === 'mcp_instructions_delta' && Array.isArray(a.addedNames)) evidence.mcpServers = evidence.mcpServers.concat(a.addedNames);
          if (a.type === 'skill_listing' && Array.isArray(a.names)) evidence.skills = evidence.skills.concat(a.names);
          if (a.type === 'nested_memory' && a.filename) evidence.memoryFiles.push(a.filename);
        }
        if (r.type === 'user' && r.message && Array.isArray(r.message.content)) {
          for (var b = 0; b < r.message.content.length; b++) {
            var blk = r.message.content[b];
            if (blk && blk.type === 'tool_result' && blk.tool_use_id) {
              toolResults[blk.tool_use_id] = {
                isError: blk.is_error === true,
                short: typeof blk.content === 'string' ? blk.content.slice(0, 160) : ''
              };
            }
          }
        }
      }

      var callCtx = { sessionId: sessionId, agentId: agentId, depth: depth, file: base, fileKey: fileKey };

      /* Reconciliation scan: every assistant record with usage, plus the
       * distinct dedupe keys it maps to. If the grouping pass merges two
       * records that this pass keeps apart, the totals below disagree. */
      for (var ri = 0; ri < recs.length; ri++) {
        var rr = recs[ri];
        if (rr.type !== 'assistant') continue;
        var rm = rr.message || {};
        if (rm.model === '<synthetic>' || rr.isApiErrorMessage) continue;
        var ru = rm.usage;
        if (!ru || typeof ru !== 'object') continue;
        var rIn = num(ru.input_tokens), rRead = num(ru.cache_read_input_tokens),
            rCc = num(ru.cache_creation_input_tokens), rOut = num(ru.output_tokens);
        if (!rIn && !rRead && !rCc && !rOut) continue;
        recon.rawUsageRecords++;
        var rKey = claudeKey(rm, rr, fileKey, ri).key;
        var rg = recon.keys[rKey];
        if (!rg) {
          rg = recon.keys[rKey] = { input: rIn, read: rRead, cc: rCc, output: rOut, cc5: 0, cc1h: 0, splitKnown: false };
        }
        if (rOut > rg.output) rg.output = rOut;
        if (ru.cache_creation && typeof ru.cache_creation === 'object') {
          rg.cc5 = num(ru.cache_creation.ephemeral_5m_input_tokens);
          rg.cc1h = num(ru.cache_creation.ephemeral_1h_input_tokens);
          rg.splitKnown = true;
        }
      }

      var got = claudeCalls(recs, callCtx);
      for (var c = 0; c < got.calls.length; c++) {
        var call = got.calls[c];
        if (seenKey[call.key]) { replayDropped++; continue; }   /* same response, another file */
        seenKey[call.key] = 1;
        calls.push(call);
      }
      fileReports.push({
        name: file.name, kind: 'claude-code', records: parsed.records.length, badLines: parsed.badLines,
        replayDuplicates: deduped.duplicates, agentId: agentId, depth: depth, calls: got.calls.length,
        skippedSynthetic: got.skippedSynthetic, skippedZero: got.skippedZero
      });
    }

    if (replayDropped) warnings.push(replayDropped + ' API response(s) replayed across transcripts were counted once.');

    var distinct = { count: 0, fresh: 0, read: 0, write5m: 0, write1h: 0, output: 0 };
    for (var rkey in recon.keys) {
      var rk = recon.keys[rkey];
      if (!rk.splitKnown && rk.cc > 0) { rk.cc1h = rk.cc; rk.cc5 = 0; }
      distinct.count++;
      distinct.fresh += rk.input;
      distinct.read += rk.read;
      distinct.write5m += rk.cc5;
      distinct.write1h += rk.cc1h;
      distinct.output += rk.output;
    }
    var unresolved = 0;
    for (var uc = 0; uc < calls.length; uc++) if (calls[uc].synthesizedKey) unresolved++;

    for (var i2 = 0; i2 < calls.length; i2++) {
      var tc = calls[i2].toolCalls;
      for (var t = 0; t < tc.length; t++) {
        var res = toolResults[tc[t].id];
        tc[t].isError = !!(res && res.isError);
        tc[t].resultSnippet = res ? res.short : '';
        tc[t].callKey = tc[t].name + ':' + hashStr(JSON.stringify(tc[t].input || {}));
      }
    }

    for (var aid in metaByAgent) {
      var mm = metaByAgent[aid];
      evidence.agents[aid] = {
        id: aid, type: mm.agentType || null, description: mm.description || null,
        depth: num(mm.spawnDepth) || 1, parent: mm.parentAgentId || null, model: mm.model || null
      };
    }

    calls.sort(function (a, b) { return a.ts - b.ts; });

    var sessions = {};
    for (var s = 0; s < calls.length; s++) {
      var cc = calls[s], sid = cc.session || 'unknown';
      if (!sessions[sid]) {
        sessions[sid] = {
          id: sid, tool: 'claude-code',
          title: sessionInfo[sid] ? sessionInfo[sid].title : null,
          cwd: sessionInfo[sid] ? sessionInfo[sid].cwd : null,
          version: sessionInfo[sid] ? sessionInfo[sid].version : null,
          compactions: compactBySession[sid] || [], calls: []
        };
      }
      sessions[sid].calls.push(cc);
    }

    for (var k in evidence) if (Array.isArray(evidence[k])) evidence[k] = uniq(evidence[k]);

    return {
      calls: calls, sessions: sessions, files: fileReports, evidence: evidence, apiErrorNotices: apiErrorNotices,
      recon: { rawUsageRecords: recon.rawUsageRecords, distinctKeys: distinct.count, unresolved: unresolved, tokens: distinct }
    };
  }

  /* =================================================================== CODEX */

  function codexModelByTurn(records) {
    var byTurn = Object.create(null), last = null;
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      if (r.type === 'turn_context' && r.payload) {
        if (r.payload.turn_id) byTurn[r.payload.turn_id] = r.payload.model || null;
        if (r.payload.model) last = r.payload.model;
      }
    }
    return { byTurn: byTurn, last: last };
  }

  function codexUsageFromEvent(ev) {
    /* Older rollouts carry usage only on event_msg / token_count. Read
     * defensively; the shape moved between CLI versions. */
    var p = ev.payload || {}, info = p.info || p;
    var cand = info.total_token_usage || info.last_token_usage || info.usage || null;
    if (!cand) return null;
    return {
      input_tokens: num(cand.input_tokens), cached_input_tokens: num(cand.cached_input_tokens),
      cache_write_input_tokens: num(cand.cache_write_input_tokens),
      output_tokens: num(cand.output_tokens), reasoning_output_tokens: num(cand.reasoning_output_tokens)
    };
  }

  /* Provider namespace for Codex dedupe keys. session_meta.model_provider is
   * the field that actually exists in rollouts; when it is absent the
   * namespace is an explicit unknown-provider instead of collapsing into
   * 'openai'. Two rollouts that differ only in provider must not share a
   * response_id key. */
  function codexProviderNs(meta) {
    var p = meta && typeof meta.model_provider === 'string' ? meta.model_provider.trim() : '';
    return p || 'unknown-provider';
  }

  function codexKey(providerNs, responseId, sid, ordinal) {
    if (responseId) return { key: 'codex:' + providerNs + ':' + responseId, source: 'response_id', synthesized: false };
    return {
      key: 'codex:' + providerNs + ':anon:' + sid + ':' + ordinal,
      source: 'anon', synthesized: true
    };
  }

  function parseCodex(files, warnings) {
    var calls = [], byResponse = Object.create(null), sessions = {}, fileReports = [];
    var toolCalls = [], toolOutputs = Object.create(null);
    var replayDropped = 0, duplicateTokenEvents = 0, eventOnlyCalls = 0;
    /* Independent distinct-key pass, see parseClaude. */
    var recon = {
      rawUsageRecords: 0, distinctKeys: 0, unresolved: 0,
      tokens: { fresh: 0, read: 0, write5m: 0, write1h: 0, output: 0 }
    };

    for (var f = 0; f < files.length; f++) {
      var file = files[f];
      var parsed = parseJSONL(file.text);
      var recs = parsed.records;
      var meta = null;
      for (var i = 0; i < recs.length; i++) if (recs[i].type === 'session_meta') { meta = recs[i].payload || {}; break; }

      var sid = (meta && (meta.id || meta.session_id)) || file.name.replace(/^.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i, '$1');
      var parent = (meta && meta.parent_thread_id) || null;
      var depth = 0;
      if (parent) depth = (meta.source && typeof meta.source === 'object' && num(meta.source.depth)) || 1;
      var models = codexModelByTurn(recs);
      var cliVersion = (meta && meta.cli_version) || null;
      var providerNs = codexProviderNs(meta);

      if (!sessions[sid]) {
        sessions[sid] = {
          id: sid, tool: 'codex', title: null,
          cwd: (meta && meta.cwd) || null, version: cliVersion,
          provider: (meta && meta.model_provider) || 'openai',
          parent: parent, depth: depth, originator: (meta && meta.originator) || null,
          compactions: [], calls: []
        };
      }

      var fileCalls = 0;
      for (var j = 0; j < recs.length; j++) {
        var r = recs[j], p = r.payload || {}, ts = ms(r.timestamp);

        if (r.type === 'token_usage_record' && p.usage) {
          var u = p.usage;
          var ck = codexKey(providerNs, p.response_id, sid, r.ordinal !== undefined ? r.ordinal : j);
          var key = ck.key;
          recon.rawUsageRecords++;
          if (byResponse[key]) { replayDropped++; continue; }
          recon.distinctKeys++;
          if (ck.synthesized) recon.unresolved++;
          recon.tokens.fresh += Math.max(0, num(u.input_tokens) - num(u.cached_input_tokens) - num(u.cache_write_input_tokens));
          recon.tokens.read += num(u.cached_input_tokens);
          recon.tokens.write5m += num(u.cache_write_input_tokens);
          recon.tokens.output += num(u.output_tokens);
          var call = {
            key: key, keySource: ck.source, synthesizedKey: ck.synthesized,
            id: p.response_id || null, ts: ts, model: models.byTurn[p.turn_id] || models.last || null,
            session: sid, depth: depth, agentId: parent ? sid : null, thread: sid,
            provider: (meta && meta.model_provider) || 'openai',
            input: num(u.input_tokens), read: num(u.cached_input_tokens),
            write: num(u.cache_write_input_tokens), output: num(u.output_tokens),
            reasoning: num(u.reasoning_output_tokens), turnId: p.turn_id || null,
            source: 'token_usage_record', toolCalls: [], apiError: null, diag: null
          };
          byResponse[key] = call;
          calls.push(call);
          fileCalls++;
        } else if (r.type === 'event_msg' && p.type === 'token_count') {
          if (codexUsageFromEvent(r)) duplicateTokenEvents++;   /* read, not counted: the record wins */
        } else if (r.type === 'response_item') {
          if (p.type === 'function_call' || p.type === 'custom_tool_call') {
            var cid = p.call_id || p.id;
            if (cid) {
              var input = p.input !== undefined ? p.input : p.arguments;
              toolCalls.push({ id: cid, name: p.name || p.type, input: input, ts: ts, sid: sid,
                callKey: (p.name || p.type) + ':' + hashStr(typeof input === 'string' ? input : JSON.stringify(input || {})) });
            }
          } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
            var ocid = p.call_id;
            if (ocid) {
              var raw = p.output, txt = typeof raw === 'string' ? raw : JSON.stringify(raw || '');
              toolOutputs[ocid] = { isError: /(\berror\b|failed|exited with code [1-9]|exit code [1-9]|rejected|refused)/i.test(txt) };
            }
          }
        }
      }
      fileReports.push({ name: file.name, kind: 'codex', records: parsed.records.length, badLines: parsed.badLines, calls: fileCalls, sessionId: sid, depth: depth });
    }

    if (replayDropped) warnings.push(replayDropped + ' Codex response(s) replayed in a resumed rollout were counted once.');
    if (duplicateTokenEvents) warnings.push(duplicateTokenEvents + ' token_count event(s) duplicate a token_usage_record; counted from the record only.');

    for (var k = 0; k < calls.length; k++) {
      var c = calls[k];
      /* cached tokens sit inside input_tokens, and so do cache writes */
      c.fresh = Math.max(0, c.input - c.read - c.write);
      c.cc = c.write; c.cc5 = c.write; c.cc1h = 0;
      c.ctx = c.fresh + c.read + c.write;
    }

    for (var t = 0; t < toolCalls.length; t++) {
      var tc = toolCalls[t];
      var out = toolOutputs[tc.id];
      tc.isError = !!(out && out.isError);
    }
    /* attach each tool call to the response that follows it in the same session */
    var bySession = {};
    for (var s = 0; s < calls.length; s++) (bySession[calls[s].session] = bySession[calls[s].session] || []).push(calls[s]);
    for (var sid2 in bySession) {
      var list = bySession[sid2];
      list.sort(function (a, b) { return a.ts - b.ts; });
      for (var t2 = 0; t2 < toolCalls.length; t2++) {
        var call2 = toolCalls[t2];
        if (call2.sid !== sid2) continue;
        var owner = null;
        for (var q = 0; q < list.length; q++) if (list[q].ts >= call2.ts) { owner = list[q]; break; }
        if (!owner) owner = list[list.length - 1];
        if (owner) owner.toolCalls.push(call2);
      }
    }

    calls.sort(function (a, b) { return a.ts - b.ts; });
    for (var s2 = 0; s2 < calls.length; s2++) sessions[calls[s2].session] && sessions[calls[s2].session].calls.push(calls[s2]);

    return { calls: calls, sessions: sessions, files: fileReports, toolCalls: toolCalls, eventOnlyCalls: eventOnlyCalls, recon: recon };
  }

  /* -------------------------------------------------------------- costing */
  function costCall(c) {
    var pr = price(c.model, c.provider);
    c.price = pr;
    var rateIn = pr.p ? pr.p.in : 0, rateOut = pr.p ? pr.p.out : 0,
        rateHit = pr.p ? pr.p.hit : 0, rate5 = pr.p ? pr.p.w5 : 0, rate1h = pr.p ? pr.p.w1h : 0;
    c.paid = c.fresh + (c.cc5 || 0) + (c.cc1h || 0);
    c.costParts = {
      input: c.fresh / 1e6 * rateIn,
      read: c.read / 1e6 * rateHit,
      write5m: (c.cc5 || 0) / 1e6 * rate5,
      write1h: (c.cc1h || 0) / 1e6 * rate1h,
      output: c.output / 1e6 * rateOut
    };
    c.cost = c.costParts.input + c.costParts.read + c.costParts.write5m + c.costParts.write1h + c.costParts.output;
    c.costKnown = !!(pr.p && pr.known);
    c.effRatePaid = c.paid > 0 ? (c.costParts.input + c.costParts.write5m + c.costParts.write1h) / c.paid * 1e6 : 0;
    c.hitRate = rateHit;
    return c;
  }

  /* ------------------------------------------------------------- analysis */
  function streamKey(c) { return (c.tool || '') + '|' + (c.session || '') + '|' + (c.agentId || 'main'); }

  function analyzeMisses(calls) {
    var streams = {};
    for (var i = 0; i < calls.length; i++) (streams[streamKey(calls[i])] = streams[streamKey(calls[i])] || []).push(calls[i]);

    var misses = [];
    for (var sk in streams) {
      var list = streams[sk];
      list.sort(function (a, b) { return a.ts - b.ts; });
      var prev = null;
      for (var i2 = 0; i2 < list.length; i2++) {
        var c = list[i2];
        c.streamIndex = i2;
        c.gapMs = prev && isFinite(c.ts) && isFinite(prev.ts) ? c.ts - prev.ts : null;
        c.modelChanged = !!(prev && c.model && prev.model && c.model !== prev.model);
        c.ctxShrink = !!(prev && prev.ctx >= COMPACT_FLOOR && c.ctx < prev.ctx * COMPACT_RATIO);
        c.afterCompaction = false;

        if (prev) {
          var reusable = Math.max(prev.ctx - c.read, 0);
          var rebuilt = Math.min(c.paid, reusable);
          var verdict = c.diag && c.diag.type ? c.diag.type : null;
          if (verdict && c.diag.cache_missed_input_tokens !== undefined) {
            rebuilt = Math.min(c.paid, Math.max(rebuilt, num(c.diag.cache_missed_input_tokens)));
            c.rebuiltSource = 'diagnostics.cache_missed_input_tokens';
          }
          c.rebuilt = rebuilt;

          if (rebuilt >= HEAVY_MISS_TOKENS) {
            var cause = inferCause(c, prev, verdict);
            var leak = rebuilt * Math.max(0, (c.effRatePaid - c.hitRate)) / 1e6;
            var miss = {
              ts: c.ts, session: c.session, agentId: c.agentId, depth: c.depth, model: c.model,
              cause: cause.key, reason: cause.reason, verdict: verdict,
              rebuilt: rebuilt, leak: leak, gapMs: c.gapMs, prevCtx: prev.ctx,
              evidence: cause.evidence, estimated: cause.estimated
            };
            c.miss = miss;
            misses.push(miss);
          }
        }
        prev = c;
      }
    }
    return misses;
  }

  function inferCause(c, prev, verdict) {
    /* Inference order, first match wins; then the API verdict overrides what it
     * can actually speak to (it never speaks to the first call of a stream). */
    var key, reason, estimated = true, evidence = [];

    if (c.modelChanged) {
      key = 'model_switch'; reason = 'model changed since the previous request';
      evidence.push(prev.model + ' -> ' + c.model);
    } else if (c.afterCompaction || c.ctxShrink) {
      key = 'cache_rebuild'; reason = 'context compacted between requests'; estimated = false;
      evidence.push('context ' + Math.round(prev.ctx / 1000) + 'k -> ' + Math.round(c.ctx / 1000) + 'k');
    } else if (c.streamIndex === 0) {
      key = 'cache_rebuild'; reason = c.agentId ? 'first request of a subagent' : 'first request of the session';
      estimated = false;
      evidence.push('cold start, ' + Math.round(c.ctx / 1000) + 'k tokens');
    } else {
      var ttl = ttlOf(prev, c);
      if (c.gapMs !== null && c.gapMs >= ttl - TTL_SLACK) {
        key = 'cache_rebuild'; reason = 'idle longer than the cache lifetime';
        evidence.push('gap ' + fmtDur(c.gapMs) + ' >= TTL ' + fmtDur(ttl));
        evidence.push(Math.round(c.rebuilt / 1000) + 'k rebuilt at write price');
      } else {
        key = 'cache_rebuild'; reason = 'prefix changed while the cache should still have been warm';
        evidence.push('gap ' + fmtDur(c.gapMs || 0));
      }
    }

    if (verdict) {
      if (verdict === 'model_changed') { key = 'model_switch'; reason = 'API verdict: model_changed'; estimated = false; }
      else if (verdict === 'tools_changed') { key = 'cache_rebuild'; reason = 'API verdict: tools_changed'; estimated = false; }
      else if (verdict === 'system_changed') { key = 'cache_rebuild'; reason = 'API verdict: system_changed'; estimated = false; }
      else if (verdict === 'messages_changed') {
        /* the verdict speaks to the message prefix, not to the model: a model
           change in the same request is billed under the rebuild, not here */
        key = 'cache_rebuild';
        reason = (c.afterCompaction || c.ctxShrink) ? 'API verdict: messages_changed after compaction'
                                                    : 'API verdict: messages_changed (prefix edited)';
        estimated = false;
      } else if (verdict === 'unavailable') { reason = 'API verdict: diagnostics unavailable (server side)'; estimated = false; }
      else if (verdict === 'previous_message_not_found') { evidence.push('API verdict: previous_message_not_found'); }
      evidence.push('verdict: ' + verdict);
    }
    return { key: key, reason: reason, estimated: estimated, evidence: evidence };
  }

  function ttlOf(prev, c) {
    if ((c.provider === 'openai' || (c.tool === 'codex'))) return TTL_CODEX;
    if (prev.cc1h > prev.cc5) return TTL_1H;
    if (prev.cc5 > prev.cc1h) return TTL_5M;
    return TTL_5M;
  }

  function markCompactionWindows(sessions) {
    for (var sid in sessions) {
      var s = sessions[sid];
      if (!s.compactions || !s.compactions.length) continue;
      for (var i = 0; i < s.calls.length; i++) {
        var c = s.calls[i];
        for (var k = 0; k < s.compactions.length; k++) {
          var cp = s.compactions[k];
          if (isFinite(cp.ts) && c.ts >= cp.ts && c.ts - cp.ts < 10 * 60 * 1000) c.afterCompaction = true;
        }
      }
    }
    /* ctx shrink is a compaction too, even without a marker (Codex writes none) */
    for (var sid2 in sessions) {
      var list = sessions[sid2].calls;
      for (var j = 1; j < list.length; j++) {
        var p = list[j - 1], q = list[j];
        if (!(p.agentId && q.agentId && p.agentId === q.agentId)) continue;
        if (p.ctx >= COMPACT_FLOOR && q.ctx < p.ctx * COMPACT_RATIO) q.afterCompaction = true;
      }
    }
  }

  function detectRetryLoops(calls) {
    var loops = [], retryCalls = [];
    var streams = {};
    for (var i = 0; i < calls.length; i++) (streams[streamKey(calls[i])] = streams[streamKey(calls[i])] || []).push(calls[i]);
    for (var sk in streams) {
      var list = streams[sk].sort(function (a, b) { return a.ts - b.ts; });
      var seq = [];
      for (var j = 0; j < list.length; j++) {
        for (var t = 0; t < list[j].toolCalls.length; t++) seq.push({ call: list[j], tool: list[j].toolCalls[t] });
      }
      var runStart = -1, runKey = null;
      for (var q = 0; q <= seq.length; q++) {
        var cur = q < seq.length ? seq[q] : null;
        var key = cur ? cur.tool.callKey : null;
        var tooFar = cur && runStart >= 0 && (cur.call.ts - seq[q - 1].call.ts) > 5 * 60 * 1000;
        if (key !== runKey || tooFar) {
          if (runKey && q - runStart >= 3) {
            var members = seq.slice(runStart, q);
            var repeats = members.slice(1);
            var errs = sum(members, function (m) { return m.tool.isError ? 1 : 0; });
            /* identical calls in separate turns are a habit, not a retry loop:
               a loop repeats a call that is failing. */
            if (errs === 0) { runStart = q; runKey = key; continue; }
            loops.push({
              tool: members[0].tool.name, key: runKey, count: members.length,
              session: members[0].call.session, agentId: members[0].call.agentId,
              firstTs: members[0].call.ts, lastTs: members[members.length - 1].call.ts,
              errors: errs,
              calls: members.map(function (m) { return m.call; })
            });
            for (var r = 0; r < repeats.length; r++) if (retryCalls.indexOf(repeats[r].call) < 0) retryCalls.push(repeats[r].call);
          }
          runStart = q; runKey = key;
        }
      }
    }
    return { loops: loops, retryCalls: retryCalls };
  }

  function toolNamesUsed(calls) {
    var used = [];
    for (var i = 0; i < calls.length; i++) for (var t = 0; t < calls[i].toolCalls.length; t++) {
      var n = calls[i].toolCalls[t].name;
      if (n) used.push(n);
    }
    return uniq(used);
  }

  function buildCauses(ctx) {
    var calls = ctx.calls, misses = ctx.misses, total = ctx.totalCost;
    var cards = {};

    /* 1 — subagent nesting */
    var subCalls = calls.filter(function (c) { return !!c.agentId; });
    var nestedCalls = subCalls.filter(function (c) { return c.depth >= 2; });
    var agentIds = uniq(subCalls.map(function (c) { return c.agentId; }));
    cards.subagent_nesting = {
      key: 'subagent_nesting', title: CAUSE_TITLES.subagent_nesting,
      status: 'observed',
      events: agentIds.length,
      tokens: sum(subCalls, function (c) { return c.ctx; }),
      billed: sum(subCalls, function (c) { return c.cost; }),
      avoidable: sum(nestedCalls, function (c) { return c.cost; }),
      detail: {
        subagentStreams: agentIds.length,
        subagentRequests: subCalls.length,
        nestedStreams: uniq(nestedCalls.map(function (c) { return c.agentId; })).length,
        nestedRequests: nestedCalls.length,
        peakDepth: sum(subCalls, function (c) { return c.depth; }) ? Math.max.apply(null, subCalls.map(function (c) { return c.depth; })) : 0,
        agentTypes: ctx.evidence.agents ? Object.keys(ctx.evidence.agents).map(function (k) { return ctx.evidence.agents[k].type; }).filter(Boolean) : []
      },
      evidence: [
        agentIds.length + ' subagent transcript(s), ' + subCalls.length + ' billed request(s)',
        uniq(nestedCalls.map(function (c) { return c.agentId; })).length + ' stream(s) at spawnDepth >= 2'
      ],
      prescription: 'Cap subagent nesting at one level, on a cheaper model.'
    };

    /* 2 — cache rebuilds */
    var rebuild = misses.filter(function (m) { return m.cause === 'cache_rebuild'; });
    var avoidableRebuild = rebuild.filter(function (m) { return /idle longer|prefix changed|tools_changed|system_changed|messages_changed/.test(m.reason); });
    var byReason = {};
    for (var i = 0; i < rebuild.length; i++) {
      var r = rebuild[i].reason.replace(/: .*/, '');
      byReason[r] = (byReason[r] || 0) + 1;
    }
    var coldStarts = calls.filter(function (c) { return c.streamIndex === 0; }).length;
    cards.cache_rebuild = {
      key: 'cache_rebuild', title: CAUSE_TITLES.cache_rebuild,
      status: rebuild.some(function (m) { return m.verdict; }) ? 'mixed' : 'estimated',
      events: rebuild.length,
      tokens: sum(rebuild, function (m) { return m.rebuilt; }),
      billed: sum(rebuild, function (m) { return m.leak; }),
      avoidable: sum(avoidableRebuild, function (m) { return m.leak; }),
      detail: {
        heavyMisses: rebuild.length,
        longestGapMs: rebuild.length ? Math.max.apply(null, rebuild.map(function (m) { return m.gapMs || 0; })) : 0,
        byReason: byReason,
        withVerdict: rebuild.filter(function (m) { return !!m.verdict; }).length,
        medianRebuilt: median(rebuild.map(function (m) { return m.rebuilt; })),
        coldStarts: coldStarts
      },
      evidence: rebuild.slice(0, 3).map(function (m) { return m.reason + ' · ' + Math.round(m.rebuilt / 1000) + 'k rebuilt'; }),
      prescription: 'Compact before a pause, and stop resuming cold threads.'
    };

    /* 3 — retry loops */
    var loops = ctx.retry.loops;
    var retryCost = sum(ctx.retry.retryCalls, function (c) { return c.cost; });
    cards.retry_loop = {
      key: 'retry_loop', title: CAUSE_TITLES.retry_loop,
      status: loops.length ? 'observed' : 'observed',
      events: loops.length,
      tokens: sum(ctx.retry.retryCalls, function (c) { return c.ctx; }),
      billed: retryCost,
      avoidable: retryCost,
      detail: {
        loops: loops.length,
        repeatedCalls: sum(loops, function (l) { return l.count; }),
        errored: sum(loops, function (l) { return l.errors; }),
        topTool: loops.length ? loops.slice().sort(function (a, b) { return b.count - a.count; })[0].tool : null,
        apiErrorNotices: ctx.apiErrorNotices.length
      },
      evidence: loops.slice(0, 3).map(function (l) { return l.count + 'x ' + l.tool + (l.errors ? ' (' + l.errors + ' error results)' : ''); }),
      prescription: 'Stop identical failing tool calls after the second attempt.'
    };

    /* 4 — tool and skill schema tax
     * The fixed prefix (system prompt, tool schemas, skill listing, memory) is
     * paid on every request. Per stream, attribute the prefix share of each
     * request's input cost. Removable part: MCP tools listed but never called,
     * counted as an equal slice of the tool list (conservative: built-ins stay
     * in the denominator, so the slice can only be understated). */
    var prefixByStream = {};
    var schemaBilled = 0;
    for (var j = 0; j < calls.length; j++) {
      var c = calls[j];
      var sk2 = streamKey(c);
      if (prefixByStream[sk2] === undefined) prefixByStream[sk2] = c.ctx;
      if (!c.ctx || !c.costKnown) continue;
      var share = Math.min(1, prefixByStream[sk2] / c.ctx);
      var inputSide = c.costParts.input + c.costParts.read + c.costParts.write5m + c.costParts.write1h;
      schemaBilled += inputSide * share;
    }
    var prefix = ctx.prefixTokens;
    var listed = uniq(ctx.evidence.listedTools || []);
    var used = toolNamesUsed(calls);
    var neverUsed = listed.filter(function (n) { return used.indexOf(n) < 0; });
    var removable = neverUsed.filter(function (n) { return /^mcp__/.test(n); });
    var unusedShare = listed.length ? removable.length / listed.length : 0;
    cards.tool_schema_tax = {
      key: 'tool_schema_tax', title: CAUSE_TITLES.tool_schema_tax,
      status: listed.length ? 'mixed' : 'estimated',
      events: listed.length || Object.keys(prefixByStream).length,
      tokens: prefix * calls.length,
      billed: schemaBilled,
      avoidable: schemaBilled * unusedShare,
      detail: {
        prefixTokens: prefix,
        listingPresent: !!listed.length,
        listedTools: listed.length,
        usedTools: used.length,
        neverUsed: neverUsed.slice(0, 12),
        neverUsedCount: neverUsed.length,
        removable: removable,
        streamsMeasured: Object.keys(prefixByStream).length,
        mcpServers: ctx.evidence.mcpServers || [],
        skills: (ctx.evidence.skills || []).length
      },
      evidence: [
        'fixed prefix ≈ ' + Math.round(prefix / 1000) + 'k tokens, paid on every request',
        listed.length
          ? (removable.length + ' of ' + listed.length + ' listed tools are unused MCP tools')
          : 'no tool listing in this transcript; prefix measured from the first request'
      ],
      prescription: 'Remove MCP servers and skills you never call.'
    };

    /* 5 — model switch */
    var switches = calls.filter(function (c) { return c.modelChanged; });
    var switchLeak = sum(switches, function (c) { return c.miss && c.miss.cause === 'model_switch' ? c.miss.leak : 0; });
    cards.model_switch = {
      key: 'model_switch', title: CAUSE_TITLES.model_switch,
      status: 'observed',
      events: switches.length,
      tokens: sum(switches, function (c) { return c.rebuilt || 0; }),
      billed: switchLeak,
      avoidable: switchLeak,
      detail: {
        switches: switches.length,
        verdicts: switches.filter(function (c) { return c.diag && c.diag.type; }).length,
        pairs: switches.slice(0, 4).map(function (c) { return (c.prevModel || '?') + ' -> ' + c.model; })
      },
      evidence: switches.slice(0, 3).map(function (c) {
        return (c.prevModel || '?') + ' -> ' + c.model +
          (c.miss && c.miss.cause === 'model_switch' ? ' · ' + c.miss.reason : ' · no rebuild charged to the switch');
      }),
      prescription: 'Hold one model for the whole task.'
    };

    var list = CAUSES.map(function (k) { return cards[k]; });
    for (var n = 0; n < list.length; n++) {
      list[n].share = total > 0 ? list[n].billed / total : 0;
      list[n].shareOfWaste = 0;
    }
    var waste = sum(list, function (x) { return x.avoidable; });
    for (var p = 0; p < list.length; p++) list[p].shareOfWaste = waste > 0 ? list[p].avoidable / waste : 0;
    list.sort(function (a, b) { return b.avoidable - a.avoidable || b.billed - a.billed; });
    return { cards: list, waste: waste };
  }

  function median(a) {
    if (!a.length) return 0;
    var b = a.slice().sort(function (x, y) { return x - y; });
    var m = Math.floor(b.length / 2);
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  function buildTimeline(calls) {
    var pts = [], cum = 0;
    var list = calls.slice().sort(function (a, b) { return a.ts - b.ts; });
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      cum += c.cost;
      pts.push({
        t: c.ts, iso: isFinite(c.ts) ? new Date(c.ts).toISOString() : null,
        ctx: c.ctx, cost: round(c.cost, 4), cum: round(cum, 4),
        miss: !!c.miss, missTokens: c.miss ? c.miss.rebuilt : 0, cause: c.miss ? c.miss.cause : null,
        model: c.model, agent: c.agentId ? 'sub' : 'main', depth: c.depth, gapMs: c.gapMs
      });
    }
    /* burn buckets: fixed 5-minute buckets from the first request */
    var buckets = [];
    if (pts.length) {
      var start = pts[0].t, BUCKET = 5 * 60 * 1000;
      for (var b = 0; b < pts.length; b++) {
        var idx = Math.floor((pts[b].t - start) / BUCKET);
        if (!buckets[idx]) buckets[idx] = { i: idx, t: start + idx * BUCKET, cost: 0, tokens: 0, requests: 0, misses: 0 };
        buckets[idx].cost += pts[b].cost;
        buckets[idx].tokens += pts[b].ctx;
        buckets[idx].requests++;
        if (pts[b].miss) buckets[idx].misses++;
      }
      for (var k = 0; k < buckets.length; k++) if (!buckets[k]) buckets[k] = { i: k, t: start + k * BUCKET, cost: 0, tokens: 0, requests: 0, misses: 0 };
      for (var q = 0; q < buckets.length; q++) buckets[q].cost = round(buckets[q].cost, 4);
    }
    /* downsample points for the SVG: at most 240 */
    var stride = Math.max(1, Math.ceil(pts.length / 240));
    var sampled = [];
    for (var s = 0; s < pts.length; s += stride) sampled.push(pts[s]);
    if (sampled[sampled.length - 1] !== pts[pts.length - 1] && pts.length) sampled.push(pts[pts.length - 1]);
    return { points: sampled, all: pts.length, buckets: buckets, start: pts.length ? pts[0].t : null, end: pts.length ? pts[pts.length - 1].t : null };
  }

  function buildPrescriptions(causes) {
    var out = [];
    for (var i = 0; i < causes.length; i++) {
      var c = causes[i];
      if (!(c.avoidable > 0.005)) continue;
      out.push({
        cause: c.key, title: c.prescription,
        saving: c.avoidable,
        config: CONFIG[c.key] || null,
        why: c.evidence.slice(0, 2)
      });
    }
    return out;
  }

  var CONFIG = {
    subagent_nesting: {
      file: '~/.claude/settings.json',
      lang: 'json',
      body: '{\n  "env": {\n    "CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH": "1",\n    "CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS": "4"\n  }\n}'
    },
    cache_rebuild: {
      file: 'habit',
      lang: 'text',
      body: '# before stepping away from a warm session\n/compact\n\n# do not resume a thread to continue a task:\nclaude --continue   # reads a cold checkpoint and repays the prefix'
    },
    retry_loop: {
      file: 'CLAUDE.md',
      lang: 'markdown',
      body: 'Do not call the same tool with identical input more than twice.\nIf a command failed twice, read the error and change the command or stop and report.'
    },
    tool_schema_tax: {
      file: '~/.claude/settings.json',
      lang: 'json',
      body: '{\n  "mcpServers": {\n    // delete every server whose tools you did not call this session\n  }\n}'
    },
    model_switch: {
      file: 'habit',
      lang: 'text',
      body: '# switch models between tasks, not inside one\n/model sonnet   # at the start of a new task'
    }
  };

  /* ---------------------------------------------------------------- report */
  function emptyRecon() {
    return { rawUsageRecords: 0, distinctKeys: 0, unresolved: 0, tokens: { fresh: 0, read: 0, write5m: 0, write1h: 0, output: 0 } };
  }

  function parse(files) {
    var warnings = [], metaByAgent = {}, jsonl = [], skipped = [];

    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f || !f.name) continue;
      if (/\.meta\.json$/i.test(f.name)) {
        try {
          var obj = JSON.parse(f.text);
          var m = /agent-([0-9a-f]+)\.meta\.json$/i.exec(f.name);
          if (m) metaByAgent[m[1]] = obj;
        } catch (e) { warnings.push('Unreadable metadata file: ' + f.name); }
        continue;
      }
      if (!/\.jsonl$/i.test(f.name)) {
        var text = String(f.text || '');
        if (text.indexOf('{"type"') !== 0 && text.indexOf('{"timestamp"') !== 0) { skipped.push(f.name); continue; }
      }
      jsonl.push(f);
    }

    var claudeFiles = [], codexFiles = [], unknown = [];
    for (var j = 0; j < jsonl.length; j++) {
      var parsed = parseJSONL(jsonl[j].text);
      if (!parsed.records.length) { unknown.push(jsonl[j].name); continue; }
      if (looksCodex(parsed.records, jsonl[j].name)) codexFiles.push(jsonl[j]);
      else if (looksClaude(parsed.records, jsonl[j].name)) claudeFiles.push(jsonl[j]);
      else unknown.push(jsonl[j].name);
    }
    if (unknown.length) warnings.push(unknown.length + ' file(s) were not recognised as Claude Code or Codex transcripts and were skipped.');

    var claude = claudeFiles.length ? parseClaude(claudeFiles, metaByAgent, warnings) : { calls: [], sessions: {}, files: [], evidence: { agents: {}, mcpServers: [], skills: [], listedTools: [], memoryFiles: [] }, apiErrorNotices: [], recon: emptyRecon() };
    var codex = codexFiles.length ? parseCodex(codexFiles, warnings) : { calls: [], sessions: {}, files: [], toolCalls: [], recon: emptyRecon() };

    var calls = claude.calls.concat(codex.calls);
    calls.sort(function (a, b) { return a.ts - b.ts; });

    var sessions = {};
    for (var k in claude.sessions) sessions[k] = claude.sessions[k];
    for (var k2 in codex.sessions) sessions[k2] = codex.sessions[k2];
    markCompactionWindows(sessions);

    for (var c = 0; c < calls.length; c++) {
      calls[c].tool = (calls[c].tool || (sessions[calls[c].session] && sessions[calls[c].session].tool) || 'claude-code');
      costCall(calls[c]);
    }

    /* prev call per stream, for model switch detail */
    var streams = {};
    for (var s = 0; s < calls.length; s++) (streams[streamKey(calls[s])] = streams[streamKey(calls[s])] || []).push(calls[s]);
    for (var sk in streams) {
      var list = streams[sk].sort(function (a, b) { return a.ts - b.ts; });
      for (var q = 0; q < list.length; q++) list[q].prevModel = q > 0 ? list[q - 1].model : null;
    }

    var misses = analyzeMisses(calls);
    var retry = detectRetryLoops(calls);

    var totalCost = sum(calls, function (x) { return x.cost; });
    var totalKnown = sum(calls.filter(function (x) { return x.costKnown; }), function (x) { return x.cost; });

    /* fixed prefix per session = context of the first request of the main stream */
    var prefixTokens = 0, mainFirst = null;
    for (var t = 0; t < calls.length; t++) {
      if (!calls[t].agentId && isFinite(calls[t].ts)) { if (!mainFirst || calls[t].ts < mainFirst.ts) mainFirst = calls[t]; }
    }
    prefixTokens = mainFirst ? mainFirst.ctx : (calls.length ? Math.min.apply(null, calls.map(function (x) { return x.ctx; })) : 0);

    var context = {
      calls: calls, misses: misses, totalCost: totalCost, retry: retry,
      evidence: claude.evidence, apiErrorNotices: claude.apiErrorNotices, prefixTokens: prefixTokens
    };
    var built = buildCauses(context);
    var timeline = buildTimeline(calls);

    var models = {};
    for (var m2 = 0; m2 < calls.length; m2++) {
      var key = calls[m2].model || 'unknown';
      if (!models[key]) models[key] = { model: key, calls: 0, tokens: 0, cost: 0, priceKnown: true, priceKey: calls[m2].price ? calls[m2].price.key : null };
      models[key].calls++;
      models[key].tokens += calls[m2].ctx + calls[m2].output;
      models[key].cost += calls[m2].cost;
      if (!calls[m2].costKnown) models[key].priceKnown = false;
    }

    var unpriced = calls.filter(function (x) { return !x.costKnown; });
    if (unpriced.length) warnings.push(unpriced.length + ' request(s) used a model missing from the price table; their tokens are counted but not priced.');

    /* Reconciliation: the per-tool distinct-key pass (raw records, namespaced
     * IDs, token sums) must agree with the kept call list, its token totals,
     * and the per-model / per-session buckets. A grouping regression fails
     * loudly here instead of silently shifting a column. */
    var totalFresh = sum(calls, function (x) { return x.fresh; });
    var totalRead = sum(calls, function (x) { return x.read; });
    var totalWrite5m = sum(calls, function (x) { return x.cc5 || 0; });
    var totalWrite1h = sum(calls, function (x) { return x.cc1h || 0; });
    var totalOutput = sum(calls, function (x) { return x.output; });

    var reconTokens = {
      fresh: claude.recon.tokens.fresh + codex.recon.tokens.fresh,
      read: claude.recon.tokens.read + codex.recon.tokens.read,
      write5m: claude.recon.tokens.write5m + codex.recon.tokens.write5m,
      write1h: claude.recon.tokens.write1h + codex.recon.tokens.write1h,
      output: claude.recon.tokens.output + codex.recon.tokens.output
    };
    var distinctIds = claude.recon.distinctKeys + codex.recon.distinctKeys;
    var rawUsageRecords = claude.recon.rawUsageRecords + codex.recon.rawUsageRecords;
    var unresolvedCount = claude.recon.unresolved + codex.recon.unresolved;
    var mismatches = [];
    if (distinctIds !== calls.length) mismatches.push('distinct IDs ' + distinctIds + ' != kept requests ' + calls.length);
    if (rawUsageRecords < distinctIds) mismatches.push('raw usage records ' + rawUsageRecords + ' < distinct IDs ' + distinctIds);
    var tokenNames = ['fresh', 'read', 'write5m', 'write1h', 'output'];
    var totalTokens = { fresh: totalFresh, read: totalRead, write5m: totalWrite5m, write1h: totalWrite1h, output: totalOutput };
    for (var ti = 0; ti < tokenNames.length; ti++) {
      var tn = tokenNames[ti];
      if (reconTokens[tn] !== totalTokens[tn]) mismatches.push('distinct-ID ' + tn + ' ' + reconTokens[tn] + ' != totals ' + totalTokens[tn]);
    }
    var modelCalls = 0, modelTokens = 0;
    for (var mk in models) { modelCalls += models[mk].calls; modelTokens += models[mk].tokens; }
    if (modelCalls !== calls.length) mismatches.push('model bucket calls ' + modelCalls + ' != requests ' + calls.length);
    var tokenTotalAll = totalFresh + totalRead + totalWrite5m + totalWrite1h + totalOutput;
    if (modelTokens !== tokenTotalAll) mismatches.push('model bucket tokens ' + modelTokens + ' != token total ' + tokenTotalAll);
    var sessionRequests = 0;
    for (var sid3 in sessions) sessionRequests += sessions[sid3].calls.length;
    if (sessionRequests !== calls.length) mismatches.push('session bucket requests ' + sessionRequests + ' != requests ' + calls.length);

    var reconciliation = {
      ok: mismatches.length === 0,
      rawUsageRecords: rawUsageRecords,
      distinctIds: distinctIds,
      keptRequests: calls.length,
      unresolved: unresolvedCount,
      tokens: reconTokens,
      mismatches: mismatches
    };
    if (mismatches.length) warnings.push('Reconciliation check failed: ' + mismatches.join('; '));
    if (unresolvedCount) warnings.push(unresolvedCount + ' request(s) carried no response ID and were kept under synthesized unknown-ID keys.');

    var first = timeline.start, last = timeline.end;
    var activeMs = 0;
    for (var a = 1; a < calls.length; a++) {
      var gap = calls[a].ts - calls[a - 1].ts;
      if (isFinite(gap) && gap > 0 && gap < 30 * 60 * 1000) activeMs += gap;
    }

    var tool = claudeFiles.length && codexFiles.length ? 'mixed' : (codexFiles.length ? 'codex' : 'claude-code');

    return {
      version: VERSION, priceAsOf: PRICE_ASOF, tool: tool,
      meta: {
        sessions: Object.keys(sessions).length,
        calls: calls.length,
        files: claude.files.concat(codex.files),
        warnings: warnings,
        skippedFiles: skipped,
        firstTs: isFinite(first) ? new Date(first).toISOString() : null,
        lastTs: isFinite(last) ? new Date(last).toISOString() : null,
        spanMs: isFinite(first) && isFinite(last) ? last - first : 0,
        activeMs: activeMs,
        models: Object.keys(models).map(function (k) { return models[k]; }).sort(function (a2, b2) { return b2.cost - a2.cost; }),
        unpricedRequests: unpriced.length,
        unresolvedCount: unresolvedCount,
        reconciliation: reconciliation,
        priceAsOf: PRICE_ASOF
      },
      totals: {
        cost: round(totalCost, 4),
        knownCost: round(totalKnown, 4),
        requests: calls.length,
        tokens: {
          fresh: totalFresh,
          read: totalRead,
          write5m: totalWrite5m,
          write1h: totalWrite1h,
          output: totalOutput,
          peakCtx: calls.length ? Math.max.apply(null, calls.map(function (x) { return x.ctx; })) : 0
        },
        cacheHitRate: (function () {
          var paid = sum(calls, function (x) { return x.paid; });
          var read = sum(calls, function (x) { return x.read; });
          return paid + read > 0 ? read / (paid + read) : 0;
        })()
      },
      waste: { total: round(built.waste, 4), share: totalCost > 0 ? built.waste / totalCost : 0 },
      causes: built.cards.map(function (c) {
        return {
          key: c.key, title: c.title, status: c.status, rank: 0,
          events: c.events, tokens: Math.round(c.tokens), billed: round(c.billed, 4),
          avoidable: round(c.avoidable, 4), share: round(c.share, 4), shareOfWaste: round(c.shareOfWaste, 4),
          detail: c.detail, evidence: c.evidence, prescription: c.prescription
        };
      }),
      timeline: timeline,
      prescriptions: buildPrescriptions(built.cards),
      sessions: Object.keys(sessions).map(function (id) {
        var s = sessions[id];
        var sc = s.calls.filter(function (x) { return x.cost !== undefined; });
        return {
          id: id, tool: s.tool, title: s.title, cwd: s.cwd, version: s.version,
          provider: s.provider || null,
          parent: s.parent || null, depth: s.depth || 0,
          requests: sc.length,
          cost: round(sum(sc, function (x) { return x.cost; }), 4),
          firstTs: sc.length ? new Date(sc[0].ts).toISOString() : null,
          lastTs: sc.length ? new Date(sc[sc.length - 1].ts).toISOString() : null
        };
      })
    };
  }

  return {
    VERSION: VERSION, PRICE_ASOF: PRICE_ASOF,
    PRICES: PRICES, parse: parse, price: price,
    _internal: { parseJSONL: parseJSONL, claudeDedupe: claudeDedupe, median: median, hashStr: hashStr }
  };
});
