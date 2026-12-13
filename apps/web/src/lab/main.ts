// The chart lab: @trace/chart on Trace's real feed (Twelve Data through our server: the API key never reaches the
// browser), with controls that break the feed on purpose and a probe that checks destroy() leaves nothing behind.
// Plain TypeScript, no framework: this page is also the "vanilla integration" example.
import './lab.css';
import { installProbe, probe, type ProbeCounts } from './probe.ts';
installProbe();

import { type Bar as ChartBar, type Chart, createChart, formatDuration } from '@trace/chart';
import type { Bar, InstrumentsResponse, SeriesIdentity } from '@trace/contracts';
import { api, ApiFailure, remembered, useCsrf } from '../api.ts';
import { barStartSec, type MarketChange, SeriesStore } from '../state/marketStore.ts';
import { StreamClient, type StreamState } from '../state/streamClient.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const host = $('chart');

// ------------------------------------------------------------------------------------------------ state
// Everything lives in this module's scope: nothing is put on window or in the DOM except the pixels.
let chart: Chart | null = null;
let instruments: InstrumentsResponse['items'] = [];
let series: SeriesIdentity | null = null;
let store: SeriesStore | null = null;
let unsubscribe: (() => void) | null = null;
let loaded = false;
let loadingOlder = false;
let exhausted = false;
let streamState: StreamState = 'connecting';
const ui = { echoes: false, measure: false, indicators: false, gaps: 'show' as 'show' | 'collapse', tz: 'local' as 'local' | 'utc', theme: 'dark' as 'dark' | 'light', aggregated: null as string | null };
let indicatorIds: string[] = [];
let storm = false;
/** What createChart() added and destroy() removed, measured synchronously around each call. */
let added: ProbeCounts | null = null;
let removed: ProbeCounts | null = null;

const diff = (a: ProbeCounts, b: ProbeCounts): ProbeCounts => ({ listeners: a.listeners - b.listeners, frames: a.frames - b.frames, timers: a.timers - b.timers, observers: a.observers - b.observers, canvases: a.canvases - b.canvases });
const toChart = (b: Bar): ChartBar => ({ time: barStartSec(b) * 1000, open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close), ...(b.volume !== null ? { volume: Number(b.volume) } : {}) });
const toInterval = (s: string) => s.replace(/day$/, 'D').replace(/min$/, 'm');
const continuous = (s: SeriesIdentity) => s.assetType === 'crypto' || s.symbol.startsWith('DEMO');
const time = (t: number) => new Date(t).toISOString().slice(11, 16);
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function log(html: string) {
  const li = document.createElement('li');
  li.innerHTML = `<span>${new Date().toLocaleTimeString()}</span> ${html}`;
  const ol = $('log');
  ol.prepend(li);
  while (ol.children.length > 40) ol.lastElementChild!.remove();
}

// ------------------------------------------------------------------------------------------------ chart
function makeChart() {
  const p0 = probe();
  chart = createChart(host, { theme: ui.theme, timeZone: ui.tz, gaps: ui.gaps, staleAfterMs: 20_000 });
  const p1 = probe();
  added = diff(p1, p0);
  removed = null;
  chart.on('viewChange', (e) => {
    if (e.barsLeftOfView < 40) void loadOlder();
  });
  chart.on('selection', (s) => {
    if (s) log(`measured <b>${s.bars}</b> candles: ${s.changePct >= 0 ? '+' : ''}${s.changePct.toFixed(2)}%, drawdown ${s.maxDrawdownPct.toFixed(2)}%`);
  });
  chart.on('click', (c) => {
    if (c.bar) log(`click on the ${time(c.bar.time)} candle, close <b>${c.bar.close}</b>`);
  });
  if (store?.bars.length && series) {
    chart.setData(store.bars.map(toChart), { interval: toInterval(series.interval), symbol: series.symbol, continuous: continuous(series) });
    if (ui.aggregated) chart.setTimeframe(ui.aggregated);
  }
  applyTools();
  chart.setStatus(streamState === 'open' ? 'live' : streamState === 'closed' ? 'offline' : streamState);
}

