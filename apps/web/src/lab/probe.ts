// Leak probe for the lab page: counts live event listeners, pending animation frames, timers, observed elements and
// canvases by wrapping the browser APIs themselves, independently of the chart's own debug() counters. The lab reads
// it right before createChart() and right after destroy(): the difference must be zero.
// Lab-only instrumentation; Trace and the library never install it.

interface Rec {
  target: EventTarget;
  type: string;
  fn: unknown;
  capture: boolean;
}

const listeners = new Set<Rec>();
const rafs = new Set<number>();
const intervals = new Set<number>();
const timeouts = new Set<number>();
let observed = 0;
let installed = false;

export interface ProbeCounts {
  listeners: number;
  frames: number;
  timers: number;
  observers: number;
  canvases: number;
}

export function installProbe(): void {
  if (installed) return;
  installed = true;
  const P = EventTarget.prototype;
  const add = P.addEventListener;
  const remove = P.removeEventListener;
  const find = (t: EventTarget, type: string, fn: unknown, capture: boolean) => [...listeners].find((r) => r.target === t && r.type === type && r.fn === fn && r.capture === capture);
  P.addEventListener = function (this: EventTarget, type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    const signal = typeof opts === 'object' ? opts.signal : undefined;
    if (fn && !signal?.aborted && !find(this, type, fn, capture)) {
      const rec: Rec = { target: this, type, fn, capture };
      listeners.add(rec);
      if (signal) add.call(signal, 'abort', () => listeners.delete(rec), { once: true });
    }
    return add.call(this, type, fn, opts);
  };
  P.removeEventListener = function (this: EventTarget, type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) {
    const capture = typeof opts === 'boolean' ? opts : !!opts?.capture;
    const rec = find(this, type, fn, capture);
    if (rec) listeners.delete(rec);
    return remove.call(this, type, fn, opts);
  };

  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => {
    const id = raf((t) => {
      rafs.delete(id);
      cb(t);
    });
    rafs.add(id);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    rafs.delete(id);
    caf(id);
  };

  const si = window.setInterval.bind(window);
  const ci = window.clearInterval.bind(window);
  const st = window.setTimeout.bind(window);
  const ct = window.clearTimeout.bind(window);
  (window as { setInterval: unknown }).setInterval = (fn: TimerHandler, ms?: number, ...a: unknown[]) => {
    const id = si(fn, ms, ...a);
    intervals.add(id);
    return id;
  };
  (window as { clearInterval: unknown }).clearInterval = (id?: number) => {
    if (id !== undefined) intervals.delete(id);
    ci(id);
  };
  (window as { setTimeout: unknown }).setTimeout = (fn: TimerHandler, ms?: number, ...a: unknown[]) => {
    const id: number = st(() => {
      timeouts.delete(id);
      if (typeof fn === 'function') (fn as (...x: unknown[]) => void)(...a);
    }, ms);
    timeouts.add(id);
    return id;
  };
  (window as { clearTimeout: unknown }).clearTimeout = (id?: number) => {
    if (id !== undefined) timeouts.delete(id);
    ct(id);
  };

  const RO = window.ResizeObserver;
  window.ResizeObserver = class extends RO {
    private els = new Set<Element>();
    override observe(el: Element, o?: ResizeObserverOptions) {
      if (!this.els.has(el)) {
        this.els.add(el);
        observed++;
      }
      super.observe(el, o);
    }
    override unobserve(el: Element) {
      if (this.els.delete(el)) observed--;
      super.unobserve(el);
    }
    override disconnect() {
      observed -= this.els.size;
      this.els.clear();
      super.disconnect();
    }
  };
}

export function probe(): ProbeCounts {
  return { listeners: listeners.size, frames: rafs.size, timers: intervals.size + timeouts.size, observers: observed, canvases: document.querySelectorAll('canvas').length };
}
