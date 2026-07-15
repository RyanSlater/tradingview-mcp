/**
 * Core data access logic.
 */
import { evaluate, evaluateAsync, KNOWN_PATHS } from '../connection.js';

const MAX_OHLCV_BARS = 500;
const MAX_TRADES = 20;
const CHART_API = KNOWN_PATHS.chartApi;
const BARS_PATH = KNOWN_PATHS.mainSeriesBars;

function buildGraphicsJS(collectionName, mapKey, filter, exactFilter) {
  // D5 fix (2026-07-15): study_filter is now case-INsensitive, properly
  // escaped, and supports exact matching. D1 fix: BOTH xloc collections are
  // read — inner.get(false) holds xloc.bar_index primitives, inner.get(true)
  // holds xloc.bar_time primitives, which were silently dropped before
  // (OBPB gates read 0 drawings from a study full of them). D3: index→time
  // uses the bar series' own timestamps first (exact — no rounding), then
  // feature-detects the timeScale helper (the API name differs across
  // builds/logs: indexToUserTime vs _convertIndexToPublicTime).
  const filterJson = JSON.stringify((filter || '').toLowerCase());
  return `
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      var filter = ${filterJson};
      var exactFilter = ${JSON.stringify(!!exactFilter)};
      var bars = null;
      try { bars = model.mainSeries().bars(); } catch(e) {}
      var ts = null;
      try { ts = model.timeScale(); } catch(e) {}
      var timeSource = null;
      // Primitive x values are NOT chart indices: each study's graphics carry
      // an _indexes lookup table and primitives store ORDINALS into it
      // (live-verified 2026-07-15: x=1 → _indexes[1]=302 → the last bar).
      // Resolution ladder for the ABSOLUTE index: the bar series' own
      // timestamps (exact), else timeScale().indexToUserTime (exists on this
      // build; model._convertIndexToPublicTime does NOT — live-verified).
      function absIdxToTime(abs) {
        if (abs == null || typeof abs !== 'number' || !isFinite(abs)) return null;
        var xi = Math.round(abs);
        try {
          if (bars && xi >= bars.firstIndex() && xi <= bars.lastIndex()) {
            var v = bars.valueAt(xi);
            if (v && v[0]) { if (!timeSource) timeSource = 'indexes_table+series_bars'; return v[0]; }
          }
        } catch(e) {}
        try {
          if (ts && typeof ts.indexToUserTime === 'function') {
            var t = ts.indexToUserTime(xi);
            if (t != null) {
              if (!timeSource) timeSource = 'indexes_table+indexToUserTime';
              return (typeof t === 'object' && typeof t.getTime === 'function') ? Math.round(t.getTime() / 1000) : t;
            }
          }
        } catch(e) {}
        return null;
      }
      function normTime(x) { return x > 1e12 ? Math.round(x / 1000) : x; }
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          if (filter) {
            var nm = name.toLowerCase();
            if (exactFilter ? nm !== filter : nm.indexOf(filter) === -1) continue;
          }
          var g = s._graphics;
          if (!g || !g._primitivesCollection) continue;
          var pc = g._primitivesCollection;
          var items = [];
          function collect(xlocKey, tag) {
            try {
              var outer = pc.${collectionName};
              if (!outer) return;
              var inner = outer.get('${mapKey}');
              if (!inner) return;
              var coll = inner.get(xlocKey);
              if (coll && coll._primitivesDataById && coll._primitivesDataById.size > 0) {
                coll._primitivesDataById.forEach(function(v, id) { items.push({id: id, xloc: tag, raw: v}); });
              }
            } catch(e) {}
          }
          collect(false, 'bar_index');
          collect(true, 'bar_time');
          if (items.length === 0 && '${collectionName}' === 'dwgtablecells') {
            try {
              var tcOuter = pc.dwgtablecells;
              if (tcOuter) {
                var tcColl = tcOuter.get('tableCells');
                if (tcColl && tcColl._primitivesDataById && tcColl._primitivesDataById.size > 0) {
                  tcColl._primitivesDataById.forEach(function(v, id) { items.push({id: id, xloc: null, raw: v}); });
                }
              }
            } catch(e) {}
          }
          if (items.length > 0) {
            var idxTable = null;
            try { idxTable = g._indexes || null; } catch(e) {}
            var primXToTime = function(x) {
              if (x == null || typeof x !== 'number' || !isFinite(x)) return null;
              var abs = x;
              if (idxTable && x >= 0 && x < idxTable.length && Math.round(x) === x) abs = idxTable[x];
              return absIdxToTime(abs);
            };
            for (var it = 0; it < items.length; it++) {
              var v = items[it].raw;
              var isTimeKeyed = items[it].xloc === 'bar_time';
              var x1 = v.x1 != null ? v.x1 : v.x;
              items[it].t1 = x1 == null ? null : (isTimeKeyed ? normTime(x1) : primXToTime(x1));
              items[it].t2 = v.x2 == null ? null : (isTimeKeyed ? normTime(v.x2) : primXToTime(v.x2));
            }
            results.push({name: name, count: items.length, items: items, time_source: timeSource});
          }
        } catch(e) {}
      }
      return results;
    })()
  `;
}