function applyTools() {
  if (!chart) return;
  chart.showEchoes(ui.echoes ? { window: 30, horizon: 20, count: 5 } : null);
  chart.setInteraction({ selectMode: ui.measure });
  for (const id of indicatorIds) chart.removeIndicator(id);
  indicatorIds = ui.indicators ? [chart.addIndicator({ type: 'sma', period: 20 }), chart.addIndicator({ type: 'ema', period: 50 }), chart.addIndicator({ type: 'rsi', period: 14 })] : [];
}

// ------------------------------------------------------------------------------------------------ feed
const stream = new StreamClient(
  (s) => {
    streamState = s;
    const feed = $('feed');
    feed.textContent = s === 'open' ? 'stream open' : s;
    feed.className = `feed ${s === 'open' ? 'live' : 'warn'}`;
    if (!chart || storm) return;
    chart.setStatus(s === 'open' ? 'live' : s === 'closed' ? 'offline' : s);
    if (s === 'reconnecting') log('stream <b>reconnecting</b>: the chart keeps its data and says so');
  },
  () => {},
);

function onChange(c: MarketChange) {
  if (!store || !series || !chart || storm) return;
  if (c.kind === 'reset') {
    const bars = store.bars.map(toChart);
    if (!loaded) {
      const r = chart.setData(bars, { interval: toInterval(series.interval), symbol: series.symbol, continuous: continuous(series), keepView: true });
      loaded = true;
      log(`loaded <b>${r.accepted}</b> ${series.symbol} ${toInterval(series.interval)} candles`);
      if (ui.aggregated) chart.setTimeframe(ui.aggregated);
    } else {
      // A resync after a reconnect: the full snapshot is merged; what the chart already had collapses as duplicates.
      const r = chart.merge(bars);
      log(`resync merged: <b>${r.append + r.insert}</b> new, ${r.update} changed, ${r.duplicate} already there`);
    }
    if (streamState === 'open') chart.setStatus('live');
  } else if (c.kind === 'update') {
    for (const id of c.ids) {
      const b = store.get(id);
      if (b) chart.update(toChart(b));
    }
  } else if (c.kind === 'prepend') {
    const added = chart.prependHistory(store.bars.slice(0, c.count).map(toChart));
    log(`older history: <b>${added}</b> candles prepended, view unchanged`);
  }
}

async function loadOlder() {
  if (!store || loadingOlder || exhausted || !store.bars.length) return;
  loadingOlder = true;
  try {
    const res = await api.series(store.seriesKey, store.bars[0]!.id, 500);
    if (store.prepend(res.bars) === 0 || res.coverageReasons.includes('HISTORY_LIMIT_REACHED')) exhausted = true;
  } catch (err) {
    exhausted = true;
    log(`older history unavailable: ${esc(err instanceof ApiFailure ? err.message : 'network')}`);
  } finally {
    loadingOlder = false;
  }
}

function selectSeries(seriesKey: string, keepAggregation = false) {
  const inst = instruments.find((i) => i.seriesOptions.some((o) => o.seriesKey === seriesKey));
  const next = inst?.seriesOptions.find((o) => o.seriesKey === seriesKey);
  if (!next) return;
  if (store) {
    unsubscribe?.();
    stream.unwatch(store.seriesKey);
  }
  if (!keepAggregation) ui.aggregated = null;
  series = next;
  store = new SeriesStore(seriesKey);
  unsubscribe = store.subscribe(onChange);
  loaded = false;
  exhausted = false;
  stream.watch(store);
  renderTimeframes();
}

