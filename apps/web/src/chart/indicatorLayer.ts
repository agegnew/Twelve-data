import type { Bar } from '@trace/contracts';
import type { BollingerPoint } from '@trace/engine';
import { barStartSec } from '../state/marketStore.ts';
import type { ComputeSpec } from './indicatorCompute.ts';
import { IndicatorScheduler, type IndicatorJob, type IndicatorResult } from './indicatorScheduler.ts';
import { indicatorColor, indicatorLabel, type IndicatorSpec } from './indicatorStore.ts';
import { BandFill, type ChartPrimitive } from './primitives.ts';
import { C, withAlpha } from './theme.ts';

const ms = (bar: Bar) => barStartSec(bar) * 1000;
type Slot<T> = T | null | undefined; // undefined = not computed yet, null = no value (warm-up or invalid input)

/** Where indicator lines are drawn: our chart (@trace/chart) through ChartController. */
export interface IndicatorSink {
  setLine(id: string, points: Array<{ time: number; value: number }>, style: { pane?: string; color: string; width: number; style?: 'solid' | 'dashed' | 'dotted'; priceLabel?: boolean }): void;
  removeLine(id: string): void;
  setRsiPane(on: boolean): void;
  setVolume(on: boolean): void;
  attach(p: ChartPrimitive): void;
  detach(p: ChartPrimitive): void;
}

interface EntryBase {
  /** Worker key; unique per kind and parameters. */
  key: string;
  label: string;
  color: string;
  needsFull: boolean;
  dirtyFrom: number;
  dirtyTo: number;
}
interface LineEntry extends EntryBase {
  kind: 'line';
  compute: ComputeSpec;
  lineId: string;
  width: number;
  values: Array<Slot<string>>;
  pane: 'main' | 'rsi';
  rule: boolean;
}
interface BandEntry extends EntryBase {
  kind: 'band';
  compute: ComputeSpec;
  fill: BandFill;
  values: Array<Slot<BollingerPoint>>;
}
interface VolumeEntry extends EntryBase {
  kind: 'volume';
}
type Entry = LineEntry | BandEntry | VolumeEntry;

export interface LegendIndicator {
  label: string;
  color: string;
  /** Exact decimal strings from the engine (or the provider, for volume). */
  values: Array<{ name?: string; value: string | null | undefined }>;
}

/** Messages to the indicator maths; a worker in the browser, the same scheduler in-thread if workers are unavailable. */
interface Port {
  post(job: IndicatorJob): void;
  dispose(): void;
}

function workerPort(onResult: (r: IndicatorResult) => void): Port {
  try {
    const w = new Worker(new URL('./indicators.worker.ts', import.meta.url), { type: 'module' });
    w.onmessage = (ev: MessageEvent<IndicatorResult>) => onResult(ev.data);
    return { post: (job) => w.postMessage(job), dispose: () => w.terminate() };
  } catch {
    const s = new IndicatorScheduler();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pump = () => {
      timer = null;
      for (const r of s.step()) onResult(r);
      const wait = s.nextDueIn();
      if (wait !== null) timer = setTimeout(pump, wait);
    };
    return {
      post: (job) => {
        s.accept(job);
        if (timer === null) timer = setTimeout(pump, 0);
      },
      dispose: () => {
        if (timer !== null) clearTimeout(timer);
      },
    };
  }
}

function shifted<T>(values: Array<Slot<T>>, by: number): Array<Slot<T>> {
  const out = new Array<Slot<T>>(by + values.length);
  for (let i = 0; i < values.length; i++) out[by + i] = values[i];
  return out;
}

/**
 * Draws indicators computed by the shared engine in a worker. The main thread only turns the engine's decimal strings
 * into chart coordinates and paints; values stay available as strings for the legend.
 */
export class IndicatorLayer {
  private port: Port;
  private epoch = 0;
  private entries = new Map<string, Entry>();
  private ruleEntry: LineEntry;
  private specs: IndicatorSpec[] = [];
  /** Engine time of recent pieces of indicator work, for the speed HUD. */
  private recentMs: number[] = [];

  constructor(
    private readonly sink: IndicatorSink,
    private readonly bars: () => Bar[],
    private readonly requestFrame: () => void,
  ) {
    this.port = workerPort((r) => this.onResult(r));
    this.ruleEntry = this.lineEntry('rule-sma-20', 'SMA 20', C.avg, { key: 'rule-sma-20', kind: 'sma', period: 20 }, 'ind:rule', 2, 'main', true);
    this.entries.set(this.ruleEntry.key, this.ruleEntry);
    this.postSpecs();
  }

  dispose() {
    this.port.dispose();
  }

