/* West Bank civilian harm tracker — PALSHIELD.
 *
 * Static front-end for incidents.json (written daily by refresh.py). No build step.
 * Data contract (unchanged): { generated, date_range, perpetrators[], sources[],
 * governorates[], violation_types[], incidents[{ d, lat, lng, g, l, p, f, n, s, vt? }] }.
 *
 * Every string that comes from the data file is inserted with textContent or
 * escaped, never as raw HTML.
 */
(function () {
  'use strict';

  /* ───────────────────────────── constants ───────────────────────────── */

  var DATA_URL = 'incidents.json';
  var STALE_DAYS = 3;
  var PAGE_SIZE = 50;
  var WEST_BANK = [[31.34, 34.88], [32.56, 35.58]];
  var MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var NF = new Intl.NumberFormat('en-GB');

  // Display names in sentence case for the perpetrator labels refresh.py writes.
  var PERP_DISPLAY = {
    'Israeli Military': 'Israeli military',
    'Settlers': 'Settlers',
    'Israeli Police': 'Israeli police',
    'Private Security (Israel)': 'Israeli private security',
    'Unidentified (Israeli)': 'Unidentified Israeli actor'
  };
  var SOURCE_DISPLAY = { ACLED: 'ACLED', MYDoc: 'Masafer Yatta documentation' };

  // Emphasis encoding: settlers carry the accent; military and the remaining
  // actors take neutral steps. Index = series number.
  var SERIES = [
    { key: 'settler', name: 'Settlers', cssVar: '--series-settler' },
    { key: 'military', name: 'Israeli military', cssVar: '--series-military' },
    { key: 'other', name: 'Police, private security and unidentified', cssVar: '--series-other' }
  ];

  // Lucide icon paths (lucide-static 1.94.0, ISC licence — see vendor/lucide/LICENSE).
  var ICON = {
    check: '<path d="M20 6 9 17l-5-5"/>',
    triangleAlert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    clockAlert: '<path d="M12 6v6l4 2"/><path d="M20 12v5"/><path d="M20 21h.01"/><path d="M21.25 8.2A10 10 0 1 0 16 21.16"/>',
    locate: '<line x1="2" x2="5" y1="12" y2="12"/><line x1="19" x2="22" y1="12" y2="12"/><line x1="12" x2="12" y1="2" y2="5"/><line x1="12" x2="12" y1="19" y2="22"/><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="3"/>'
  };
  function svgIcon(name, cls) {
    return '<svg class="icon' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24" aria-hidden="true">' + ICON[name] + '</svg>';
  }

  /* ───────────────────────────── state ───────────────────────────── */

  var D = null;            // the parsed data file
  var MONTHS = [];         // ['2016-01', ...] spanning date_range
  var Y0 = 0, M0 = 0;      // first year / month (1-12)
  var LAST_MI = 0;

  var S = {
    period: [0, 0],        // inclusive month indexes
    perps: new Set(),
    govs: new Set(),
    srcs: new Set(),
    fatal: false,
    q: '',
    mode: 'density',
    inView: true,
    sort: 'new',
    shown: PAGE_SIZE,
    selected: null         // record currently opened from the list or map
  };

  var V = {                // derived views, recomputed by apply()
    filtered: [],
    inView: [],
    facet: { perp: [], gov: [], src: [] },
    monthly: [],           // [mi] -> [settler, military, other, fatalities]
    yearCounts: {}
  };

  var map, heatLayer, clusterLayer, highlight, defaultView = null;
  var revealUntil = 0;      // after picking a record, keep it visible in the list while the map settles
  var applyTimer = null, hashTimer = null, viewTimer = null;

  /* ───────────────────────────── helpers ───────────────────────────── */

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }
  function fmt(n) { return NF.format(n); }
  function fmtDate(d) { return +d.slice(8, 10) + ' ' + MONTH_ABBR[+d.slice(5, 7) - 1] + ' ' + d.slice(0, 4); }
  function monthLabel(mi) {
    var ym = MONTHS[mi];
    return ym ? MONTH_ABBR[+ym.slice(5, 7) - 1] + ' ' + ym.slice(0, 4) : '';
  }
  function miOf(dateStr) { return (+dateStr.slice(0, 4) - Y0) * 12 + (+dateStr.slice(5, 7) - M0); }
  function perpName(i) { var raw = D.perpetrators[i]; return PERP_DISPLAY[raw] || raw || 'Unknown'; }
  function srcName(i) { var s = D.sources[i]; return s ? (SOURCE_DISPLAY[s.code] || s.code) : 'Unknown'; }
  function seriesOf(p) { return p === 1 ? 0 : p === 0 ? 1 : 2; }
  function allSet(n) { var s = new Set(); for (var i = 0; i < n; i++) s.add(i); return s; }
  function setsEqualAll(set, n) { return set.size === n; }
  function debounce(fn, ms) { var t; return function () { var a = arguments; clearTimeout(t); t = setTimeout(function () { fn.apply(null, a); }, ms); }; }

  function share(c, n) {
    if (!n || !c) return '0%';
    var pct = c / n * 100;
    return pct < 1 ? '<1%' : Math.round(pct) + '%';
  }
  function plural(n, one, many) { return fmt(n) + ' ' + (n === 1 ? one : many); }

  function periodLabel() {
    var a = S.period[0], b = S.period[1];
    if (a === 0 && b === LAST_MI) return 'All records';
    if (a === b) return monthLabel(a);
    var ya = MONTHS[a].slice(0, 4), yb = MONTHS[b].slice(0, 4);
    var fullStart = a === 0 || MONTHS[a].slice(5) === '01';
    var fullEnd = b === LAST_MI || MONTHS[b].slice(5) === '12';
    if (ya === yb && fullStart && fullEnd) return ya;
    return monthLabel(a) + ' – ' + monthLabel(b);
  }
  function periodSpan() {
    return monthLabel(S.period[0]) + (S.period[0] === S.period[1] ? '' : ' – ' + monthLabel(S.period[1]));
  }

  /* ───────────────────────────── load ───────────────────────────── */

  function init() {
    fetch(DATA_URL, { cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) {
        D = data;
        prepare();
        readHash();
        buildStatic();
        initMap();
        bindControls();
        apply(true);
        $('#map-msg').classList.add('is-hidden');
        reportHeight();
      })
      .catch(function (err) {
        console.error(err);
        showError(err);
      });
  }

  function prepare() {
    var start = D.date_range.start, end = D.date_range.end;
    Y0 = +start.slice(0, 4); M0 = +start.slice(5, 7);
    MONTHS = [];
    var y = Y0, m = M0;
    var endKey = end.slice(0, 7);
    while (true) {
      var key = y + '-' + (m < 10 ? '0' : '') + m;
      MONTHS.push(key);
      if (key >= endKey) break;
      m++; if (m > 12) { m = 1; y++; }
    }
    LAST_MI = MONTHS.length - 1;

    var govIndex = new Map(D.governorates.map(function (g, i) { return [g, i]; }));
    var incidents = D.incidents;
    for (var i = 0; i < incidents.length; i++) {
      var r = incidents[i];
      r._i = i;
      r._mi = miOf(r.d);
      r._gi = govIndex.has(r.g) ? govIndex.get(r.g) : -1;
      r._ser = seriesOf(r.p);
    }

    S.period = [0, LAST_MI];
    S.perps = allSet(D.perpetrators.length);
    S.govs = allSet(D.governorates.length);
    S.srcs = allSet(D.sources.length);
  }

  function searchText(r) {
    if (r._q === undefined) r._q = (r.l + ' ' + r.g + ' ' + (r.n || '')).toLowerCase();
    return r._q;
  }

  /* ───────────────────────────── URL state ─────────────────────────────
     #period=2025-01..2025-12&perp=0,1&gov=Hebron|Nablus&src=ACLED&fatal=1
     &q=huwwara&mode=points&map=31.52,35.11,12  — defaults are omitted. */

  function readHash() {
    var h = new URLSearchParams(location.hash.replace(/^#/, ''));
    var per = h.get('period');
    if (per) {
      var parts = per.split('..');
      var a = MONTHS.indexOf(parts[0]), b = MONTHS.indexOf(parts[1] || parts[0]);
      if (a >= 0 && b >= 0) S.period = [Math.min(a, b), Math.max(a, b)];
    }
    var perp = h.get('perp');
    if (perp !== null) S.perps = new Set(perp.split(',').map(Number).filter(function (i) { return i >= 0 && i < D.perpetrators.length; }));
    var gov = h.get('gov');
    if (gov !== null) S.govs = new Set(gov.split('|').map(function (g) { return D.governorates.indexOf(g); }).filter(function (i) { return i >= 0; }));
    var src = h.get('src');
    if (src !== null) S.srcs = new Set(src.split(',').map(function (c) { return D.sources.findIndex(function (s) { return s.code === c; }); }).filter(function (i) { return i >= 0; }));
    S.fatal = h.get('fatal') === '1';
    S.q = (h.get('q') || '').slice(0, 120);
    S.mode = h.get('mode') === 'points' ? 'points' : 'density';
    var mv = h.get('map');
    if (mv) {
      var p = mv.split(',').map(Number);
      if (p.length === 3 && p.every(isFinite)) S.pendingView = p;
    }
    if (h.get('list') === 'all') S.inView = false;
  }

  function writeHash() {
    clearTimeout(hashTimer);
    hashTimer = setTimeout(function () {
      var h = [];
      if (S.period[0] !== 0 || S.period[1] !== LAST_MI) h.push('period=' + MONTHS[S.period[0]] + '..' + MONTHS[S.period[1]]);
      if (!setsEqualAll(S.perps, D.perpetrators.length)) h.push('perp=' + Array.from(S.perps).sort().join(','));
      if (!setsEqualAll(S.govs, D.governorates.length)) h.push('gov=' + encodeURIComponent(Array.from(S.govs).sort(function (a, b) { return a - b; }).map(function (i) { return D.governorates[i]; }).join('|')));
      if (!setsEqualAll(S.srcs, D.sources.length)) h.push('src=' + Array.from(S.srcs).map(function (i) { return D.sources[i].code; }).join(','));
      if (S.fatal) h.push('fatal=1');
      if (S.q) h.push('q=' + encodeURIComponent(S.q));
      if (S.mode !== 'density') h.push('mode=points');
      if (!S.inView) h.push('list=all');
      if (map && defaultView) {
        var c = map.getCenter(), z = map.getZoom();
        if (z !== defaultView.zoom || Math.abs(c.lat - defaultView.center.lat) > 0.005 || Math.abs(c.lng - defaultView.center.lng) > 0.005) {
          h.push('map=' + c.lat.toFixed(3) + ',' + c.lng.toFixed(3) + ',' + z);
        }
      }
      var next = h.length ? '#' + h.join('&') : location.pathname + location.search;
      try { history.replaceState(null, '', next); } catch (e) { /* sandboxed iframe */ }
    }, 150);
  }

  function isDefaultFilters() {
    return S.period[0] === 0 && S.period[1] === LAST_MI &&
      setsEqualAll(S.perps, D.perpetrators.length) &&
      setsEqualAll(S.govs, D.governorates.length) &&
      setsEqualAll(S.srcs, D.sources.length) &&
      !S.fatal && !S.q;
  }

  /* ───────────────────────────── filtering ─────────────────────────────
     One pass computes: the filtered set, facet counts (each facet ignores its
     own dimension), and the monthly series for the overview chart (which
     ignores the period so the whole timeline stays visible). */

  function apply(first) {
    var inc = D.incidents;
    var nP = D.perpetrators.length, nG = D.governorates.length, nS = D.sources.length;
    var fP = new Array(nP).fill(0), fG = new Array(nG).fill(0), fS = new Array(nS).fill(0);
    var monthly = MONTHS.map(function () { return [0, 0, 0, 0]; });
    var out = [];
    var a = S.period[0], b = S.period[1];
    var terms = S.q ? S.q.toLowerCase().split(/\s+/).filter(Boolean) : null;

    for (var i = 0; i < inc.length; i++) {
      var r = inc[i];
      if (S.fatal && !r.f) continue;
      if (terms) {
        var t = searchText(r), ok = true;
        for (var k = 0; k < terms.length; k++) { if (t.indexOf(terms[k]) === -1) { ok = false; break; } }
        if (!ok) continue;
      }
      var inP = r._mi >= a && r._mi <= b;
      var pP = S.perps.has(r.p);
      var pG = r._gi !== -1 && S.govs.has(r._gi);
      var pS = S.srcs.has(r.s);
      if (inP) {
        if (pG && pS) fP[r.p]++;
        if (pP && pS && r._gi !== -1) fG[r._gi]++;
        if (pP && pG) fS[r.s]++;
      }
      if (pP && pG && pS) {
        var mrow = monthly[r._mi];
        if (mrow) { mrow[r._ser]++; mrow[3] += r.f; }
        if (inP) out.push(r);
      }
    }

    V.filtered = out;
    V.facet = { perp: fP, gov: fG, src: fS };
    V.monthly = monthly;
    var yc = {};
    for (var mi = 0; mi < MONTHS.length; mi++) {
      var y = MONTHS[mi].slice(0, 4);
      yc[y] = (yc[y] || 0) + monthly[mi][0] + monthly[mi][1] + monthly[mi][2];
    }
    V.yearCounts = yc;
    S.shown = PAGE_SIZE;

    renderFilterUI();
    renderStats();
    renderMapLayer();
    computeInView();
    renderRecords();
    renderTrend();
    renderTable();
    renderBreakdown();
    if (!first) writeHash();
  }

  function applySoon(ms) {
    clearTimeout(applyTimer);
    applyTimer = setTimeout(function () { apply(false); }, ms == null ? 90 : ms);
  }

  /* ───────────────────────────── static UI ───────────────────────────── */

  function buildStatic() {
    // Freshness, in the top bar.
    var acledMax = '', myMax = '';
    for (var i = 0; i < D.incidents.length; i++) {
      var r = D.incidents[i];
      var code = D.sources[r.s] && D.sources[r.s].code;
      if (code === 'MYDoc') { if (r.d > myMax) myMax = r.d; }
      else if (r.d > acledMax) acledMax = r.d;
    }
    var status = $('#status'), text = $('#status-text');
    var gen = D.generated;
    text.textContent = 'Indexed ' + fmtDate(gen) + ' · records through ' + fmtDate(D.date_range.end);
    var age = (Date.now() - new Date(gen + 'T06:00:00Z').getTime()) / 86400000;
    if (isFinite(age) && age > STALE_DAYS) {
      status.classList.add('is-stale');
      text.textContent = 'Last indexed ' + fmtDate(gen);
      showAlert('stale', 'The dataset was last indexed on <strong>' + esc(fmtDate(gen)) + '</strong>, more than ' + STALE_DAYS + ' days ago. The daily refresh may have stopped, so recent incidents may be missing.');
    }

    // Methodology details computed from the data.
    var updates = 'The dataset is re-indexed from ACLED every day at 06:00 UTC. It was last indexed on ' + fmtDate(gen) + '.';
    if (acledMax) updates += ' The latest ACLED record is dated ' + fmtDate(acledMax) + '.';
    $('#method-updates').textContent = updates;
    if (myMax) $('#method-my').textContent = 'Its latest record is dated ' + fmtDate(myMax) + '.';

    var srcList = $('#sources-list');
    D.sources.forEach(function (s) {
      var li = document.createElement('li');
      if (s.url && /^https:\/\//.test(s.url)) {
        var a = el('a', null, s.name); a.href = s.url; a.target = '_blank'; a.rel = 'noopener';
        li.appendChild(a);
      } else {
        li.textContent = s.name;
      }
      srcList.appendChild(li);
    });

    // Locality suggestions for the search box.
    var locs = Array.from(new Set(D.incidents.map(function (r) { return r.l; }))).sort();
    var dl = $('#localities');
    var frag = document.createDocumentFragment();
    locs.forEach(function (l) { var o = document.createElement('option'); o.value = l; frag.appendChild(o); });
    dl.appendChild(frag);

    // Facet popovers.
    buildFacet('perp', D.perpetrators.map(function (_, i) { return { i: i, name: perpName(i), swatch: SERIES[seriesOf(i)].cssVar }; }));
    buildFacet('gov', D.governorates.map(function (g, i) { return { i: i, name: g }; }));
    buildFacet('src', D.sources.map(function (_, i) { return { i: i, name: srcName(i) }; }));
    buildPeriod();

    // Trend legend (rects, because the marks are bars).
    var lg = $('#trend-legend');
    SERIES.forEach(function (s) {
      var li = document.createElement('li');
      var sw = el('span', 'swatch'); sw.style.background = 'var(' + s.cssVar + ')';
      li.appendChild(sw); li.appendChild(document.createTextNode(s.name));
      lg.appendChild(li);
    });

    if (S.q) { $('#q').value = S.q; $('#q-clear').hidden = false; }
    $('#f-fatal').checked = S.fatal;
    $('#in-view').checked = S.inView;
    setModeButtons();
  }

  var FACET_KEY = { perp: 'perps', gov: 'govs', src: 'srcs' };

  function buildFacet(facet, items) {
    var pop = $('#pop-' + facet);
    var head = el('div', 'pop__head');
    head.appendChild(el('span', 'label', facet === 'perp' ? 'Perpetrator' : facet === 'gov' ? 'Governorate' : 'Source'));
    var actions = el('div', 'pop__actions');
    var all = el('button', 'ps-btn ps-btn--tertiary', 'Select all'); all.type = 'button';
    var none = el('button', 'ps-btn ps-btn--tertiary', 'Clear'); none.type = 'button';
    actions.appendChild(all); actions.appendChild(none); head.appendChild(actions);
    pop.appendChild(head);

    var list = el('ul', 'pop__list');
    items.forEach(function (it) {
      var li = el('li', 'pop__row');
      var lab = el('label', 'ps-check');
      var cb = document.createElement('input'); cb.type = 'checkbox'; cb.dataset.i = it.i;
      lab.appendChild(cb);
      if (it.swatch) { var sw = el('span', 'swatch'); sw.style.background = 'var(' + it.swatch + ')'; lab.appendChild(sw); }
      lab.appendChild(el('span', 'ps-check__name', it.name));
      var cnt = el('span', 'ps-check__count', '—'); cnt.dataset.count = it.i;
      lab.appendChild(cnt);
      li.appendChild(lab);
      var only = el('button', 'only-btn', 'Only'); only.type = 'button'; only.dataset.only = it.i;
      only.setAttribute('aria-label', 'Show only ' + it.name);
      li.appendChild(only);
      list.appendChild(li);
    });
    pop.appendChild(list);

    var key = FACET_KEY[facet];
    var n = items.length;
    list.addEventListener('change', function (e) {
      var i = +e.target.dataset.i;
      if (e.target.checked) S[key].add(i); else S[key].delete(i);
      applySoon(0);
    });
    list.addEventListener('click', function (e) {
      var b = e.target.closest('[data-only]');
      if (!b) return;
      S[key] = new Set([+b.dataset.only]);
      applySoon(0);
    });
    all.addEventListener('click', function () { S[key] = allSet(n); applySoon(0); });
    none.addEventListener('click', function () { S[key] = new Set(); applySoon(0); });
  }

  function buildPeriod() {
    var presets = [
      { id: 'all', name: 'All records', sub: MONTHS[0].slice(0, 4) + '–' + MONTHS[LAST_MI].slice(0, 4), range: [0, LAST_MI] },
      { id: 'last12', name: 'Last 12 months', sub: monthLabel(Math.max(0, LAST_MI - 11)) + ' – ' + monthLabel(LAST_MI), range: [Math.max(0, LAST_MI - 11), LAST_MI] },
      { id: 'last3', name: 'Last 3 months', sub: monthLabel(Math.max(0, LAST_MI - 2)) + ' – ' + monthLabel(LAST_MI), range: [Math.max(0, LAST_MI - 2), LAST_MI] }
    ];
    var ul = $('#period-presets');
    presets.forEach(function (p) {
      var li = document.createElement('li');
      var b = el('button', 'preset'); b.type = 'button';
      b.dataset.range = p.range.join(',');
      var left = el('span'); left.appendChild(el('span', null, p.name));
      b.appendChild(left);
      var right = el('span'); right.style.display = 'inline-flex'; right.style.alignItems = 'center'; right.style.gap = '8px';
      right.appendChild(el('span', 'preset__sub', p.sub));
      right.insertAdjacentHTML('beforeend', svgIcon('check', 'preset__check'));
      b.appendChild(right);
      b.addEventListener('click', function () { setPeriod(p.range[0], p.range[1]); });
      li.appendChild(b); ul.appendChild(li);
    });

    var grid = $('#period-years');
    var y0 = +MONTHS[0].slice(0, 4), y1 = +MONTHS[LAST_MI].slice(0, 4);
    for (var y = y1; y >= y0; y--) {
      (function (year) {
        var b = el('button', 'year-btn'); b.type = 'button'; b.dataset.year = year;
        b.appendChild(el('span', null, String(year)));
        b.appendChild(el('small', null, '—'));
        b.addEventListener('click', function () {
          var a = Math.max(0, miOf(year + '-01')), z = Math.min(LAST_MI, miOf(year + '-12'));
          setPeriod(a, z);
        });
        grid.appendChild(b);
      })(y);
    }

    var from = $('#range-from'), to = $('#range-to');
    from.max = to.max = LAST_MI;
    function onRange(e) {
      var a = +from.value, b = +to.value;
      if (a > b) { if (e.target === from) b = a; else a = b; }
      S.period = [a, b];
      syncRange();
      updatePeriodButton();
      applySoon(140);
    }
    from.addEventListener('input', onRange);
    to.addEventListener('input', onRange);
  }

  function syncRange() {
    var from = $('#range-from'), to = $('#range-to');
    from.value = S.period[0]; to.value = S.period[1];
    from.setAttribute('aria-valuetext', monthLabel(S.period[0]));
    to.setAttribute('aria-valuetext', monthLabel(S.period[1]));
    $('#range-from-label').textContent = monthLabel(S.period[0]);
    $('#range-to-label').textContent = monthLabel(S.period[1]);
    var span = LAST_MI || 1;
    var lo = S.period[0] / span * 100, hi = S.period[1] / span * 100;
    var act = $('#range-active');
    act.style.left = lo + '%'; act.style.width = (hi - lo) + '%';
  }

  function setPeriod(a, b) {
    S.period = [Math.max(0, Math.min(a, b)), Math.min(LAST_MI, Math.max(a, b))];
    applySoon(0);
  }

  function updatePeriodButton() {
    var btn = $('.fpop[data-facet="period"] .fbtn');
    $('[data-value]', btn).textContent = periodLabel();
    btn.classList.toggle('is-filtered', !(S.period[0] === 0 && S.period[1] === LAST_MI));
  }

  /* ───────────────────────────── filter UI sync ───────────────────────────── */

  function renderFilterUI() {
    updatePeriodButton();
    syncRange();
    $all('#period-presets .preset').forEach(function (b) {
      var r = b.dataset.range.split(',').map(Number);
      b.setAttribute('aria-pressed', String(r[0] === S.period[0] && r[1] === S.period[1]));
    });
    $all('#period-years .year-btn').forEach(function (b) {
      var y = b.dataset.year;
      var a = Math.max(0, miOf(y + '-01')), z = Math.min(LAST_MI, miOf(y + '-12'));
      b.setAttribute('aria-pressed', String(S.period[0] === a && S.period[1] === z));
      b.querySelector('small').textContent = fmt(V.yearCounts[y] || 0);
      b.setAttribute('aria-label', y + ', ' + plural(V.yearCounts[y] || 0, 'record', 'records'));
    });

    ['perp', 'gov', 'src'].forEach(function (facet) {
      var key = FACET_KEY[facet];
      var counts = V.facet[facet];
      var pop = $('#pop-' + facet);
      $all('input[type=checkbox]', pop).forEach(function (cb) { cb.checked = S[key].has(+cb.dataset.i); });
      $all('[data-count]', pop).forEach(function (c) { c.textContent = fmt(counts[+c.dataset.count] || 0); });
      var total = facet === 'perp' ? D.perpetrators.length : facet === 'gov' ? D.governorates.length : D.sources.length;
      var btn = $('.fpop[data-facet="' + facet + '"] .fbtn');
      var v;
      if (S[key].size === total) v = 'All';
      else if (S[key].size === 0) v = 'None';
      else if (S[key].size === 1) {
        var only = Array.from(S[key])[0];
        v = facet === 'perp' ? perpName(only) : facet === 'gov' ? D.governorates[only] : srcName(only);
      } else v = S[key].size + ' of ' + total;
      $('[data-value]', btn).textContent = v;
      btn.classList.toggle('is-filtered', S[key].size !== total);
    });

    var n = V.filtered.length;
    $('#result-count').innerHTML = '<strong>' + fmt(n) + '</strong> ' + (n === 1 ? 'record' : 'records');
    $('#reset').hidden = isDefaultFilters();
  }

  /* ───────────────────────────── stats ───────────────────────────── */

  function renderStats() {
    var rows = V.filtered, n = rows.length;
    var fat = 0, fatInc = 0, settlers = 0;
    var locs = new Set(), govs = new Set();
    for (var i = 0; i < n; i++) {
      var r = rows[i];
      fat += r.f; if (r.f) fatInc++;
      if (r.p === 1) settlers++;
      locs.add(r.l); govs.add(r.g);
    }
    var months = S.period[1] - S.period[0] + 1;
    setStat('incidents', fmt(n), n ? 'Average ' + fmt(Math.round(n / months)) + ' a month · ' + periodSpan() : 'No records match these filters');
    setStat('fatalities', fmt(fat), fatInc ? 'In ' + plural(fatInc, 'incident', 'incidents') : 'None reported in these records');
    setStat('localities', fmt(locs.size), 'Across ' + govs.size + ' of ' + D.governorates.length + ' governorates');
    setStat('settlers', n ? share(settlers, n) : '—', n ? plural(settlers, 'incident', 'incidents') + ', by recorded perpetrator' : ' ');
  }
  function setStat(key, value, sub) {
    $('[data-stat="' + key + '"]').textContent = value;
    $('[data-stat-sub="' + key + '"]').textContent = sub;
  }

  /* ───────────────────────────── map ───────────────────────────── */

  function initMap() {
    map = L.map('map', {
      zoomControl: false,
      minZoom: 8,
      maxZoom: 17,
      maxBounds: [[30.6, 33.9], [33.4, 36.6]],
      maxBoundsViscosity: 0.7,
      preferCanvas: true,
      zoomAnimation: !REDUCED_MOTION,
      fadeAnimation: !REDUCED_MOTION,
      markerZoomAnimation: !REDUCED_MOTION
    });

    // OSM standard tiles need no key. The quiet look comes from a CSS filter
    // (grayscale on light, inverted grayscale on dark) so incident marks carry
    // the only colour on the map.
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      className: 'basemap',
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
    }).addTo(map);
    map.attributionControl.setPrefix(false);

    L.control.zoom({ position: 'topright', zoomInTitle: 'Zoom in', zoomOutTitle: 'Zoom out' }).addTo(map);

    var Reset = L.Control.extend({
      options: { position: 'topright' },
      onAdd: function () {
        var c = L.DomUtil.create('div', 'leaflet-bar');
        var b = L.DomUtil.create('button', '', c);
        b.type = 'button';
        b.title = 'Show the whole West Bank';
        b.setAttribute('aria-label', 'Show the whole West Bank');
        b.innerHTML = svgIcon('locate');
        L.DomEvent.disableClickPropagation(c);
        L.DomEvent.on(b, 'click', function () { map.fitBounds(WEST_BANK, { animate: !REDUCED_MOTION }); });
        return c;
      }
    });
    map.addControl(new Reset());

    map.createPane('highlight');
    map.getPane('highlight').style.zIndex = 650;
    map.getPane('highlight').style.pointerEvents = 'none';
    highlight = L.circleMarker([0, 0], {
      pane: 'highlight', radius: 13, weight: 2, fill: false, opacity: 0, interactive: false,
      color: cssVar('--ui-accent-text') || '#66023C'
    }).addTo(map);

    map.fitBounds(WEST_BANK, { animate: false });
    defaultView = { center: map.getCenter(), zoom: map.getZoom() };
    if (S.pendingView) {
      map.setView([S.pendingView[0], S.pendingView[1]], S.pendingView[2], { animate: false });
      delete S.pendingView;
    }

    map.on('moveend', function () {
      clearTimeout(viewTimer);
      viewTimer = setTimeout(function () {
        if (S.inView) { S.shown = PAGE_SIZE; computeInView(); renderRecords(Date.now() < revealUntil); }
        writeHash();
      }, 80);
    });

    renderLegend();
  }

  function renderMapLayer() {
    if (!map) return;
    if (S.mode === 'density') {
      if (clusterLayer && map.hasLayer(clusterLayer)) map.removeLayer(clusterLayer);
      var pts = new Array(V.filtered.length);
      var total = 0;
      for (var i = 0; i < V.filtered.length; i++) {
        var r = V.filtered[i];
        var w = 1 + r.f * 1.5;
        pts[i] = [r.lat, r.lng, w];
        total += w;
      }
      // Saturation point scales with the size of the filtered set, so the
      // full dataset does not paint the whole West Bank in the top colour
      // and a small selection still shows up.
      var heatMax = Math.max(3, Math.min(60, Math.sqrt(total) / 2));
      if (!heatLayer) {
        heatLayer = L.heatLayer(pts, {
          radius: 16, blur: 20, maxZoom: 12, max: heatMax, minOpacity: 0.3,
          gradient: { 0.2: '#FFEDA0', 0.4: '#FED976', 0.55: '#FEB24C', 0.7: '#FD8D3C', 0.85: '#FC4E2A', 1.0: '#B61E12' }
        });
      } else {
        heatLayer.options.max = heatMax;
        heatLayer.setLatLngs(pts);
      }
      if (!map.hasLayer(heatLayer)) heatLayer.addTo(map);
    } else {
      if (heatLayer && map.hasLayer(heatLayer)) map.removeLayer(heatLayer);
      if (!clusterLayer) {
        clusterLayer = L.markerClusterGroup({
          chunkedLoading: true,
          maxClusterRadius: 44,
          showCoverageOnHover: false,
          spiderfyOnMaxZoom: true,
          disableClusteringAtZoom: 16,
          iconCreateFunction: function (cluster) {
            var n = cluster.getChildCount();
            var size = n < 50 ? 30 : n < 500 ? 38 : 46;
            var cls = n < 50 ? 'cluster' : n < 500 ? 'cluster cluster--md' : 'cluster cluster--lg';
            var label = n >= 10000 ? Math.round(n / 1000) + 'K' : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K' : String(n);
            return L.divIcon({
              html: '<div class="' + cls + '" style="width:' + size + 'px;height:' + size + 'px" aria-label="' + n + ' records">' + label + '</div>',
              className: '', iconSize: [size, size]
            });
          }
        });
      }
      clusterLayer.clearLayers();
      var markers = new Array(V.filtered.length);
      for (var j = 0; j < V.filtered.length; j++) markers[j] = markerFor(V.filtered[j]);
      clusterLayer.addLayers(markers);
      if (!map.hasLayer(clusterLayer)) map.addLayer(clusterLayer);
    }
  }

  var markerColors = null;
  function markerFor(r) {
    if (r._m) return r._m;
    if (!markerColors) {
      markerColors = {
        ser: SERIES.map(function (s) { return cssVar(s.cssVar); }),
        fatal: cssVar('--mark-fatal'),
        ring: cssVar('--mark-ring')
      };
    }
    var fatal = r.f > 0;
    var m = L.circleMarker([r.lat, r.lng], {
      radius: fatal ? 7 : 5,
      weight: 1.5,
      color: markerColors.ring,
      fillColor: fatal ? markerColors.fatal : markerColors.ser[r._ser],
      fillOpacity: 0.92
    });
    m.on('click', function () { selectRecord(r, { fly: false, fromMap: true }); });
    r._m = m;
    return m;
  }

  function renderLegend() {
    var lg = $('#map-legend');
    if (S.mode === 'density') {
      lg.innerHTML =
        '<span class="label">Incident density</span>' +
        '<div class="map-legend__ramp"></div>' +
        '<div class="map-legend__scale"><span>Fewer</span><span>More</span></div>' +
        '<div class="map-legend__note">Fatal incidents weigh more. Switch to points to open individual records.</div>';
    } else {
      lg.innerHTML =
        '<span class="label">Recorded incident</span>' +
        '<ul class="map-legend__items">' +
        SERIES.map(function (s) { return '<li><span class="dot" style="background:var(' + s.cssVar + ')"></span>' + esc(s.name) + '</li>'; }).join('') +
        '<li><span class="dot dot--lg" style="background:var(--mark-fatal)"></span>Fatalities reported</li>' +
        '</ul>' +
        '<div class="map-legend__note">Numbered circles group nearby records. Zoom in to separate them.</div>';
    }
  }

  function setModeButtons() {
    $all('#map-mode .ps-seg__btn').forEach(function (b) {
      var on = b.dataset.mode === S.mode;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  function popupContent(r) {
    var wrap = el('div', 'pop-rec');
    wrap.appendChild(el('div', 'pop-rec__date', fmtDate(r.d)));
    wrap.appendChild(el('h3', 'pop-rec__title', r.l));
    wrap.appendChild(el('div', 'pop-rec__place', r.g + ' governorate'));
    wrap.appendChild(badges(r, 'pop-rec__badges'));
    if (r.n) wrap.appendChild(el('p', 'pop-rec__note', r.n));
    if (r.vt && r.vt.length && D.violation_types) {
      var vt = el('div', 'pop-rec__vt');
      vt.appendChild(el('span', 'label', 'Violation types documented'));
      var ul = document.createElement('ul');
      r.vt.forEach(function (i) { if (D.violation_types[i]) ul.appendChild(el('li', null, D.violation_types[i])); });
      vt.appendChild(ul);
      wrap.appendChild(vt);
    }
    wrap.appendChild(el('div', 'pop-rec__foot', r.lat.toFixed(4) + ', ' + r.lng.toFixed(4) + ' · location as recorded by the source'));
    return wrap;
  }

  function badges(r, cls) {
    var b = el('div', cls);
    b.appendChild(el('span', 'ps-badge' + (r.p === 1 ? ' ps-badge--accent' : ''), perpName(r.p)));
    if (r.f > 0) b.appendChild(el('span', 'ps-badge ps-badge--fatal', r.f + ' killed'));
    b.appendChild(el('span', 'ps-badge ps-badge--source', D.sources[r.s] ? D.sources[r.s].code : '—'));
    return b;
  }

  function selectRecord(r, opts) {
    opts = opts || {};
    S.selected = r;
    revealUntil = Date.now() + 2500;
    var ll = [r.lat, r.lng];
    var open = function () {
      L.popup({ maxWidth: 340, minWidth: 260, autoPanPadding: [24, 24], className: 'rec-popup' })
        .setLatLng(ll).setContent(popupContent(r)).openOn(map);
    };
    if (opts.fly) {
      var z = Math.max(map.getZoom(), 13);
      if (REDUCED_MOTION) { map.setView(ll, z); open(); }
      else { map.once('moveend', open); map.flyTo(ll, z, { duration: 0.6 }); }
    } else {
      open();
    }
    showHighlight(r);
    $all('.rec.is-selected').forEach(function (n) { n.classList.remove('is-selected'); });
    var node = $('.rec[data-i="' + r._i + '"]');
    if (node) node.classList.add('is-selected');
  }

  function showHighlight(r) {
    if (!highlight) return;
    if (!r) { highlight.setStyle({ opacity: 0 }); return; }
    highlight.setLatLng([r.lat, r.lng]).setStyle({ opacity: 1 });
  }

  /* ───────────────────────────── records list ───────────────────────────── */

  function computeInView() {
    if (!S.inView || !map) { V.inView = V.filtered; return; }
    var b = map.getBounds();
    var s = b.getSouth(), n = b.getNorth(), w = b.getWest(), e = b.getEast();
    var out = [];
    for (var i = 0; i < V.filtered.length; i++) {
      var r = V.filtered[i];
      if (r.lat >= s && r.lat <= n && r.lng >= w && r.lng <= e) out.push(r);
    }
    V.inView = out;
  }

  function sortedRecords() {
    var rows = V.inView.slice();
    if (S.sort === 'old') rows.sort(function (a, b) { return a.d < b.d ? -1 : a.d > b.d ? 1 : 0; });
    else if (S.sort === 'fatal') rows.sort(function (a, b) { return (b.f - a.f) || (a.d < b.d ? 1 : a.d > b.d ? -1 : 0); });
    else rows.sort(function (a, b) { return a.d < b.d ? 1 : a.d > b.d ? -1 : 0; });
    return rows;
  }

  function renderRecords(reveal) {
    var list = $('#records-list');
    var rows = sortedRecords();
    var total = rows.length;
    var selIdx = reveal && S.selected ? rows.indexOf(S.selected) : -1;
    if (selIdx >= S.shown) S.shown = Math.ceil((selIdx + 1) / PAGE_SIZE) * PAGE_SIZE;
    var shown = Math.min(S.shown, total);
    list.innerHTML = '';

    var meta = S.inView
      ? (total === V.filtered.length ? fmt(total) + ' in view' : fmt(total) + ' of ' + fmt(V.filtered.length) + ' in view')
      : fmt(total) + ' matching';
    $('#records-meta').textContent = meta;

    if (!total) {
      var empty = el('li', 'records__empty');
      if (V.filtered.length && S.inView) {
        empty.textContent = 'No matching records in this part of the map. ';
        var zoom = el('button', 'ps-btn ps-btn--tertiary', 'Show the whole West Bank'); zoom.type = 'button';
        zoom.addEventListener('click', function () { map.fitBounds(WEST_BANK); });
        empty.appendChild(zoom);
      } else {
        empty.textContent = 'No records match these filters. Widen the period or clear a filter. ';
        var reset = el('button', 'ps-btn ps-btn--tertiary', 'Reset filters'); reset.type = 'button';
        reset.addEventListener('click', resetFilters);
        empty.appendChild(reset);
      }
      list.appendChild(empty);
      $('#records-more').hidden = true;
      return;
    }

    var frag = document.createDocumentFragment();
    for (var i = 0; i < shown; i++) frag.appendChild(recordItem(rows[i]));
    list.appendChild(frag);
    var more = $('#records-more');
    var remaining = total - shown;
    more.hidden = remaining <= 0;
    more.textContent = remaining > PAGE_SIZE ? 'Show ' + PAGE_SIZE + ' more of ' + fmt(remaining) : 'Show the last ' + fmt(remaining);
    if (selIdx >= 0) {
      // Scroll the list itself (not the page) so the picked record stays in sight.
      var node = list.querySelector('.rec[data-i="' + S.selected._i + '"]');
      if (node) {
        var lr = list.getBoundingClientRect(), nr = node.getBoundingClientRect();
        if (nr.top < lr.top || nr.bottom > lr.bottom) list.scrollTop += nr.top - lr.top - 8;
      }
    }
  }

  function recordItem(r) {
    var li = document.createElement('li');
    var b = el('button', 'rec' + (S.selected === r ? ' is-selected' : ''));
    b.type = 'button';
    b.dataset.i = r._i;
    var meta = el('span', 'rec__meta');
    var t = el('time', null, fmtDate(r.d)); t.dateTime = r.d;
    meta.appendChild(t);
    meta.appendChild(el('span', null, '·'));
    meta.appendChild(el('span', null, r.g));
    b.appendChild(meta);
    b.appendChild(el('span', 'rec__title', r.l));
    var bd = badges(r, 'rec__badges');
    b.appendChild(bd);
    if (r.n) b.appendChild(el('span', 'rec__note', r.n));
    li.appendChild(b);
    return li;
  }

  /* ───────────────────────────── trend chart ─────────────────────────────
     Stacked monthly columns over the whole timeline; the selected period is
     the highlighted band and full-opacity bars. Drag or click to set it. */

  var T = { geo: null, drag: null };

  function niceStep(max, count) {
    var raw = max / count;
    var mag = Math.pow(10, Math.floor(Math.log10(raw || 1)));
    var norm = raw / mag;
    var step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
    return Math.max(1, step * mag);
  }

  function renderTrend() {
    var wrap = $('#trend'), svg = $('#trend-svg');
    var W = wrap.clientWidth, H = wrap.clientHeight;
    if (!W) return;
    var m = { l: 42, r: 6, t: 10, b: 24 };
    var pw = W - m.l - m.r, ph = H - m.t - m.b;
    var n = MONTHS.length, slot = pw / n;
    var gap = slot >= 5 ? 2 : slot >= 3 ? 1 : 0;
    var bw = Math.max(1, Math.min(24, slot - gap));
    var totals = V.monthly.map(function (r) { return r[0] + r[1] + r[2]; });
    var max = Math.max(1, Math.max.apply(null, totals));
    var step = niceStep(max, 4);
    var yMax = Math.ceil(max / step) * step;
    var y = function (v) { return m.t + ph - (v / yMax) * ph; };
    var colors = SERIES.map(function (s) { return 'var(' + s.cssVar + ')'; });
    var a = S.period[0], b = S.period[1];
    var isAll = a === 0 && b === LAST_MI;
    var parts = [];

    // grid + y ticks
    for (var v = 0; v <= yMax + 1e-9; v += step) {
      var yy = Math.round(y(v)) + 0.5;
      parts.push('<line class="' + (v === 0 ? 'trend__base' : 'trend__grid') + '" x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + yy + '" y2="' + yy + '"/>');
      parts.push('<text x="' + (m.l - 8) + '" y="' + (yy + 3) + '" text-anchor="end">' + (v >= 10000 ? (v / 1000) + 'K' : fmt(v)) + '</text>');
    }
    // selected band
    if (!isAll) {
      var bx = m.l + a * slot, bwid = (b - a + 1) * slot;
      parts.push('<rect class="trend__band" x="' + bx + '" y="' + m.t + '" width="' + bwid + '" height="' + ph + '"/>');
      parts.push('<line class="trend__edge" x1="' + (Math.round(bx) + 0.5) + '" x2="' + (Math.round(bx) + 0.5) + '" y1="' + m.t + '" y2="' + (m.t + ph) + '"/>');
      parts.push('<line class="trend__edge" x1="' + (Math.round(bx + bwid) - 0.5) + '" x2="' + (Math.round(bx + bwid) - 0.5) + '" y1="' + m.t + '" y2="' + (m.t + ph) + '"/>');
    }
    parts.push('<rect class="trend__hover" id="trend-hover" x="0" y="' + m.t + '" width="' + slot + '" height="' + ph + '" opacity="0"/>');

    // bars: settlers anchor the baseline; a 2px surface gap separates segments
    var r0 = bw >= 10 ? 3 : bw >= 4 ? 1.5 : 0;
    for (var i = 0; i < n; i++) {
      var row = V.monthly[i];
      var tot = row[0] + row[1] + row[2];
      if (!tot) continue;
      var x = m.l + i * slot + (slot - bw) / 2;
      var inside = i >= a && i <= b;
      var acc = 0, segs = [];
      for (var s = 0; s < 3; s++) if (row[s]) segs.push(s);
      parts.push('<g' + (inside ? '' : ' opacity="0.28"') + '>');
      for (var k = 0; k < segs.length; k++) {
        var sv = row[segs[k]];
        var top = y(acc + sv), bottom = y(acc);
        var h = bottom - top;
        var isTop = k === segs.length - 1;
        if (!isTop && h > gap + 0.5) { top += gap; h -= gap; }
        if (h < 0.6) h = 0.6;
        if (isTop && r0 && h > r0) {
          parts.push('<path style="fill:' + colors[segs[k]] + '" d="M' + x + ' ' + (top + h) + 'V' + (top + r0) + 'Q' + x + ' ' + top + ' ' + (x + r0) + ' ' + top + 'H' + (x + bw - r0) + 'Q' + (x + bw) + ' ' + top + ' ' + (x + bw) + ' ' + (top + r0) + 'V' + (top + h) + 'Z"/>');
        } else {
          parts.push('<rect style="fill:' + colors[segs[k]] + '" x="' + x + '" y="' + top + '" width="' + bw + '" height="' + h + '"/>');
        }
        acc += sv;
      }
      parts.push('</g>');
    }

    // x axis: years at January
    var yearsShown = 0;
    var minPx = 36;
    var yearStep = Math.max(1, Math.ceil(minPx / (slot * 12)));
    for (var j = 0; j < n; j++) {
      if (MONTHS[j].slice(5) !== '01' && j !== 0) continue;
      var yr = +MONTHS[j].slice(0, 4);
      if ((yr - +MONTHS[0].slice(0, 4)) % yearStep) continue;
      var tx = m.l + j * slot;
      parts.push('<line class="trend__grid" x1="' + (Math.round(tx) + 0.5) + '" x2="' + (Math.round(tx) + 0.5) + '" y1="' + (m.t + ph) + '" y2="' + (m.t + ph + 4) + '"/>');
      parts.push('<text x="' + (tx + 2) + '" y="' + (H - 6) + '">' + yr + '</text>');
      yearsShown++;
    }

    parts.push('<rect class="trend__brush" id="trend-brush" x="0" y="' + m.t + '" width="0" height="' + ph + '" opacity="0"/>');
    parts.push('<rect class="trend__hit" id="trend-hit" x="' + m.l + '" y="0" width="' + pw + '" height="' + (m.t + ph) + '"/>');

    // accessible summary
    var peak = 0;
    for (var p = 1; p < n; p++) if (totals[p] > totals[peak]) peak = p;
    var sumSel = 0;
    for (var q = a; q <= b; q++) sumSel += totals[q];
    var desc = 'Stacked monthly columns of recorded incidents from ' + monthLabel(0) + ' to ' + monthLabel(LAST_MI) +
      ', split into settlers, Israeli military, and police, private security and unidentified actors. ' +
      'The highest month is ' + monthLabel(peak) + ' with ' + plural(totals[peak], 'record', 'records') + '. ' +
      'The selected period, ' + periodSpan() + ', holds ' + plural(sumSel, 'record', 'records') + '. A table of monthly counts follows the chart.';

    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.innerHTML = '<desc id="trend-desc">' + esc(desc) + '</desc>' + parts.join('');
    T.geo = { m: m, slot: slot, n: n, pw: pw, ph: ph, W: W };

    $('#trend-meta').textContent = monthLabel(0) + ' – ' + monthLabel(LAST_MI) + (isAll ? '' : ' · selected: ' + periodSpan());
    bindTrendPointer();
  }

  function trendIndexAt(clientX) {
    var g = T.geo, rect = $('#trend-svg').getBoundingClientRect();
    var x = clientX - rect.left - g.m.l;
    return Math.max(0, Math.min(g.n - 1, Math.floor(x / g.slot)));
  }

  function bindTrendPointer() {
    var hit = $('#trend-hit');
    if (!hit) return;
    hit.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      var i = trendIndexAt(e.clientX);
      T.drag = { start: i, end: i, type: e.pointerType, moved: false };
      hit.setPointerCapture(e.pointerId);
    });
    hit.addEventListener('pointermove', function (e) {
      var i = trendIndexAt(e.clientX);
      if (T.drag) {
        if (i !== T.drag.end) { T.drag.end = i; T.drag.moved = true; }
        drawBrush(Math.min(T.drag.start, i), Math.max(T.drag.start, i));
      }
      showTip(i, e);
    });
    hit.addEventListener('pointerup', function (e) {
      if (!T.drag) return;
      var d = T.drag; T.drag = null;
      drawBrush(null);
      if (d.moved && d.start !== d.end) setPeriod(Math.min(d.start, d.end), Math.max(d.start, d.end));
      else if (d.type === 'mouse') setPeriod(d.start, d.start);
      else showTip(d.start, e);
    });
    hit.addEventListener('pointercancel', function () { T.drag = null; drawBrush(null); hideTip(); });
    hit.addEventListener('pointerleave', function () { if (!T.drag) hideTip(); });
  }

  function drawBrush(a, b) {
    var br = $('#trend-brush');
    if (!br) return;
    if (a == null) { br.setAttribute('opacity', '0'); return; }
    var g = T.geo;
    br.setAttribute('x', g.m.l + a * g.slot);
    br.setAttribute('width', (b - a + 1) * g.slot);
    br.setAttribute('opacity', '1');
  }

  function showTip(i, e) {
    var g = T.geo, row = V.monthly[i];
    if (!row) return;
    var hov = $('#trend-hover');
    if (hov) { hov.setAttribute('x', g.m.l + i * g.slot); hov.setAttribute('opacity', '1'); }
    var tip = $('#trend-tip');
    tip.innerHTML = '';
    tip.appendChild(el('div', 'trend__tip-title', monthLabel(i)));
    SERIES.forEach(function (s, k) {
      var r = el('div', 'trend__tip-row');
      var key = el('span', 'trend__tip-key'); key.style.background = 'var(' + s.cssVar + ')';
      r.appendChild(key); r.appendChild(el('strong', null, fmt(row[k]))); r.appendChild(el('span', null, s.name));
      tip.appendChild(r);
    });
    var tot = el('div', 'trend__tip-row trend__tip-total');
    tot.appendChild(el('span')); tot.appendChild(el('strong', null, fmt(row[0] + row[1] + row[2]))); tot.appendChild(el('span', null, 'Total records'));
    tip.appendChild(tot);
    var fr = el('div', 'trend__tip-row');
    var fk = el('span', 'trend__tip-key'); fk.style.background = 'var(--mark-fatal)';
    fr.appendChild(fk); fr.appendChild(el('strong', null, fmt(row[3]))); fr.appendChild(el('span', null, 'Reported fatalities'));
    tip.appendChild(fr);
    tip.hidden = false;
    var wrap = $('#trend').getBoundingClientRect();
    var bx = g.m.l + (i + 0.5) * g.slot;
    var tw = tip.offsetWidth;
    var left = bx + 14;
    if (left + tw > wrap.width) left = bx - tw - 14;
    tip.style.left = Math.max(0, left) + 'px';
    tip.style.top = '4px';
  }
  function hideTip() {
    $('#trend-tip').hidden = true;
    var hov = $('#trend-hover'); if (hov) hov.setAttribute('opacity', '0');
  }

  function renderTable() {
    var details = $('#trend-table-wrap');
    if (!details.open) return;
    var years = {};
    MONTHS.forEach(function (ym, i) {
      var y = ym.slice(0, 4), mo = +ym.slice(5) - 1;
      if (!years[y]) years[y] = new Array(12).fill(null);
      var r = V.monthly[i];
      years[y][mo] = r[0] + r[1] + r[2];
    });
    var html = '<table class="data-table"><caption class="visually-hidden">Recorded incidents per month, current filters except period</caption><thead><tr><th scope="col">Year</th>' +
      MONTH_ABBR.map(function (mn) { return '<th scope="col">' + mn + '</th>'; }).join('') + '<th scope="col" class="is-total">Total</th></tr></thead><tbody>';
    Object.keys(years).sort().reverse().forEach(function (y) {
      var row = years[y], sum = 0;
      html += '<tr><th scope="row">' + y + '</th>';
      row.forEach(function (v) { if (v != null) sum += v; html += '<td>' + (v == null ? '' : fmt(v)) + '</td>'; });
      html += '<td class="is-total">' + fmt(sum) + '</td></tr>';
    });
    html += '</tbody></table>';
    $('#trend-table').innerHTML = html;
  }

  /* ───────────────────────────── breakdown ───────────────────────────── */

  function renderBreakdown() {
    var rows = V.filtered;
    var n = rows.length;
    $('#breakdown-meta').textContent = periodSpan() + ' · ' + plural(n, 'record', 'records');

    var byP = new Array(D.perpetrators.length).fill(0);
    var byG = new Array(D.governorates.length).fill(0);
    var byL = new Map();
    for (var i = 0; i < n; i++) {
      var r = rows[i];
      byP[r.p]++;
      if (r._gi >= 0) byG[r._gi]++;
      var key = r.l + '\u0000' + r.g;
      var e = byL.get(key);
      if (!e) { e = { l: r.l, g: r.g, n: 0, lat: 0, lng: 0 }; byL.set(key, e); }
      e.n++; e.lat += r.lat; e.lng += r.lng;
    }

    // perpetrators
    var perpRows = byP.map(function (c, i) { return { i: i, c: c }; }).filter(function (x) { return x.c > 0; }).sort(function (a, b) { return b.c - a.c; });
    fillToplist('#bd-perp', perpRows, function (x) {
      return {
        name: perpName(x.i), swatch: SERIES[seriesOf(x.i)].cssVar, count: x.c,
        countText: fmt(x.c) + ' · ' + share(x.c, n),
        active: S.perps.size === 1 && S.perps.has(x.i),
        label: (S.perps.size === 1 && S.perps.has(x.i)) ? 'Show all perpetrators' : 'Show only ' + perpName(x.i),
        onClick: function () {
          S.perps = (S.perps.size === 1 && S.perps.has(x.i)) ? allSet(D.perpetrators.length) : new Set([x.i]);
          applySoon(0);
        }
      };
    });

    // governorates
    var govRows = byG.map(function (c, i) { return { i: i, c: c }; }).filter(function (x) { return x.c > 0; }).sort(function (a, b) { return b.c - a.c; });
    fillToplist('#bd-gov', govRows, function (x) {
      var only = S.govs.size === 1 && S.govs.has(x.i);
      return {
        name: D.governorates[x.i], count: x.c, countText: fmt(x.c), active: only,
        label: only ? 'Show all governorates' : 'Show only ' + D.governorates[x.i],
        onClick: function () {
          S.govs = only ? allSet(D.governorates.length) : new Set([x.i]);
          apply(false);
          if (!only) fitTo(V.filtered);
          else map.fitBounds(WEST_BANK, { animate: !REDUCED_MOTION });
        }
      };
    });

    // localities
    var locRows = Array.from(byL.values()).sort(function (a, b) { return b.n - a.n; }).slice(0, 10);
    fillToplist('#bd-loc', locRows, function (x) {
      return {
        name: x.l, sub: x.g, count: x.n, countText: fmt(x.n),
        label: 'Move the map to ' + x.l + ', ' + plural(x.n, 'record', 'records'),
        onClick: function () {
          var ll = [x.lat / x.n, x.lng / x.n];
          if (!S.inView) { S.inView = true; $('#in-view').checked = true; }
          if (REDUCED_MOTION) map.setView(ll, 13); else map.flyTo(ll, 13, { duration: 0.6 });
          $('.map-panel').scrollIntoView({ behavior: REDUCED_MOTION ? 'auto' : 'smooth', block: 'start' });
        }
      };
    });
  }

  function fillToplist(sel, items, describe) {
    var box = $(sel);
    box.innerHTML = '';
    if (!items.length) { box.appendChild(el('div', 'no-data', 'No records in the current filters.')); return; }
    var max = 0;
    var ds = items.map(function (it) { var d = describe(it); if (d.count > max) max = d.count; return d; });
    ds.forEach(function (d) {
      var b = el('button', 'tl-row' + (d.active ? ' is-active' : ''));
      b.type = 'button';
      b.setAttribute('aria-label', d.label);
      b.setAttribute('aria-pressed', String(!!d.active));
      var name = el('span', 'tl-row__name');
      if (d.swatch) { var sw = el('span', 'swatch'); sw.style.background = 'var(' + d.swatch + ')'; name.appendChild(sw); }
      var nm = el('span', null, d.name);
      if (d.sub) nm.appendChild(el('span', 'tl-row__sub', d.sub));
      name.appendChild(nm);
      b.appendChild(name);
      var bar = el('span', 'tl-row__bar');
      var fill = el('span', 'tl-row__fill'); fill.style.width = (d.count / max * 100) + '%';
      bar.appendChild(fill); b.appendChild(bar);
      b.appendChild(el('span', 'tl-row__count', d.countText));
      b.addEventListener('click', d.onClick);
      box.appendChild(b);
    });
  }

  function fitTo(rows) {
    if (!rows.length) return;
    var s = 90, n = -90, w = 180, e = -180;
    rows.forEach(function (r) { if (r.lat < s) s = r.lat; if (r.lat > n) n = r.lat; if (r.lng < w) w = r.lng; if (r.lng > e) e = r.lng; });
    map.fitBounds([[s, w], [n, e]], { padding: [24, 24], maxZoom: 13, animate: !REDUCED_MOTION });
  }

  /* ───────────────────────────── controls ───────────────────────────── */

  function resetFilters() {
    S.period = [0, LAST_MI];
    S.perps = allSet(D.perpetrators.length);
    S.govs = allSet(D.governorates.length);
    S.srcs = allSet(D.sources.length);
    S.fatal = false; $('#f-fatal').checked = false;
    S.q = ''; $('#q').value = ''; $('#q-clear').hidden = true;
    apply(false);
  }

  function bindControls() {
    // Popovers: one open at a time; Escape or an outside click closes.
    $all('.fpop').forEach(function (fp) {
      var btn = $('.fbtn', fp), pop = $('.pop', fp);
      btn.addEventListener('click', function () {
        var open = btn.getAttribute('aria-expanded') === 'true';
        closePops();
        if (!open) {
          btn.setAttribute('aria-expanded', 'true');
          pop.hidden = false;
          document.documentElement.classList.add('has-pop');
          pop.style.left = ''; pop.style.right = '';
          if (window.innerWidth > 720) {
            var rect = pop.getBoundingClientRect();
            if (rect.right > window.innerWidth - 8) { pop.style.left = 'auto'; pop.style.right = '0'; }
          }
          var first = pop.querySelector('[aria-pressed="true"], input, button');
          if (first) first.focus({ preventScroll: true });
        }
      });
      fp.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') { closePops(); btn.focus(); }
      });
      fp.addEventListener('focusout', function (e) {
        if (e.relatedTarget && !fp.contains(e.relatedTarget) && !pop.hidden) closePops();
      });
    });
    document.addEventListener('pointerdown', function (e) {
      if (!e.target.closest('.fpop')) closePops();
    });

    // Search
    var q = $('#q'), clear = $('#q-clear');
    var onSearch = debounce(function () { S.q = q.value.trim().slice(0, 120); apply(false); }, 220);
    q.addEventListener('input', function () { clear.hidden = !q.value; onSearch(); });
    q.addEventListener('keydown', function (e) { if (e.key === 'Escape' && q.value) { q.value = ''; clear.hidden = true; onSearch(); } });
    clear.addEventListener('click', function () { q.value = ''; clear.hidden = true; S.q = ''; apply(false); q.focus(); });

    $('#f-fatal').addEventListener('change', function (e) { S.fatal = e.target.checked; apply(false); });
    $('#reset').addEventListener('click', resetFilters);

    // Map mode
    $all('#map-mode .ps-seg__btn').forEach(function (b) {
      b.addEventListener('click', function () {
        if (S.mode === b.dataset.mode) return;
        S.mode = b.dataset.mode;
        setModeButtons();
        renderLegend();
        renderMapLayer();
        writeHash();
      });
    });

    // Records
    $('#in-view').addEventListener('change', function (e) {
      S.inView = e.target.checked; S.shown = PAGE_SIZE;
      computeInView(); renderRecords(); writeHash();
    });
    $('#sort').addEventListener('change', function (e) { S.sort = e.target.value; S.shown = PAGE_SIZE; renderRecords(); });
    $('#records-more').addEventListener('click', function () { S.shown += PAGE_SIZE; renderRecords(); });
    var list = $('#records-list');
    list.addEventListener('click', function (e) {
      var b = e.target.closest('.rec');
      if (!b) return;
      selectRecord(D.incidents[+b.dataset.i], { fly: true });
    });
    list.addEventListener('pointerover', function (e) {
      var b = e.target.closest('.rec');
      if (b) showHighlight(D.incidents[+b.dataset.i]);
    });
    list.addEventListener('focusin', function (e) {
      var b = e.target.closest('.rec');
      if (b) showHighlight(D.incidents[+b.dataset.i]);
    });
    list.addEventListener('pointerleave', function () { showHighlight(S.selected); });

    // Trend table
    $('#trend-table-wrap').addEventListener('toggle', renderTable);

    // Copy link
    $('#copy-link').addEventListener('click', copyLink);

    // Resize: redraw the chart; keep the map sized.
    var onResize = debounce(function () { renderTrend(); if (map) map.invalidateSize(); reportHeight(); }, 120);
    if ('ResizeObserver' in window) new ResizeObserver(onResize).observe($('#trend'));
    else window.addEventListener('resize', onResize);
  }

  function closePops() {
    document.documentElement.classList.remove('has-pop');
    $all('.fpop').forEach(function (fp) {
      $('.fbtn', fp).setAttribute('aria-expanded', 'false');
      $('.pop', fp).hidden = true;
    });
  }

  function copyLink() {
    var label = $('#copy-link-label');
    var url = location.href;
    var done = function (ok) {
      label.textContent = ok ? 'Link copied' : 'Copy failed';
      if (!ok) window.prompt('Copy this link to the current view:', url);
      setTimeout(function () { label.textContent = 'Copy link'; }, 2400);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(url).then(function () { done(true); }, function () { done(fallbackCopy(url)); });
    } else {
      done(fallbackCopy(url));
    }
  }
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  /* ───────────────────────────── alerts & embed ───────────────────────────── */

  function showAlert(tone, html) {
    var box = el('div', 'ps-alert ps-alert--' + tone);
    box.setAttribute('role', tone === 'error' ? 'alert' : 'status');
    box.innerHTML = svgIcon(tone === 'stale' ? 'clockAlert' : 'triangleAlert') + '<div>' + html + '</div>';
    $('#alerts').appendChild(box);
  }

  function showError(err) {
    var status = $('#status');
    status.classList.add('is-error');
    $('#status-text').textContent = 'Data unavailable';
    $('#map-msg').textContent = 'Data unavailable';
    showAlert('error', 'The incident data could not be loaded (' + esc(err && err.message ? err.message : 'unknown error') + '). Reload the page. If the problem continues, <code>incidents.json</code> may be missing from the deployment.');
  }

  // When embedded, tell the parent page how tall the tracker is so it can size
  // the iframe without an inner scrollbar (optional; see README).
  var lastHeight = 0;
  function reportHeight() {
    if (window.parent === window) return;
    var h = Math.ceil(document.documentElement.scrollHeight);
    if (Math.abs(h - lastHeight) < 2) return;
    lastHeight = h;
    try { window.parent.postMessage({ type: 'palshield-tracker:height', height: h }, '*'); } catch (e) { /* ignore */ }
  }
  if (window.parent !== window && 'ResizeObserver' in window) new ResizeObserver(debounce(reportHeight, 150)).observe(document.body);

  init();
})();