// ------------------------------------------------------------------------------------------------ timeframes
const TF = ['1min', '5min', '15min', '1h', '4h', '1day'];
function renderTimeframes() {
  const box = $('tf');
  box.replaceChildren();
  const inst = instruments.find((i) => i.symbol === series?.symbol);
  if (!inst || !series) return;
  const baseMs = (s: string) => ({ '1min': 1, '5min': 5, '15min': 15, '1h': 60, '4h': 240, '1day': 1440 })[s] ?? 0;
  for (const tf of TF) {
    const native = inst.seriesOptions.find((o) => o.interval === tf);
    const aggregatable = !native && baseMs(tf) > baseMs(series.interval) && baseMs(tf) % baseMs(series.interval) === 0;
    if (!native && !aggregatable) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = toInterval(tf) + (native ? '' : '·');
    b.title = native ? `Twelve Data ${tf} series` : `Built in the browser from the ${toInterval(series.interval)} candles (no refetch)`;
    const active = ui.aggregated ? ui.aggregated === toInterval(tf) : native?.seriesKey === series.seriesKey;
    b.className = active ? 'on' : '';
    b.onclick = () => {
      if (native) {
        selectSeries(native.seriesKey);
        log(`timeframe <b>${toInterval(tf)}</b>: native series`);
      } else if (chart?.setTimeframe(toInterval(tf))) {
        ui.aggregated = toInterval(tf);
        log(`timeframe <b>${toInterval(tf)}</b>: aggregated in the browser`);
        renderTimeframes();
      }
    };
    box.append(b);
  }
}

// ------------------------------------------------------------------------------------------------ chaos
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chaos: Record<string, () => Promise<void> | void> = {
  async drop() {
    log('chaos: <b>connection dropped</b> (WebSocket closed)');
    stream.stop();
    chart?.setStatus('reconnecting', 'connection lost');
    await sleep(4000);
    stream.start();
  },
  dupes() {
    if (!store || !chart) return;
    const tail = store.bars.slice(-20).map(toChart);
    let dup = 0;
    for (let k = 0; k < 3; k++) for (const b of tail) if (chart.update(b).kind === 'duplicate') dup++;
    log(`chaos: <b>60</b> repeated candles sent, <b>${dup}</b> ignored as duplicates`);
  },
  async hole() {
    if (!store || !chart || !series || store.bars.length < 80) return;
    const bars = store.bars.map(toChart);
    const n = bars.length;
    const missing = bars.slice(n - 45, n - 15);
    chart.setData([...bars.slice(0, n - 45), ...bars.slice(n - 15)], { interval: toInterval(series.interval), symbol: series.symbol, continuous: continuous(series), keepView: true });
    if (ui.aggregated) chart.setTimeframe(ui.aggregated);
    log(`chaos: <b>30 candles missing</b> (${time(missing[0]!.time)}–${time(missing[29]!.time)}): the gap is drawn, not hidden`);
    await sleep(2500);
    const shuffled = [...missing].sort(() => Math.random() - 0.5);
    for (const b of shuffled) {
      if (!chart) return;
      chart.update(b);
      await sleep(90);
    }
    log('late candles arrived <b>out of order</b>: each one was inserted in place');
  },
  bad() {
    if (!chart) return;
    const last = chart.lastBar();
    if (!last) return;
    const junk = [
      { ...last, close: Number.NaN },
      { ...last, high: last.low - 1 },
      { ...last, volume: -5 },
      { ...last, time: Number.POSITIVE_INFINITY },
      null,
      { time: last.time },
    ] as unknown as ChartBar[];
    let rejected = 0;
    for (const b of junk) if (chart.update(b).kind === 'rejected') rejected++;
    if (chart.pushTick({ time: Date.now(), price: Number.NaN }).kind === 'rejected') rejected++;
    log(`chaos: <b>${rejected}</b> malformed events rejected, nothing drawn from them`);
  },
  async storm() {
    if (!chart || !store || !series || storm) return;
    const c = chart;
    const start = c.debug();
    storm = true;
    log('chaos: <b>tick storm</b> (synthetic prices, 1000/s for 5 s)…');
    let price = c.lastBar()?.close ?? 100;
    const t0 = performance.now();
    while (performance.now() - t0 < 5000 && !c.destroyed) {
      for (let k = 0; k < 16; k++) {
        price *= 1 + (Math.random() - 0.5) * 0.0004;
        c.pushTick({ time: Date.now(), price, volume: Math.random() });
      }
      await sleep(16);
    }
    const end = c.debug();
    storm = false;
    if (c.destroyed) return;
    // Put the real data back.
    c.setData(store.bars.map(toChart), { interval: toInterval(series.interval), symbol: series.symbol, continuous: continuous(series), keepView: true });
    if (ui.aggregated) c.setTimeframe(ui.aggregated);
    applyTools();
    c.setStatus(streamState === 'open' ? 'live' : 'reconnecting');
    log(`storm over: <b>${(end.updates - start.updates).toLocaleString()}</b> updates → <b>${end.basePaints - start.basePaints}</b> paints; real data restored`);
  },
  resize() {
    host.classList.toggle('narrow');
    log(host.classList.contains('narrow') ? 'chart squeezed to <b>390 px</b> (phone width)' : 'chart back to full width');
  },
};