  /** The rule's own average (the line the SMA-cross rule is checked against). */
  setRulePeriod(period: number) {
    const key = `rule-sma-${period}`;
    if (this.ruleEntry.key === key) return;
    this.entries.delete(this.ruleEntry.key);
    this.sink.removeLine(this.ruleEntry.lineId);
    this.ruleEntry = this.lineEntry(key, `SMA ${period}`, C.avg, { key, kind: 'sma', period }, 'ind:rule', 2, 'main', true);
    this.ruleEntry.values = new Array<Slot<string>>(this.bars().length);
    this.entries.set(key, this.ruleEntry);
    this.postSpecs();
  }

  setSpecs(specs: IndicatorSpec[]) {
    this.specs = specs;
    const wanted = new Set(specs.map((s) => s.id));
    for (const [key, e] of this.entries) {
      if (e === this.ruleEntry || wanted.has(key)) continue;
      this.removeEntry(e);
      this.entries.delete(key);
    }
    const n = this.bars().length;
    for (const s of specs) {
      if (this.entries.has(s.id)) continue;
      const e = this.createEntry(s);
      if (e.kind !== 'volume') e.values = new Array(n);
      this.entries.set(s.id, e);
    }
    this.sink.setRsiPane(specs.some((s) => s.kind === 'rsi'));
    this.sink.setVolume(specs.some((s) => s.kind === 'volume'));
    this.postSpecs();
  }

  /** Price precision is the chart's own (it formats every axis label); kept for the controller's call. */
  setPriceFormat(_precision: number) {}

  /**
   * New bar array (new epoch). With `prepended`, the old bars now sit at [prepended, …) unchanged, so computed values
   * shift instead of being thrown away. A different series clears the lines at once.
   */
  reset(opts: { prepended?: number; sourceChanged?: boolean } = {}) {
    const bars = this.bars();
    const n = bars.length;
    const p = opts.prepended ?? 0;
    this.epoch++;
    for (const e of this.entries.values()) {
      if (e.kind === 'volume') continue;
      const keep = p > 0 && e.values.length + p === n;
      if (e.kind === 'line') e.values = keep ? shifted(e.values, p) : new Array<Slot<string>>(n);
      else e.values = keep ? shifted(e.values, p) : new Array<Slot<BollingerPoint>>(n);
      e.needsFull = true;
      if (opts.sourceChanged) this.clearLines(e);
      e.dirtyFrom = Infinity;
      e.dirtyTo = 0;
    }
    this.port.post({ type: 'reset', epoch: this.epoch, closes: bars.map((b) => b.close), prepended: p > 0 ? p : undefined });
  }

  /** Bars [from, …) changed or were appended within the current epoch. */
  tail(from: number) {
    const bars = this.bars();
    const n = bars.length;
    if (from >= n) return;
    for (const e of this.entries.values()) if (e.kind !== 'volume' && e.values.length < n) e.values.length = n;
    this.port.post({ type: 'tail', epoch: this.epoch, from, closes: bars.slice(from).map((b) => b.close) });
  }

  /** Applies worker results that arrived since the last frame. Returns true when anything was drawn. */
  paint(): boolean {
    let drew = false;
    for (const e of this.entries.values()) {
      // Nothing new computed yet: keep what is drawn (after a resync the old line stays until its replacement is ready).
      if (e.kind === 'volume' || e.dirtyFrom === Infinity) continue;
      this.paintComputed(e);
      drew = true;
    }
    return drew;
  }

  legendAt(i: number): LegendIndicator[] {
    const out: LegendIndicator[] = [];
    const bars = this.bars();
    const ordered = [this.ruleEntry, ...[...this.entries.values()].filter((e) => e !== this.ruleEntry)];
    for (const e of ordered) {
      if (e.kind === 'line') out.push({ label: e.rule ? `${e.label} · rule` : e.label, color: e.color, values: [{ value: e.values[i] }] });
      else if (e.kind === 'band') {
        const v = e.values[i];
        const pick = (k: keyof BollingerPoint) => (v === undefined ? undefined : v === null ? null : v[k]);
        out.push({ label: e.label, color: e.color, values: [{ name: 'upper', value: pick('upper') }, { name: 'mid', value: pick('mid') }, { name: 'lower', value: pick('lower') }] });
      } else {
        const b = bars[i];
        out.push({ label: e.label, color: C.ink300, values: [{ value: b ? b.volume : undefined }] });
      }
    }
    return out;
  }

  /** Slowest of the last 40 worker steps (ms), or null before any. */
  slowestRecentMs(): number | null {
    return this.recentMs.length ? Math.max(...this.recentMs) : null;
  }

  hasVolumeData(): boolean {
    return this.bars().some((b) => b.volume !== null);
  }

  // ------------------------------------------------------------------ internals
  private postSpecs() {
    const specs: ComputeSpec[] = [];
    for (const e of this.entries.values()) if (e.kind !== 'volume') specs.push(e.compute);
    this.port.post({ type: 'specs', specs });
  }