export async function getOhlcv({ count, summary } = {}) {
  const requested = count || 100;
  const limit = Math.min(requested, MAX_OHLCV_BARS);
  let data;
  try {
    data = await evaluate(`
      (function() {
        var bars = ${BARS_PATH};
        if (!bars || typeof bars.lastIndex !== 'function') return null;
        var result = [];
        var end = bars.lastIndex();
        var start = Math.max(bars.firstIndex(), end - ${limit} + 1);
        for (var i = start; i <= end; i++) {
          var v = bars.valueAt(i);
          if (v) result.push({time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] || 0});
        }
        return {bars: result, total_bars: bars.size(), source: 'direct_bars'};
      })()
    `);
  } catch { data = null; }

  if (!data || !data.bars || data.bars.length === 0) {
    throw new Error('Could not extract OHLCV data. The chart may still be loading.');
  }

  if (summary) {
    const bars = data.bars;
    const highs = bars.map(b => b.high);
    const lows = bars.map(b => b.low);
    const volumes = bars.map(b => b.volume);
    const first = bars[0];
    const last = bars[bars.length - 1];
    return {
      success: true, bar_count: bars.length,
      period: { from: first.time, to: last.time },
      open: first.open, close: last.close,
      high: Math.max(...highs), low: Math.min(...lows),
      range: Math.round((Math.max(...highs) - Math.min(...lows)) * 100) / 100,
      change: Math.round((last.close - first.open) * 100) / 100,
      change_pct: Math.round(((last.close - first.open) / first.open) * 10000) / 100 + '%',
      avg_volume: Math.round(volumes.reduce((a, b) => a + b, 0) / volumes.length),
      last_5_bars: bars.slice(-5),
    };
  }

  // D2 honesty (2026-07-15): the chart's series only holds the bars TV has
  // LOADED (more stream in as you scroll back). When fewer bars come back
  // than asked for, say so instead of silently under-delivering.
  const shortfall = data.bars.length < limit;
  return {
    success: true,
    bar_count: data.bars.length,
    requested: requested,
    total_available: data.total_bars,
    source: data.source,
    warning: requested > MAX_OHLCV_BARS
      ? `count capped at ${MAX_OHLCV_BARS} (tool limit).`
      : shortfall
        ? `Requested ${limit} bars but only ${data.bars.length} are loaded in the chart's series (data-window limit, not a tool cap — TradingView loads history lazily). Scroll further back (chart_scroll_to_date / chart_set_visible_range) to make TV load more, then re-read.`
        : undefined,
    bars: data.bars,
  };
}

