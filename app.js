/* Quota Autopsy — intake, report rendering, unlock, share card.
 * No dependencies. No network except the Base RPC read when a payment is verified. */
(function () {
  'use strict';

  /* ---------------------------------------------------------------- config */
  var USDC_ADDR = '0x7e00EB1D9723593FA9368494F745663a19755216';
  var USDC_CONTRACT = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  var PRICE_USDC = 5;
  var RPC_URLS = ['https://mainnet.base.org', 'https://base.drpc.org', 'https://1rpc.io/base'];
  var TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  var LS_UNLOCK = 'qa.unlock.v1';
  var LS_THEME = 'qa.theme.v1';
  var LS_USED_TX = 'agentacc.used_tx.v1';
  var PRODUCT_ID = 'quota-autopsy';
  var NOT_FOUND_MSG = 'Transaction not found on Base. Check that you pasted the full tx hash from Base (not Ethereum mainnet or another network), or wait a moment if it is still confirming.';
  var RPC_FAIL_MSG = 'Could not reach Base RPC from this page. Your payment is unaffected — retry, or verify later with the same hash.';

  var CAUSE_NOTE = {
    subagent_nesting: 'Every subagent is its own context window, paid again on every request it makes.',
    cache_rebuild: 'A warm cache turn costs a fraction of a rebuild. These are the rebuilds.',
    retry_loop: 'The same failing call, repeated. Each repeat re-sends the whole context.',
    tool_schema_tax: 'Tool schemas, skills and memory are in the prefix of every request, used or not.',
    model_switch: 'The cache is per model. Switching mid-task pays the prefix again.'
  };

  var state = { files: [], report: null, unlocked: null, openCause: null, source: 'drop' };

  /* ----------------------------------------------------------------- utils */
  function $(id) { return document.getElementById(id); }
  function on(el, ev, fn) { if (el) el.addEventListener(ev, fn); }
  function money(n) {
    if (!isFinite(n)) return '$0.00';
    var neg = n < 0; n = Math.abs(n);
    var s = n >= 1000 ? n.toFixed(0).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : n.toFixed(2);
    return (neg ? '-$' : '$') + s;
  }
  function pct(n) { return (n * 100).toFixed(n < 0.1 && n > 0 ? 1 : 0) + '%'; }
  function tok(n) {
    if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(Math.round(n));
  }
  function timeOf(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function dateOf(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return d.toLocaleDateString([], { year: 'numeric', month: 'short', day: '2-digit' });
  }
  function dur(ms) {
    if (!isFinite(ms) || ms <= 0) return '—';
    var m = Math.round(ms / 60000);
    if (m < 60) return m + ' min';
    var h = Math.floor(m / 60), r = m % 60;
    return h + ' h' + (r ? ' ' + r + ' min' : '');
  }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.hidden = true; }, 2200);
  }
  function caseNo(report) {
    var seed = (report.meta.files || []).map(function (f) { return f.name + ':' + f.records; }).join('|');
    var h = 2166136261;
    for (var i = 0; i < seed.length; i++) { h ^= seed.charCodeAt(i); h = (h * 16777619) >>> 0; }
    return 'QA-' + (h % 100000).toString().padStart(5, '0');
  }

  /* ----------------------------------------------------------------- theme */
  function setTheme(t) {
    document.documentElement.setAttribute('data-theme', t);
    try { localStorage.setItem(LS_THEME, t); } catch (e) {}
  }
  try {
    var saved = localStorage.getItem(LS_THEME);
    if (saved) document.documentElement.setAttribute('data-theme', saved);
  } catch (e) {}
  on($('theme'), 'click', function () {
    setTheme(document.documentElement.getAttribute('data-theme') === 'lab' ? 'paper' : 'lab');
    if (state.report) drawChart(state.report);
  });

  /* ------------------------------------------------------------ file intake */
  function readEntry(entry, path, out) {
    return new Promise(function (resolve) {
      if (!entry) return resolve();
      if (entry.isFile) {
        entry.file(function (f) {
          var rel = (path ? path + '/' : '') + f.name;
          if (/\.jsonl$|\.meta\.json$/i.test(f.name)) {
            var r = new FileReader();
            r.onload = function () { out.push({ name: rel, text: String(r.result) }); resolve(); };
            r.onerror = function () { resolve(); };
            r.readAsText(f);
          } else resolve();
        }, function () { resolve(); });
      } else if (entry.isDirectory) {
        var reader = entry.createReader();
        var all = [];
        (function next() {
          reader.readEntries(function (entries) {
            if (!entries.length) {
              Promise.all(all.map(function (e) { return readEntry(e, (path ? path + '/' : '') + entry.name, out); }))
                .then(resolve);
              return;
            }
            all = all.concat(Array.prototype.slice.call(entries));
            next();
          }, function () { resolve(); });
        })();
      } else resolve();
    });
  }

  function handleDrop(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    $('drop').classList.remove('over');
    var dt = ev.dataTransfer;
    if (!dt) return;
    var out = [];
    var entries = [];
    if (dt.items && dt.items.length && dt.items[0].webkitGetAsEntry) {
      for (var i = 0; i < dt.items.length; i++) {
        var e = dt.items[i].webkitGetAsEntry();
        if (e) entries.push(e);
      }
    }
    if (entries.length) {
      Promise.all(entries.map(function (en) { return readEntry(en, '', out); })).then(function () {
        intake(out);
      });
    } else if (dt.files && dt.files.length) {
      readFiles(Array.prototype.slice.call(dt.files)).then(intake);
    }
  }

  function readFiles(files) {
    return Promise.all(files.filter(function (f) { return /\.jsonl$|\.meta\.json$/i.test(f.name); })
      .map(function (f) {
        return new Promise(function (resolve) {
          var r = new FileReader();
          r.onload = function () {
            resolve({ name: f.webkitRelativePath || f.name, text: String(r.result) });
          };
          r.onerror = function () { resolve(null); };
          r.readAsText(f);
        });
      })).then(function (list) { return list.filter(Boolean); });
  }

  function intake(files) {
    if (!files || !files.length) {
      toast('No .jsonl transcripts in that drop.');
      return;
    }
    var report;
    try {
      report = window.QuotaAutopsy.parse(files);
    } catch (e) {
      toast('Could not read that drop: ' + e.message);
      return;
    }
    if (!report.meta.calls) {
      toast('Those files held no Claude Code or Codex requests.');
      return;
    }
    state.files = files;
    state.report = report;
    state.openCause = report.causes[0] ? report.causes[0].key : null;
    render();
  }

  on($('drop'), 'dragover', function (e) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; $('drop').classList.add('over'); });
  on($('drop'), 'dragleave', function () { $('drop').classList.remove('over'); });
  on($('drop'), 'drop', handleDrop);
  on($('drop'), 'click', function (e) { if (e.target.closest('button')) return; $('pick-files').click(); });
  on($('drop'), 'keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('pick-files').click(); } });

  var fileInput = document.createElement('input');
  fileInput.type = 'file'; fileInput.multiple = true; fileInput.accept = '.jsonl,application/x-ndjson';
  fileInput.style.display = 'none'; document.body.appendChild(fileInput);
  on(fileInput, 'change', function () { readFiles(Array.prototype.slice.call(fileInput.files)).then(intake); fileInput.value = ''; });
  on($('pick-files'), 'click', function (e) { e.stopPropagation(); fileInput.click(); });

  var dirInput = document.createElement('input');
  dirInput.type = 'file'; dirInput.webkitdirectory = true; dirInput.multiple = true;
  dirInput.style.display = 'none'; document.body.appendChild(dirInput);
  on(dirInput, 'change', function () { readFiles(Array.prototype.slice.call(dirInput.files)).then(intake); dirInput.value = ''; });
  on($('pick-dir'), 'click', function (e) { e.stopPropagation(); dirInput.click(); });

  /* -------------------------------------------------------------- sample */
  on($('sample'), 'click', function () {
    var btn = $('sample');
    btn.disabled = true;
    btn.textContent = 'loading sample…';
    fetch('sample/manifest.json').then(function (r) {
      if (!r.ok) throw new Error('no manifest');
      return r.json();
    }).then(function (paths) {
      return Promise.all(paths.map(function (p) {
        return fetch('sample/' + p).then(function (r) {
          if (!r.ok) throw new Error(p);
          return r.text().then(function (t) { return { name: p, text: t }; });
        });
      }));
    }).then(function (files) {
      btn.disabled = false;
      btn.textContent = '→ Run a sample autopsy';
      state.source = 'sample';
      intake(files);
    }).catch(function () {
      btn.disabled = false;
      btn.textContent = '→ Run a sample autopsy';
      toast('The sample needs the page served over http (or local file access). Drop a folder instead.');
    });
  });

  /* -------------------------------------------------------------- render */
  function render() {
    var r = state.report;
    var unlocked = !!state.unlocked;

    $('intake').hidden = true;
    $('report').hidden = false;
    $('case-no').textContent = caseNo(r);

    var span = r.meta.firstTs ? (dateOf(r.meta.firstTs) + ' · ' + timeOf(r.meta.firstTs) +
      ' → ' + timeOf(r.meta.lastTs)) : '—';
    var metaBits = [
      r.tool === 'mixed' ? 'Claude Code + Codex' : (r.tool === 'codex' ? 'Codex' : 'Claude Code'),
      span,
      r.meta.calls + ' requests',
      r.meta.sessions + (r.meta.sessions === 1 ? ' session' : ' sessions')
    ];
    if (r.meta.unresolvedCount) metaBits.push(r.meta.unresolvedCount + ' unresolved ID' + (r.meta.unresolvedCount === 1 ? '' : 's'));
    $('case-meta').textContent = metaBits.join('  ·  ');

    $('tot-cost').textContent = money(r.totals.cost);
    $('tot-fine').textContent = [
      tok(r.totals.tokens.fresh) + ' fresh in',
      tok(r.totals.tokens.read) + ' cache read',
      tok(r.totals.tokens.write5m + r.totals.tokens.write1h) + ' cache written',
      tok(r.totals.tokens.output) + ' out'
    ].join(' · ');

    $('tot-waste').textContent = money(r.waste.total);
    $('waste-fine').textContent = pct(r.waste.share) + ' of the bill · ' +
      r.causes.filter(function (c) { return c.avoidable > 0; }).length + ' causes';

    var top = r.causes[0];
    $('top-cause').textContent = top ? top.title : '—';
    $('top-fine').textContent = top
      ? money(top.billed) + ' billed · ' + money(top.avoidable) + ' est. recoverable · ' + top.events + ' events'
      : '';

    drawChart(r);
    renderLedger(r, unlocked);
    renderDetail(r, unlocked);
    renderRx(r, unlocked);

    $('ledger-gate').hidden = unlocked || !r.causes.length;
    $('rx-block').hidden = !unlocked || !r.prescriptions.length;
    $('card-btn').hidden = !unlocked;

    var priced = r.meta.models.filter(function (m) { return m.priceKnown; }).length;
    $('price-note').textContent = 'Prices: Anthropic and OpenAI list prices, checked ' + r.priceAsOf +
      '. ' + priced + ' of ' + r.meta.models.length + ' models priced from the table' +
      (r.meta.unpricedRequests ? '; ' + r.meta.unpricedRequests + ' requests counted but not priced' : '') +
      (r.meta.unresolvedCount ? '; ' + r.meta.unresolvedCount + ' request(s) without a response ID kept under synthesized keys' : '') + '.';
    var warn = $('warn-note');
    if (r.meta.warnings && r.meta.warnings.length) {
      warn.hidden = false;
      warn.textContent = 'Parser notes — ' + r.meta.warnings.join(' ');
    } else warn.hidden = true;

    try { window.scrollTo(0, 0); } catch (e) {}
  }

  /* -------------------------------------------------------------- chart */
  function drawChart(r) {
    var host = $('chart');
    var w = Math.max(320, host.clientWidth || 900);
    var H = 258, padL = 4, padR = 4;
    var top = 16, midBase = 176, stemBase = 244;
    var pts = r.timeline.points;
    if (!pts.length) { host.innerHTML = ''; return; }

    var t0 = r.timeline.start, t1 = r.timeline.end || (t0 + 1);
    var span = Math.max(1, t1 - t0);
    var maxCum = Math.max.apply(null, pts.map(function (p) { return p.cum; })) || 1;
    var maxReq = Math.max.apply(null, pts.map(function (p) { return p.cost; })) || 1;
    var X = function (t) { return padL + (t - t0) / span * (w - padL - padR); };
    var Yc = function (v) { return midBase - (v / maxCum) * (midBase - top); };
    var Ys = function (v) { return stemBase - (v / maxReq) * (stemBase - midBase - 16); };

    var css = getComputedStyle(document.documentElement);
    var accent = css.getPropertyValue('--accent').trim() || '#a63a2a';
    var ink = css.getPropertyValue('--ink').trim() || '#16181a';
    var rule = css.getPropertyValue('--rule').trim() || '#cdc7ba';
    var dim = css.getPropertyValue('--dim').trim() || '#7b7871';
    var g = '';

    /* idle gaps long enough to have killed a warm cache */
    pts.forEach(function (p, i) {
      if (!p.gapMs || p.gapMs < 6 * 60 * 1000) return;
      var x = X(p.t);
      g += '<line x1="' + x + '" y1="' + top + '" x2="' + x + '" y2="' + stemBase +
        '" stroke="' + rule + '" stroke-width="1" stroke-dasharray="1 3"/>';
      if (p.gapMs >= 20 * 60 * 1000) {
        var right = x < w * 0.72;
        g += '<text x="' + (x + (right ? 4 : -4)) + '" y="' + (top + 10) + '" text-anchor="' + (right ? 'start' : 'end') +
          '" fill="' + dim + '" font-size="8.5" font-family="ui-monospace, monospace">idle ' + dur(p.gapMs) + '</text>';
      }
    });

    /* cumulative spend, drawn as a step line */
    var cumPath = '', area = '';
    pts.forEach(function (p, i) {
      var x = X(p.t), y = Yc(p.cum);
      if (!i) { cumPath += 'M' + x.toFixed(1) + ' ' + midBase.toFixed(1) + 'L' + x.toFixed(1) + ' ' + y.toFixed(1); }
      else {
        var px = X(pts[i - 1].t), py = Yc(pts[i - 1].cum);
        cumPath += 'L' + x.toFixed(1) + ' ' + py.toFixed(1) + 'L' + x.toFixed(1) + ' ' + y.toFixed(1);
      }
    });
    /* no fill: a filled area reads as a growth chart, and this is a receipt */
    g += '<path d="' + cumPath + '" fill="none" stroke="' + ink + '" stroke-width="1.4" stroke-linejoin="round"/>';
    g += '<line x1="0" y1="' + midBase + '" x2="' + w + '" y2="' + midBase + '" stroke="' + rule + '"/>';
    g += '<text x="0" y="' + (top + 2) + '" fill="' + dim + '" font-size="9" font-family="ui-monospace, monospace">' +
      money(maxCum) + ' cumulative</text>';

    /* one stem per request */
    pts.forEach(function (p) {
      var x = X(p.t), y = Ys(p.cost);
      g += '<line x1="' + x.toFixed(1) + '" y1="' + stemBase + '" x2="' + x.toFixed(1) + '" y2="' + y.toFixed(1) +
        '" stroke="' + (p.miss ? accent : ink) + '" stroke-width="' + (p.miss ? 2 : 1) +
        '" opacity="' + (p.miss ? 0.95 : 0.45) + '"><title>' + timeOf(p.iso) + ' · ' + money(p.cost) +
        ' · ' + tok(p.ctx) + ' context' + (p.miss ? ' · rebuilt ' + tok(p.missTokens) : '') + '</title></line>';
    });
    g += '<line x1="0" y1="' + stemBase + '" x2="' + w + '" y2="' + stemBase + '" stroke="' + rule + '"/>';
    g += '<text x="0" y="' + (stemBase + 11) + '" fill="' + dim +
      '" font-size="9" font-family="ui-monospace, monospace">per request · peak ' + money(maxReq) + '</text>';

    /* rank numbers on the three most expensive misses */
    var missSorted = pts.filter(function (p) { return p.miss; })
      .sort(function (a, b) { return b.missTokens * b.cost - a.missTokens * a.cost; }).slice(0, 4);
    missSorted.forEach(function (p) {
      var rank = 0;
      r.causes.forEach(function (c, i) { if (c.key === p.cause) rank = i + 1; });
      if (!rank) return;
      g += '<text x="' + (X(p.t) + 4) + '" y="' + (Ys(p.cost) - 4) + '" fill="' + accent +
        '" font-size="9.5" font-weight="600" font-family="ui-monospace, monospace">' + rank + '</text>';
    });

    g += '<text x="' + w + '" y="' + (stemBase + 11) + '" text-anchor="end" fill="' + dim +
      '" font-size="9" font-family="ui-monospace, monospace">' + timeOf(r.meta.firstTs) + ' → ' + timeOf(r.meta.lastTs) + '</text>';

    host.innerHTML = '<svg viewBox="0 0 ' + w + ' ' + H + '" width="' + w + '" height="' + H +
      '" role="img" aria-label="Cumulative spend and the cost of each request over the session">' + g + '</svg>';

    $('chart-foot').innerHTML = '<span>' + r.meta.calls + ' requests</span>' +
      '<span>peak context ' + tok(r.totals.tokens.peakCtx) + '</span>' +
      '<span>cache hit ' + pct(r.totals.cacheHitRate) + '</span>' +
      '<span>' + (r.meta.spanMs ? 'span ' + dur(r.meta.spanMs) : '') + '</span>';
  }

  var resizeT = null;
  window.addEventListener('resize', function () {
    if (!state.report) return;
    clearTimeout(resizeT);
    resizeT = setTimeout(function () { drawChart(state.report); }, 120);
  });

  /* -------------------------------------------------------------- ledger */
  function renderLedger(r, unlocked) {
    var body = $('ledger-body');
    body.innerHTML = '';
    r.causes.forEach(function (c, i) {
      var absent = !c.events && c.billed < 0.005;
      var tr = document.createElement('tr');
      tr.className = 'row' + (!unlocked && i > 0 ? ' locked' : '') + (absent ? ' absent' : '') +
        (state.openCause === c.key ? ' open' : '');
      tr.setAttribute('data-locked', !unlocked && i > 0 ? '1' : '0');
      tr.setAttribute('data-key', c.key);
      var share = c.share || 0;
      var rec = c.avoidable || 0;
      tr.innerHTML =
        '<td class="c-rank">' + (i + 1) + '</td>' +
        '<td class="c-cause">' + esc(c.title) +
          (absent ? '<span class="badge">NOT IN THIS SESSION</span>' : '') +
          (!unlocked && i > 0 && !absent ? '<span class="lock">LOCKED</span>' : '') +
          '<span class="cause-sub">' + esc(CAUSE_NOTE[c.key] || '') + '</span></td>' +
        '<td class="c-events">' + c.events + '</td>' +
        '<td class="c-billed">' + (unlocked || i === 0 ? money(c.billed) : '—') + '</td>' +
        '<td class="c-recover">' + (unlocked || i === 0 ? money(rec) : '—') + '</td>' +
        '<td class="c-share">' +
          '<div class="bar"><i class="avoid"></i></div>' +
          '<div class="bar-labels"><span>' + pct(share) + ' of bill</span><span>' +
            (r.waste.total ? pct(rec / r.waste.total) : '—') + ' of waste</span></div>' +
        '</td>';
      var barFill = tr.querySelector('.bar > i.avoid');
      if (barFill) barFill.style.width = Math.min(100, (rec / (r.waste.total || 1)) * 100).toFixed(1) + '%';
      tr.addEventListener('click', function () {
        if (!unlocked && i > 0) { openGate(); return; }
        state.openCause = state.openCause === c.key ? null : c.key;
        renderLedger(r, unlocked);
        renderDetail(r, unlocked);
      });
      body.appendChild(tr);
    });
  }

  /* -------------------------------------------------------------- detail */
  function renderDetail(r, unlocked) {
    var host = $('cause-detail');
    host.innerHTML = '';
    var causes = unlocked ? r.causes : r.causes.slice(0, 1);
    causes.forEach(function (c) {
      if (state.openCause && c.key !== state.openCause && causes.length > 1) {
        /* collapsed: only show the open card in the unlocked view */
      }
      if (causes.length > 1 && state.openCause && c.key !== state.openCause) return;
      var d = c.detail || {};
      var stats = [];
      if (c.key === 'cache_rebuild') {
        stats.push(['heavy misses', d.heavyMisses], ['longest idle', dur(d.longestGapMs)],
                   ['median rebuilt', tok(d.medianRebuilt || 0)], ['with API verdict', d.withVerdict]);
      } else if (c.key === 'subagent_nesting') {
        stats.push(['subagent streams', d.subagentStreams], ['subagent requests', d.subagentRequests],
                   ['nested streams', d.nestedStreams], ['peak spawn depth', d.peakDepth]);
      } else if (c.key === 'retry_loop') {
        stats.push(['loops', d.loops], ['repeated calls', d.repeatedCalls],
                   ['error results', d.errored], ['api errors', d.apiErrorNotices]);
      } else if (c.key === 'tool_schema_tax') {
        stats.push(['prefix tokens', tok(d.prefixTokens)], ['tools listed', d.listedTools],
                   ['never called', d.neverUsedCount], ['removable MCP', (d.removable || []).length]);
      } else if (c.key === 'model_switch') {
        stats.push(['switches', d.switches], ['with verdict', d.verdicts || 0], ['pairs', (d.pairs || []).length], [], );
      }
      var ev = (c.evidence || []).map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('');
      var statHtml = stats.filter(function (s) { return s.length; }).map(function (s) {
        return '<div class="stat"><b>' + esc(s[1]) + '</b><span>' + esc(s[0]) + '</span></div>';
      }).join('');
      var div = document.createElement('div');
      div.className = 'cause';
      div.innerHTML =
        '<div>' +
          '<h3>' + esc(c.title) +
            '<span class="badge">' + (c.status === 'observed' ? 'OBSERVED' : c.status === 'mixed' ? 'OBSERVED + ESTIMATED' : 'ESTIMATED') + '</span>' +
          '</h3>' +
          '<p class="cause-meta">' + money(c.billed) + ' billed · ' + money(c.avoidable) +
            ' est. recoverable · ' + pct(c.share) + ' of the bill</p>' +
          '<ul class="ev">' + ev + '</ul>' +
          '<p class="rx-line">' + esc(c.prescription) + '</p>' +
        '</div>' +
        '<div class="stat-grid">' + statHtml + '</div>';
      host.appendChild(div);
    });
  }

  /* -------------------------------------------------------------- rx */
  function renderRx(r, unlocked) {
    var host = $('rx');
    host.innerHTML = '';
    if (!unlocked) return;
    r.prescriptions.forEach(function (p) {
      var li = document.createElement('li');
      var code = p.config
        ? '<pre class="code">' + esc(p.config.body) + '</pre>'
        : '';
      var copy = p.config
        ? '<button class="copy-btn" data-copy="' + encodeURIComponent(p.config.body) + '">COPY</button>'
        : '';
      li.innerHTML =
        '<div>' +
          '<p class="rx-title">' + esc(p.title) + '</p>' +
          '<p class="rx-why">' + esc((p.why || []).join(' · ')) + '</p>' +
          code +
        '</div>' +
        '<div class="rx-side">' +
          '<span class="rx-saving">' + money(p.saving) + '</span>' +
          '<span class="small dim">est. recoverable</span>' +
          (p.config ? '<span class="small dim">' + esc(p.config.file) + '</span>' : '') +
          copy +
        '</div>';
      host.appendChild(li);
    });
    Array.prototype.forEach.call(host.querySelectorAll('.copy-btn'), function (b) {
      b.addEventListener('click', function () {
        var text = decodeURIComponent(b.getAttribute('data-copy'));
        (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject())
          .then(function () { b.textContent = 'COPIED'; setTimeout(function () { b.textContent = 'COPY'; }, 1400); })
          .catch(function () { toast('Copy failed — select the block manually.'); });
      });
    });
  }

  on($('new-case'), 'click', function () {
    state.report = null; state.files = [];
    $('report').hidden = true;
    $('intake').hidden = false;
    closeGate();
    window.scrollTo(0, 0);
  });
  on($('print-btn'), 'click', function () { window.print(); });

  /* -------------------------------------------------------------- unlock */
  function loadUnlock() {
    try {
      var raw = localStorage.getItem(LS_UNLOCK);
      if (!raw) return null;
      var rec = JSON.parse(raw);
      if (rec && rec.hash && rec.amount >= PRICE_USDC) return rec;
    } catch (e) {}
    return null;
  }
  function saveUnlock(rec) {
    try { localStorage.setItem(LS_UNLOCK, JSON.stringify(rec)); } catch (e) {}
  }

  function openGate() {
    $('gate').hidden = false;
    $('gate-backdrop').hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeGate() {
    $('gate').hidden = true;
    $('gate-backdrop').hidden = true;
    document.body.style.overflow = '';
  }
  on($('gate-close'), 'click', closeGate);
  on($('gate-backdrop'), 'click', closeGate);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeGate(); });
  on($('unlock-inline'), 'click', openGate);

  on($('copy-addr'), 'click', function () {
    (navigator.clipboard ? navigator.clipboard.writeText(USDC_ADDR) : Promise.reject())
      .then(function () { toast('Address copied.'); })
      .catch(function () { toast(USDC_ADDR); });
  });

  function eip681() {
    return 'ethereum:' + USDC_CONTRACT + '@8453/transfer?address=' + USDC_ADDR +
      '&uint256=' + (PRICE_USDC * 1e6);
  }
  (function initWallet() {
    var a = $('open-wallet');
    var url = location.href.split('#')[0].split('?')[0];
    a.href = 'https://go.cb-w.com/dapp?cb_url=' + encodeURIComponent(url);
    var e = $('pay-eip681');
    if (e) e.href = eip681();
    $('pay-qr').src = 'qr.svg';
  })();

  /* shared across every product on this origin — one tx hash unlocks one product */
  function readUsedTx() {
    try {
      var raw = localStorage.getItem(LS_USED_TX);
      var map = raw ? JSON.parse(raw) : {};
      return (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
    } catch (e) { return {}; }
  }
  function writeUsedTx(map) { try { localStorage.setItem(LS_USED_TX, JSON.stringify(map)); } catch (e) {} }
  function otherProductFor(hash) {
    var rec = readUsedTx()[String(hash || '').toLowerCase()];
    if (rec && rec.product && rec.product !== PRODUCT_ID) return rec.product;
    return null;
  }
  function recordUsedTx(hash) {
    var h = String(hash || '').toLowerCase();
    var map = readUsedTx();
    if (map[h] && map[h].product && map[h].product !== PRODUCT_ID) return map[h].product;
    map[h] = { product: PRODUCT_ID, unlockedAt: new Date().toISOString() };
    writeUsedTx(map);
    return null;
  }
  function alreadyUsedText(other) {
    return 'This transaction hash was already used to unlock ' + other + ' in this browser. Each product requires its own payment.';
  }

  function pad32(hex) { return hex.toLowerCase().replace(/^0x/, '').padStart(64, '0'); }
  function rpcOne(url, method, params) {
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 12000) : null;
    return fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: method, params: params || [] }),
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      if (r.status === 403) throw new Error('http-403');
      if (!r.ok) throw new Error('http-' + r.status);
      return r.json();
    }).then(function (j) {
      if (j.error) throw new Error(j.error.message || 'rpc-error');
      return j.result;
    }).then(function (res) { if (timer) clearTimeout(timer); return res; },
            function (err) { if (timer) clearTimeout(timer); throw err; });
  }
  /* Returns { result } on a response, { archived: true } when every endpoint that
     answered was archive-gated (HTTP 403), rejects only when no RPC answered at all. */
  function rpc(method, params) {
    var i = 0, saw403 = false, lastErr = null;
    function attempt() {
      if (i >= RPC_URLS.length) {
        if (saw403) return Promise.resolve({ archived: true });
        var e = new Error('all-rpc-failed'); e.last = lastErr;
        return Promise.reject(e);
      }
      return rpcOne(RPC_URLS[i++], method, params).then(function (res) {
        return { result: res };
      }, function (err) {
        if (err && err.message === 'http-403') saw403 = true; else lastErr = err;
        return attempt();
      });
    }
    return attempt();
  }

  function verifyTransfer(txHash) {
    var want = BigInt(Math.round(PRICE_USDC * 1e6));
    return rpc('eth_getTransactionReceipt', [txHash]).then(function (out) {
      if (out.archived) return { state: 'notfound' };
      var rc = out.result;
      if (!rc) return { state: 'notfound' };
      if (rc.status !== '0x1') return { state: 'reverted' };
      var to = pad32(USDC_ADDR), contract = USDC_CONTRACT.toLowerCase();
      var total = BigInt(0), hits = 0;
      (rc.logs || []).forEach(function (log) {
        if ((log.address || '').toLowerCase() !== contract) return;
        if ((log.topics || [])[0] !== TRANSFER_TOPIC) return;
        if (!log.topics[2] || log.topics[2].toLowerCase() !== '0x' + to) return;
        try { total += BigInt(log.data); hits++; } catch (e) {}
      });
      var amount = Number(total) / 1e6;
      return {
        state: total >= want ? 'ok' : 'short', amount: amount, hits: hits,
        block: parseInt(rc.blockNumber, 16), from: rc.from
      };
    });
  }

  function setPayStatus(kind, text) {
    var el = $('pay-status');
    el.className = 'pay-status mono small ' + (kind || '');
    el.textContent = text || '';
  }

  on($('verify'), 'click', function () {
    var raw = ($('tx').value || '').trim();
    if (!raw) return setPayStatus('err', 'Paste the transaction hash from your wallet.');
    if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) return setPayStatus('err', 'That is not a transaction hash (0x + 64 hex).');
    var other = otherProductFor(raw);
    if (other) return setPayStatus('err', alreadyUsedText(other));
    var btn = $('verify');
    btn.disabled = true;
    setPayStatus('', 'Checking Base…');
    verifyTransfer(raw).then(function (res) {
      btn.disabled = false;
      if (res.state === 'notfound') return setPayStatus('err', NOT_FOUND_MSG);
      if (res.state === 'reverted') return setPayStatus('err', 'That transaction reverted on-chain. No USDC moved; nothing was charged.');
      if (res.state === 'short') {
        return setPayStatus('err', 'No USDC transfer of 5 or more to the report address in that transaction' +
          (res.hits ? ' (' + res.amount + ' USDC found)' : '') + '.');
      }
      var other2 = otherProductFor(raw);
      if (other2) return setPayStatus('err', alreadyUsedText(other2));
      var rec = { hash: raw, amount: res.amount, block: res.block, ts: Date.now(), from: res.from };
      saveUnlock(rec);
      recordUsedTx(raw);
      state.unlocked = rec;
      setPayStatus('ok', 'Verified — ' + res.amount + ' USDC at block ' + res.block + '. Full report unlocked.');
      setTimeout(function () {
        closeGate();
        render();
        toast('Full report unlocked in this browser.');
      }, 900);
    }).catch(function (err) {
      btn.disabled = false;
      setPayStatus('err', RPC_FAIL_MSG);
    });
  });

  /* ------------------------------------------------------------- share card */
  function buildCard(W, H, opts) {
    var r = state.report;
    var withUrl = !(opts && opts.url === false);
    var cv = document.createElement('canvas');
    cv.width = W || 1280; cv.height = H || 720;
    var x = cv.getContext('2d');
    var paper = '#f2efe9', ink = '#16181a', dim = '#7b7871', rule = '#cdc7ba', accent = '#a63a2a';
    var M = 56, R = cv.width - M;
    x.fillStyle = paper; x.fillRect(0, 0, cv.width, cv.height);

    /* masthead */
    x.fillStyle = ink;
    x.font = '600 15px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText('QUOTA AUTOPSY', M, 62);
    x.fillStyle = dim;
    x.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText('FORENSIC COST REPORT  ·  ' + caseNo(r), M + 172, 62);
    x.fillText((r.tool === 'codex' ? 'CODEX' : r.tool === 'mixed' ? 'CLAUDE CODE + CODEX' : 'CLAUDE CODE') +
      '  ·  ' + (r.meta.firstTs ? dateOf(r.meta.firstTs) : ''), R - 250, 62);
    x.fillStyle = rule; x.fillRect(M, 80, R - M, 1);

    /* the two numbers */
    x.fillStyle = dim;
    x.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText('BILLED', M, 122);
    x.fillText('ESTIMATED RECOVERABLE', M + 336, 122);
    x.fillStyle = ink;
    x.font = '500 72px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText(money(r.totals.cost), M - 3, 188);
    x.fillStyle = accent;
    x.fillText(money(r.waste.total), M + 332, 188);

    x.fillStyle = dim;
    x.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText('CAUSE OF DEATH', M, 228);
    x.fillStyle = ink;
    x.font = '400 24px "Helvetica Neue", Helvetica, Arial, sans-serif';
    x.fillText(r.causes[0] ? r.causes[0].title : '—', M, 258);
    x.fillStyle = dim;
    x.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText(r.totals.requests + ' requests  ·  ' + pct(r.totals.cacheHitRate) + ' cache hit  ·  peak ' +
      tok(r.totals.tokens.peakCtx) + ' context', M + 600, 258);

    /* burn band */
    var pts = r.timeline.points, t0 = r.timeline.start, t1 = r.timeline.end;
    var cx = M, cw = R - M, cTop = 292, cMid = 388, cBase = 448;
    var span = Math.max(1, t1 - t0);
    var maxCum = Math.max.apply(null, pts.map(function (p) { return p.cum; })) || 1;
    var maxReq = Math.max.apply(null, pts.map(function (p) { return p.cost; })) || 1;
    function X(t) { return cx + (t - t0) / span * cw; }
    function Yc(v) { return cMid - (v / maxCum) * (cMid - cTop); }
    function Ys(v) { return cBase - (v / maxReq) * (cBase - cMid - 10); }

    x.strokeStyle = rule; x.lineWidth = 1;
    x.beginPath(); x.moveTo(cx, cMid); x.lineTo(cx + cw, cMid); x.stroke();
    x.beginPath(); x.moveTo(cx, cBase); x.lineTo(cx + cw, cBase); x.stroke();

    x.strokeStyle = ink; x.lineWidth = 1.4;
    x.beginPath();
    x.moveTo(X(pts[0].t), cMid); x.lineTo(X(pts[0].t), Yc(pts[0].cum));
    for (var i = 1; i < pts.length; i++) {
      x.lineTo(X(pts[i].t), Yc(pts[i - 1].cum));
      x.lineTo(X(pts[i].t), Yc(pts[i].cum));
    }
    x.stroke();

    pts.forEach(function (p) {
      x.strokeStyle = p.miss ? accent : ink;
      x.globalAlpha = p.miss ? 0.95 : 0.3;
      x.lineWidth = p.miss ? 2 : 1;
      x.beginPath(); x.moveTo(X(p.t), cBase); x.lineTo(X(p.t), Ys(p.cost)); x.stroke();
      x.globalAlpha = 1;
    });

    x.fillStyle = dim; x.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText('CUMULATIVE SPEND · ONE STEM PER REQUEST · RED = CACHE REBUILT', cx, cTop - 8);
    x.fillText(money(maxCum), cx, cTop + 12);

    /* cause rows */
    x.fillStyle = rule; x.fillRect(M, 486, R - M, 1);
    var ry = 522;
    pts = r.causes;
    pts.forEach(function (c, i) {
      var yy = ry + i * 30;
      x.fillStyle = i === 0 ? ink : dim;
      x.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
      x.fillText((i + 1) + '   ' + c.title, M, yy);
      x.fillStyle = i === 0 ? accent : dim;
      x.fillText(money(c.avoidable), M + 520, yy);
      var bw = 230 * (r.waste.total ? c.avoidable / r.waste.total : 0);
      x.fillStyle = rule; x.fillRect(M + 650, yy - 8, 230, 6);
      x.fillStyle = i === 0 ? accent : dim; x.fillRect(M + 650, yy - 8, bw, 6);
    });

    /* footer — provenance line, and the permanent address on the share card */
    x.fillStyle = rule; x.fillRect(M, cv.height - 46, R - M, 1);
    x.fillStyle = dim; x.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.fillText('Every figure read from the transcript in this browser. Nothing was uploaded.', M, cv.height - 24);
    x.fillStyle = ink; x.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    x.textAlign = 'right';
    x.fillText(withUrl ? 'https://agentacc12345-web.github.io/quota-autopsy/' : 'quota-autopsy', R, cv.height - 24);
    x.textAlign = 'left';
    return cv;
  }

  on($('card-btn'), 'click', function () {
    var cv = buildCard(1280, 720);
    var url = cv.toDataURL('image/png');
    var a = document.createElement('a');
    a.href = url;
    a.download = caseNo(state.report).toLowerCase() + '.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  /* exposed for the headless UI test */
  window.__buildCard = buildCard;
  window.__mockUnlock = function () {
    var hash = '0x' + 'ab'.repeat(32);
    var rec = { hash: hash, amount: 5, block: 1, ts: Date.now(), from: '0xmock' };
    saveUnlock(rec); recordUsedTx(hash); state.unlocked = rec; render();
  };
  window.__state = state;

  /* boot */
  state.unlocked = loadUnlock();
  if (state.unlocked && state.unlocked.hash) {
    var bootHash = String(state.unlocked.hash).toLowerCase();
    if (!readUsedTx()[bootHash]) recordUsedTx(bootHash);
  }
})();