  private onResult(r: IndicatorResult) {
    if (r.epoch !== this.epoch) return; // computed for bars that have since been replaced
    const e = this.entries.get(r.key);
    if (!e || e.kind === 'volume') return;
    const target = e.values as unknown[];
    const vals = r.data.values as readonly unknown[];
    for (let j = 0; j < vals.length; j++) target[r.from + j] = vals[j];
    e.dirtyFrom = Math.min(e.dirtyFrom, r.from);
    e.dirtyTo = Math.max(e.dirtyTo, r.from + vals.length);
    this.recentMs.push(r.ms);
    if (this.recentMs.length > 40) this.recentMs.shift();
    this.requestFrame();
  }

  /** Hands the whole line to the chart: it keeps points by time, so this is a plain replace (no index bookkeeping). */
  private paintComputed(e: LineEntry | BandEntry) {
    const bars = this.bars();
    const n = Math.min(bars.length, e.values.length);
    e.dirtyFrom = Infinity;
    e.dirtyTo = 0;
    e.needsFull = false;
    if (e.kind === 'line') {
      this.sink.setLine(e.lineId, this.points(bars, n, (i) => e.values[i]), { pane: e.pane === 'rsi' ? 'rsi' : 'main', color: e.color, width: e.width, priceLabel: !e.rule });
    } else {
      const style = { color: withAlpha(e.color, 0.85), width: 1 };
      this.sink.setLine(`${e.key}:u`, this.points(bars, n, (i) => e.values[i]?.upper), style);
      this.sink.setLine(`${e.key}:m`, this.points(bars, n, (i) => e.values[i]?.mid), { ...style, color: withAlpha(e.color, 0.6), style: 'dashed' });
      this.sink.setLine(`${e.key}:l`, this.points(bars, n, (i) => e.values[i]?.lower), style);
      e.fill.setData(this.bandNumbers(e, n));
    }
  }

  private points(bars: Bar[], n: number, at: (i: number) => Slot<string>): Array<{ time: number; value: number }> {
    const out: Array<{ time: number; value: number }> = [];
    for (let i = 0; i < n; i++) {
      const v = at(i);
      if (v !== null && v !== undefined) out.push({ time: ms(bars[i]!), value: Number(v) });
    }
    return out;
  }

  private bandNumbers(e: BandEntry, n: number) {
    const upper: Array<number | null> = new Array(n);
    const lower: Array<number | null> = new Array(n);
    for (let i = 0; i < n; i++) {
      const v = e.values[i];
      upper[i] = v ? Number(v.upper) : null;
      lower[i] = v ? Number(v.lower) : null;
    }
    return { upper, lower };
  }

  private lineEntry(key: string, label: string, color: string, compute: ComputeSpec, lineId: string, width: number, pane: 'main' | 'rsi', rule: boolean): LineEntry {
    return { kind: 'line', key, label, color, compute, lineId, width, values: [], pane, rule, needsFull: true, dirtyFrom: Infinity, dirtyTo: 0 };
  }

  private createEntry(s: IndicatorSpec): Entry {
    const color = indicatorColor(s) ?? C.ink300;
    const label = indicatorLabel(s);
    const blank = { needsFull: true, dirtyFrom: Infinity, dirtyTo: 0 };
    switch (s.kind) {
      case 'sma':
      case 'ema':
        return this.lineEntry(s.id, label, color, { key: s.id, kind: s.kind, period: s.period }, `ind:${s.id}`, 1, 'main', false);
      case 'rsi':
        return this.lineEntry(s.id, label, color, { key: s.id, kind: 'rsi', period: s.period }, `ind:${s.id}`, 1, 'rsi', false);
      case 'bbands': {
        const fill = new BandFill(withAlpha(color, 0.09));
        this.sink.attach(fill);
        return { kind: 'band', key: s.id, label, color, compute: { key: s.id, kind: 'bbands', period: s.period, k: s.k }, fill, values: [], ...blank };
      }
      case 'volume':
        return { kind: 'volume', key: s.id, label, color: C.ink300, ...blank };
    }
  }

  private clearLines(e: Entry) {
    if (e.kind === 'line') this.sink.removeLine(e.lineId);
    else if (e.kind === 'band') {
      for (const k of ['u', 'm', 'l']) this.sink.removeLine(`${e.key}:${k}`);
      e.fill.setData({ upper: [], lower: [] });
    }
  }

  private removeEntry(e: Entry) {
    this.clearLines(e);
    if (e.kind === 'band') this.sink.detach(e.fill);
  }

  /** Specs currently drawn (for the toolbar's knowledge of what is on screen). */
  current(): IndicatorSpec[] {
    return this.specs;
  }
}