export async function getIndicator({ entity_id }) {
  const escapedId = JSON.stringify(entity_id);
  const data = await evaluate(`
    (function() {
      var api = ${CHART_API};
      var eid = ${escapedId};
      var study = api.getStudyById(eid);
      if (!study) return { error: 'Study not found: ' + eid };
      var result = { name: null, inputs: null, visible: null };
      try { result.visible = study.isVisible(); } catch(e) {}
      try { result.inputs = study.getInputValues(); } catch(e) { result.inputs_error = e.message; }
      // G5 (2026-07-15): expose the IDENTITY TRIPLE so guards stop scraping
      // dialogs — settings dialogs render the SHORTTITLE, and a bare title
      // match false-trips (footgun atom 2026-07-14).
      try {
        var mi = null;
        try { if (typeof study.metaInfo === 'function') mi = study.metaInfo(); } catch(e) {}
        if (!mi) {
          var srcs = api._chartWidget.model().model().dataSources();
          for (var i = 0; i < srcs.length; i++) {
            var s = srcs[i];
            try {
              var sid = null;
              try { sid = typeof s.id === 'function' ? s.id() : s.id; } catch(e2) {}
              if (sid === eid && s.metaInfo) { mi = s.metaInfo(); break; }
            } catch(e3) {}
          }
        }
        if (mi) {
          result.identity = {
            short_description: mi.shortDescription || null,
            description: mi.description || null,
            script_id_part: mi.scriptIdPart || null,
            is_user_script: /^USER;/.test(mi.scriptIdPart || ''),
          };
          result.name = mi.description || mi.shortDescription || null;
        }
      } catch(e) {}
      return result;
    })()
  `);

  if (data?.error) throw new Error(data.error);

  let inputs = data?.inputs;
  if (Array.isArray(inputs)) {
    inputs = inputs.filter(inp => {
      if (inp.id === 'text' && typeof inp.value === 'string' && inp.value.length > 200) return false;
      if (typeof inp.value === 'string' && inp.value.length > 500) return false;
      return true;
    });
  }
  return { success: true, entity_id, name: data?.name ?? null, identity: data?.identity ?? null, visible: data?.visible, inputs };
}

export async function getStrategyResults() {
  const results = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (s.metaInfo && s.metaInfo().is_price_study === false && (s.reportData || s.performance)) { strat = s; break; }
        }
        if (!strat) return {metrics: {}, source: 'internal_api', error: 'No strategy found on chart. Add a strategy indicator first.'};
        var metrics = {};
        if (strat.reportData) {
          var rd = typeof strat.reportData === 'function' ? strat.reportData() : strat.reportData;
          if (rd && typeof rd === 'object') {
            if (typeof rd.value === 'function') rd = rd.value();
            if (rd) { var keys = Object.keys(rd); for (var k = 0; k < keys.length; k++) { var val = rd[keys[k]]; if (val !== null && val !== undefined && typeof val !== 'function') metrics[keys[k]] = val; } }
          }
        }
        if (Object.keys(metrics).length === 0 && strat.performance) {
          var perf = strat.performance();
          if (perf && typeof perf.value === 'function') perf = perf.value();
          if (perf && typeof perf === 'object') { var pkeys = Object.keys(perf); for (var p = 0; p < pkeys.length; p++) { var pval = perf[pkeys[p]]; if (pval !== null && pval !== undefined && typeof pval !== 'function') metrics[pkeys[p]] = pval; } }
        }
        return {metrics: metrics, source: 'internal_api'};
      } catch(e) { return {metrics: {}, source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, metric_count: Object.keys(results?.metrics || {}).length, source: results?.source, metrics: results?.metrics || {}, error: results?.error };
}

export async function getTrades({ max_trades } = {}) {
  const limit = Math.min(max_trades || 20, MAX_TRADES);
  const trades = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (s.metaInfo && s.metaInfo().is_price_study === false && (s.ordersData || s.reportData)) { strat = s; break; }
        }
        if (!strat) return {trades: [], source: 'internal_api', error: 'No strategy found on chart.'};
        var orders = null;
        if (strat.ordersData) { orders = typeof strat.ordersData === 'function' ? strat.ordersData() : strat.ordersData; if (orders && typeof orders.value === 'function') orders = orders.value(); }
        if (!orders || !Array.isArray(orders)) {
          if (strat._orders) orders = strat._orders;
          else if (strat.tradesData) { orders = typeof strat.tradesData === 'function' ? strat.tradesData() : strat.tradesData; if (orders && typeof orders.value === 'function') orders = orders.value(); }
        }
        if (!orders || !Array.isArray(orders)) return {trades: [], source: 'internal_api', error: 'ordersData() returned non-array.'};
        var result = [];
        for (var t = 0; t < Math.min(orders.length, ${limit}); t++) {
          var o = orders[t];
          if (typeof o === 'object' && o !== null) {
            var trade = {};
            var okeys = Object.keys(o);
            for (var k = 0; k < okeys.length; k++) { var v = o[okeys[k]]; if (v !== null && v !== undefined && typeof v !== 'function' && typeof v !== 'object') trade[okeys[k]] = v; }
            result.push(trade);
          }
        }
        return {trades: result, source: 'internal_api'};
      } catch(e) { return {trades: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, trade_count: trades?.trades?.length || 0, source: trades?.source, trades: trades?.trades || [], error: trades?.error };
}