// ------------------------------------------------------------------------------------------------ panels
let lastCounts = { updates: 0, basePaints: 0, overlayPaints: 0, at: performance.now() };
function renderPanels() {
  const q = chart?.getQuality();
  const kv = (rows: Array<[string, string | number, boolean?]>) => rows.map(([k, v, warn]) => `<dt>${k}</dt><dd${warn ? ' class="warn"' : ''}>${v}</dd>`).join('');
  $('quality').innerHTML = q
    ? kv([
        ['Candles held', q.bars.toLocaleString()],
        ['Gaps (missing intervals)', `${q.gaps} (${q.missingIntervals})`, q.gaps > 0],
        ['Duplicates ignored', q.duplicates],
        ['Late / out of order', q.outOfOrder],
        ['Corrections', q.corrections],
        ['Rejected', q.rejected, q.rejected > 0],
        ['Last event', q.lastUpdateAt ? `${formatDuration(Date.now() - q.lastUpdateAt)} ago` : '—'],
      ])
    : '<dt>Chart destroyed</dt><dd>—</dd>';
  if (chart) {
    const d = chart.debug();
    const now = performance.now();
    const s = (now - lastCounts.at) / 1000;
    $('render').innerHTML = kv([
      ['Updates / s', ((d.updates - lastCounts.updates) / s).toFixed(1)],
      ['Full paints / s', ((d.basePaints - lastCounts.basePaints) / s).toFixed(1)],
      ['Overlay-only paints / s', ((d.overlayPaints - lastCounts.overlayPaints) / s).toFixed(1)],
      ['Updates total → paints', `${d.updates.toLocaleString()} → ${d.basePaints.toLocaleString()}`],
      ['Visible', chart.getVisibleRange() ? `${chart.barCount().toLocaleString()} held, ${chart.isFollowing() ? 'following live' : 'scrolled back'}` : '—'],
    ]);
    lastCounts = { updates: d.updates, basePaints: d.basePaints, overlayPaints: d.overlayPaints, at: now };
  }
  renderLeaks();
}

function renderLeaks() {
  const rows: Array<[string, keyof ProbeCounts]> = [
    ['Event listeners', 'listeners'],
    ['Animation frames', 'frames'],
    ['Timers', 'timers'],
    ['Observed elements', 'observers'],
    ['Canvases', 'canvases'],
  ];
  const cell = (v: number | undefined, ok?: boolean) => `<td${ok === undefined ? '' : ok ? ' class="ok"' : ' class="bad"'}>${v ?? '—'}</td>`;
  $('leaks').innerHTML =
    `<tr><th>measured by wrapping the browser APIs</th><th>added by create</th><th>removed by destroy</th><th>left</th></tr>` +
    rows
      .map(([label, k]) => {
        // A frame scheduled after creation is also cancelled by destroy, so "left" never goes below zero.
        const left = added && removed ? Math.max(0, added[k] - removed[k]) : undefined;
        return `<tr><td>${label}</td>${cell(added?.[k])}${cell(removed?.[k])}${cell(left, left === undefined ? undefined : left === 0)}</tr>`;
      })
      .join('');
}

// ------------------------------------------------------------------------------------------------ wiring
function toggle(id: string, on: boolean, label?: string) {
  const b = $(id);
  b.classList.toggle('on', on);
  if (label) b.textContent = label;
}