export async function getEquity() {
  const equity = await evaluate(`
    (function() {
      try {
        var chart = ${CHART_API}._chartWidget;
        var sources = chart.model().model().dataSources();
        var strat = null;
        for (var i = 0; i < sources.length; i++) {
          var s = sources[i];
          if (s.metaInfo && s.metaInfo().is_price_study === false && (s.reportData || s.performance)) { strat = s; break; }
        }
        if (!strat) return {data: [], source: 'internal_api', error: 'No strategy found on chart.'};
        var data = [];
        if (strat.equityData) {
          var eq = typeof strat.equityData === 'function' ? strat.equityData() : strat.equityData;
          if (eq && typeof eq.value === 'function') eq = eq.value();
          if (Array.isArray(eq)) data = eq;
        }
        if (data.length === 0 && strat.bars) {
          var bars = typeof strat.bars === 'function' ? strat.bars() : strat.bars;
          if (bars && typeof bars.lastIndex === 'function') {
            var end = bars.lastIndex(); var start = bars.firstIndex();
            for (var i = start; i <= end; i++) { var v = bars.valueAt(i); if (v) data.push({time: v[0], equity: v[1], drawdown: v[2] || null}); }
          }
        }
        if (data.length === 0) {
          var perfData = {};
          if (strat.performance) {
            var perf = strat.performance();
            if (perf && typeof perf.value === 'function') perf = perf.value();
            if (perf && typeof perf === 'object') { var pkeys = Object.keys(perf); for (var p = 0; p < pkeys.length; p++) { if (/equity|drawdown|profit|net/i.test(pkeys[p])) perfData[pkeys[p]] = perf[pkeys[p]]; } }
          }
          if (Object.keys(perfData).length > 0) return {data: [], equity_summary: perfData, source: 'internal_api', note: 'Full equity curve not available via API; equity summary metrics returned instead.'};
        }
        return {data: data, source: 'internal_api'};
      } catch(e) { return {data: [], source: 'internal_api', error: e.message}; }
    })()
  `);
  return { success: true, data_points: equity?.data?.length || 0, source: equity?.source, data: equity?.data || [], equity_summary: equity?.equity_summary, note: equity?.note, error: equity?.error };
}

export async function getQuote({ symbol } = {}) {
  // G1 fix (2026-07-15): this tool can ONLY read the active chart. It used to
  // stamp the caller's requested symbol onto the active chart's data —
  // silently wrong numbers. Now it always labels with the ACTIVE symbol and
  // ERRORS if a requested symbol doesn't match it.
  const data = await evaluate(`
    (function() {
      var api = ${CHART_API};
      var sym = null;
      try { sym = api.symbol(); } catch(e) {}
      if (!sym) { try { sym = api.symbolExt().symbol; } catch(e) {} }
      var ext = {};
      try { ext = api.symbolExt() || {}; } catch(e) {}
      var bars = ${BARS_PATH};
      var quote = { symbol: sym };
      if (bars && typeof bars.lastIndex === 'function') {
        var last = bars.valueAt(bars.lastIndex());
        if (last) { quote.time = last[0]; quote.open = last[1]; quote.high = last[2]; quote.low = last[3]; quote.close = last[4]; quote.last = last[4]; quote.volume = last[5] || 0; }
      }
      try {
        var bidEl = document.querySelector('[class*="bid"] [class*="price"], [class*="dom-"] [class*="bid"]');
        var askEl = document.querySelector('[class*="ask"] [class*="price"], [class*="dom-"] [class*="ask"]');
        if (bidEl) quote.bid = parseFloat(bidEl.textContent.replace(/[^0-9.\\-]/g, ''));
        if (askEl) quote.ask = parseFloat(askEl.textContent.replace(/[^0-9.\\-]/g, ''));
      } catch(e) {}
      try {
        var hdr = document.querySelector('[class*="headerRow"] [class*="last-"]');
        if (hdr) { var hdrPrice = parseFloat(hdr.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(hdrPrice)) quote.header_price = hdrPrice; }
      } catch(e) {}
      if (ext.description) quote.description = ext.description;
      if (ext.exchange) quote.exchange = ext.exchange;
      if (ext.type) quote.type = ext.type;
      if (ext.symbol) quote.ext_symbol = ext.symbol;
      return quote;
    })()
  `);
  if (!data || (!data.last && !data.close)) throw new Error('Could not retrieve quote. The chart may still be loading.');

  if (symbol) {
    const req = String(symbol).trim().toUpperCase();
    const active = String(data.symbol || '').toUpperCase();
    const activeShort = active.split(':').pop();
    const extSym = String(data.ext_symbol || '').toUpperCase();
    const matches = active === req || activeShort === req || extSym === req || active.endsWith(':' + req);
    if (!matches) {
      throw new Error(
        `quote_get reads the ACTIVE chart only — requested "${symbol}" but the active chart is "${data.symbol}". `
        + 'Refusing to mislabel the active chart\'s data as the requested symbol (this tool previously did exactly that). '
        + 'Switch first (chart_set_symbol / tab_switch) or omit the symbol parameter to quote the active chart.'
      );
    }
  }
  delete data.ext_symbol;
  return { success: true, ...data };
}

export async function getDepth() {
  const data = await evaluate(`
    (function() {
      var domPanel = document.querySelector('[class*="depth"]')
        || document.querySelector('[class*="orderBook"]')
        || document.querySelector('[class*="dom-"]')
        || document.querySelector('[class*="DOM"]')
        || document.querySelector('[data-name="dom"]');
      if (!domPanel) return { found: false, error: 'DOM / Depth of Market panel not found.' };
      var bids = [], asks = [];
      var rows = domPanel.querySelectorAll('[class*="row"], tr');
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var priceEl = row.querySelector('[class*="price"]');
        var sizeEl = row.querySelector('[class*="size"], [class*="volume"], [class*="qty"]');
        if (!priceEl) continue;
        var price = parseFloat(priceEl.textContent.replace(/[^0-9.\\-]/g, ''));
        var size = sizeEl ? parseFloat(sizeEl.textContent.replace(/[^0-9.\\-]/g, '')) : 0;
        if (isNaN(price)) continue;
        var rowClass = row.className || '';
        var rowHTML = row.innerHTML || '';
        if (/bid|buy/i.test(rowClass) || /bid|buy/i.test(rowHTML)) bids.push({ price, size });
        else if (/ask|sell/i.test(rowClass) || /ask|sell/i.test(rowHTML)) asks.push({ price, size });
        else if (i < rows.length / 2) asks.push({ price, size });
        else bids.push({ price, size });
      }
      if (bids.length === 0 && asks.length === 0) {
        var cells = domPanel.querySelectorAll('[class*="cell"], td');
        var prices = [];
        cells.forEach(function(c) { var val = parseFloat(c.textContent.replace(/[^0-9.\\-]/g, '')); if (!isNaN(val) && val > 0) prices.push(val); });
        if (prices.length > 0) return { found: true, raw_values: prices.slice(0, 50), bids: [], asks: [], note: 'Could not classify bid/ask levels.' };
      }
      bids.sort(function(a, b) { return b.price - a.price; });
      asks.sort(function(a, b) { return a.price - b.price; });
      var spread = null;
      if (asks.length > 0 && bids.length > 0) spread = +(asks[0].price - bids[0].price).toFixed(6);
      return { found: true, bids: bids, asks: asks, spread: spread };
    })()
  `);

  if (!data || !data.found) throw new Error(data?.error || 'DOM panel not found.');
  return { success: true, bid_levels: data.bids?.length || 0, ask_levels: data.asks?.length || 0, spread: data.spread, bids: data.bids || [], asks: data.asks || [], raw_values: data.raw_values, note: data.note };
}

export async function getStudyValues() {
  const data = await evaluate(`
    (function() {
      var chart = window.TradingViewApi._activeChartWidgetWV.value()._chartWidget;
      var model = chart.model();
      var sources = model.model().dataSources();
      var results = [];
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          var values = {};
          try {
            var dwv = s.dataWindowView();
            if (dwv) {
              var items = dwv.items();
              if (items) {
                for (var i = 0; i < items.length; i++) {
                  var item = items[i];
                  if (item._value && item._value !== '∅' && item._title) values[item._title] = item._value;
                }
              }
            }
          } catch(e) {}
          if (Object.keys(values).length > 0) results.push({ name: name, values: values });
        } catch(e) {}
      }
      return results;
    })()
  `);
  return { success: true, study_count: data?.length || 0, studies: data || [] };
}