function wire() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-chaos]')) b.onclick = () => void chaos[b.dataset.chaos!]?.();
  $('echoes').onclick = () => {
    ui.echoes = !ui.echoes;
    toggle('echoes', ui.echoes);
    applyTools();
    const e = chart?.showEchoes(ui.echoes ? { window: 30, horizon: 20, count: 5 } : null);
    if (ui.echoes) log(e?.matches.length ? `echoes: <b>${e.matches.length}</b> past moments shaped like the last 30 candles (history, not a forecast)` : 'echoes: not enough similar history yet');
  };
  $('measure').onclick = () => {
    ui.measure = !ui.measure;
    toggle('measure', ui.measure);
    chart?.setInteraction({ selectMode: ui.measure });
    if (!ui.measure) chart?.setSelection(null);
  };
  $('ind').onclick = () => {
    ui.indicators = !ui.indicators;
    toggle('ind', ui.indicators);
    applyTools();
  };
  $('gaps').onclick = () => {
    ui.gaps = ui.gaps === 'show' ? 'collapse' : 'show';
    toggle('gaps', false, `Gaps: ${ui.gaps === 'show' ? 'shown' : 'collapsed'}`);
    chart?.setOptions({ gaps: ui.gaps });
    if (chart && store && series) {
      chart.setData(store.bars.map(toChart), { interval: toInterval(series.interval), symbol: series.symbol, continuous: continuous(series), keepView: true });
      if (ui.aggregated) chart.setTimeframe(ui.aggregated);
    }
  };
  $('tz').onclick = () => {
    ui.tz = ui.tz === 'local' ? 'utc' : 'local';
    toggle('tz', false, `Time: ${ui.tz === 'local' ? 'local' : 'UTC'}`);
    chart?.setOptions({ timeZone: ui.tz });
  };
  $('theme').onclick = () => {
    ui.theme = ui.theme === 'dark' ? 'light' : 'dark';
    toggle('theme', false, `Theme: ${ui.theme}`);
    chart?.setOptions({ theme: ui.theme });
  };
  $('fit').onclick = () => chart?.fitContent();
  $('destroy').onclick = () => {
    if (!chart) return;
    const p0 = probe();
    chart.destroy();
    chart = null;
    removed = diff(p0, probe());
    ($('destroy') as HTMLButtonElement).disabled = true;
    ($('recreate') as HTMLButtonElement).disabled = false;
    const keys = Object.keys(removed) as Array<keyof ProbeCounts>;
    const leftover = added ? keys.filter((k) => added![k] - removed![k] > 0) : [];
    log(leftover.length ? `destroy left: ${leftover.join(', ')}` : `destroyed: <b>0</b> left (removed ${removed.listeners} listeners, ${removed.timers} timer, ${removed.observers} observer, ${removed.canvases} canvases)`);
    renderPanels();
  };
  $('recreate').onclick = () => {
    makeChart();
    ($('destroy') as HTMLButtonElement).disabled = false;
    ($('recreate') as HTMLButtonElement).disabled = true;
    log('chart created again from the same feed');
  };
  ($('symbol') as HTMLSelectElement).onchange = (e) => {
    const sym = (e.target as HTMLSelectElement).value;
    const inst = instruments.find((i) => i.symbol === sym);
    const pick = inst?.seriesOptions.find((o) => o.interval === '1min') ?? inst?.seriesOptions[0];
    if (pick) selectSeries(pick.seriesKey);
  };
}

async function boot() {
  wire();
  makeChart();
  setInterval(renderPanels, 1000);
  try {
    const mem = remembered();
    if (mem) useCsrf(mem.csrfToken);
    let listing: InstrumentsResponse;
    try {
      listing = await api.instruments();
    } catch {
      const s = await api.createSession();
      useCsrf(s.csrfToken);
      listing = await api.instruments();
    }
    instruments = listing.items;
    const select = $('symbol') as HTMLSelectElement;
    select.replaceChildren(...instruments.map((i) => new Option(`${i.symbol} · ${i.name}`, i.symbol)));
    const wanted = new URLSearchParams(location.search).get('symbol') ?? 'BTC/USD';
    const inst = instruments.find((i) => i.symbol === wanted) ?? instruments.find((i) => !i.symbol.startsWith('DEMO')) ?? instruments[0];
    if (!inst) throw new Error('no instruments');
    select.value = inst.symbol;
    stream.start();
    selectSeries((inst.seriesOptions.find((o) => o.interval === '1min') ?? inst.seriesOptions[0]!).seriesKey);
  } catch (err) {
    log(`could not start the feed: ${esc(err instanceof Error ? err.message : String(err))}`);
    chart?.setStatus('offline');
  }
}

void boot();