export async function getPineLines({ study_filter, exact_filter, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwglines', 'lines', filter, exact_filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const hLevels = [];
    const seen = {};
    const allLines = [];
    const xlocCounts = { bar_index: 0, bar_time: 0 };
    for (const item of s.items) {
      const v = item.raw;
      if (item.xloc) xlocCounts[item.xloc]++;
      const y1 = v.y1 != null ? Math.round(v.y1 * 100) / 100 : null;
      const y2 = v.y2 != null ? Math.round(v.y2 * 100) / 100 : null;
      if (verbose) allLines.push({ id: item.id, xloc: item.xloc, y1, y2, x1: v.x1, x2: v.x2, time1: item.t1 ?? null, time2: item.t2 ?? null, horizontal: v.y1 === v.y2, style: v.st, width: v.w, color: v.ci });
      if (y1 != null && v.y1 === v.y2 && !seen[y1]) { hLevels.push(y1); seen[y1] = true; }
    }
    hLevels.sort((a, b) => b - a);
    const result = { name: s.name, total_lines: s.count, xloc_counts: xlocCounts, horizontal_levels: hLevels, time_source: s.time_source ?? undefined };
    if (verbose) result.all_lines = allLines;
    return result;
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineLabels({ study_filter, exact_filter, max_labels, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwglabels', 'labels', filter, exact_filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const limit = max_labels || 50;
  const studies = raw.map(s => {
    let labels = s.items.map(item => {
      const v = item.raw;
      const text = v.t || '';
      const price = v.y != null ? Math.round(v.y * 100) / 100 : null;
      const time = item.t1 ?? null;
      if (verbose) return { id: item.id, xloc: item.xloc, text, price, time, x: v.x, yloc: v.yl, size: v.sz, textColor: v.tci, color: v.ci };
      return { text, price, time };
    }).filter(l => l.text || l.price != null);
    if (labels.length > limit) labels = labels.slice(-limit);
    return { name: s.name, total_labels: s.count, showing: labels.length, time_source: s.time_source ?? undefined, labels };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineTables({ study_filter, exact_filter } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwgtablecells', 'tableCells', filter, exact_filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const tables = {};
    for (const item of s.items) {
      const v = item.raw;
      const tid = v.tid || 0;
      if (!tables[tid]) tables[tid] = {};
      if (!tables[tid][v.row]) tables[tid][v.row] = {};
      tables[tid][v.row][v.col] = v.t || '';
    }
    const tableList = Object.entries(tables).map(([tid, rows]) => {
      const rowNums = Object.keys(rows).map(Number).sort((a, b) => a - b);
      const formatted = rowNums.map(rn => {
        const cols = rows[rn];
        const colNums = Object.keys(cols).map(Number).sort((a, b) => a - b);
        return colNums.map(cn => cols[cn]).filter(Boolean).join(' | ');
      }).filter(Boolean);
      return { rows: formatted };
    });
    return { name: s.name, tables: tableList };
  });
  return { success: true, study_count: studies.length, studies };
}

export async function getPineBoxes({ study_filter, exact_filter, verbose } = {}) {
  const filter = study_filter || '';
  const raw = await evaluate(buildGraphicsJS('dwgboxes', 'boxes', filter, exact_filter));
  if (!raw || raw.length === 0) return { success: true, study_count: 0, studies: [] };

  const studies = raw.map(s => {
    const zones = [];
    const seen = {};
    const allBoxes = [];
    const xlocCounts = { bar_index: 0, bar_time: 0 };
    for (const item of s.items) {
      const v = item.raw;
      if (item.xloc) xlocCounts[item.xloc]++;
      const high = v.y1 != null && v.y2 != null ? Math.round(Math.max(v.y1, v.y2) * 100) / 100 : null;
      const low = v.y1 != null && v.y2 != null ? Math.round(Math.min(v.y1, v.y2) * 100) / 100 : null;
      if (verbose) allBoxes.push({ id: item.id, xloc: item.xloc, high, low, x1: v.x1, x2: v.x2, time1: item.t1 ?? null, time2: item.t2 ?? null, text: v.t || undefined, borderColor: v.c, bgColor: v.bc });
      if (high != null && low != null) { const key = high + ':' + low; if (!seen[key]) { zones.push({ high, low }); seen[key] = true; } }
    }
    zones.sort((a, b) => b.high - a.high);
    const result = { name: s.name, total_boxes: s.count, xloc_counts: xlocCounts, zones, time_source: s.time_source ?? undefined };
    if (verbose) result.all_boxes = allBoxes;
    return result;
  });
  return { success: true, study_count: studies.length, studies };
}
