// Input: turns DOM pointer, wheel and keyboard events into chart commands (pan, zoom, hover, select…). It knows
// nothing about candles or scales; it asks the host which region a point is in and calls the host's commands.
// Pointer Events cover mouse, pen and touch with one code path:
//
//   mouse drag      pan (and move the price range once it was stretched)      Shift+drag   range inspector
//   wheel           zoom at the pointer; horizontal wheel / Shift+wheel pans
//   price axis      drag to stretch, double-click to auto-fit                  time axis    drag to zoom
//   touch           one finger pans (with momentum), two fingers pinch-zoom, long-press shows the crosshair
//   keyboard        ← → pan, + − zoom, End latest, Home fit, Esc clear
//
// Every listener is registered with one AbortSignal, and the momentum animation and long-press timer are cancelled
// in destroy(), so nothing outlives the chart.

export type Region = 'plot' | 'priceAxis' | 'timeAxis' | 'none';

export interface InteractionOptions {
  pan: boolean;
  zoom: boolean;
  crosshair: boolean;
  /** Shift+drag (or the select mode) measures a range. */
  select: boolean;
  /** Momentum after a fling. */
  kinetic: boolean;
  keyboard: boolean;
  /** Drag selects instead of panning (a toolbar "measure" mode, handy on touch). */
  selectMode: boolean;
}

export const DEFAULT_INTERACTION: InteractionOptions = { pan: true, zoom: true, crosshair: true, select: true, kinetic: true, keyboard: true, selectMode: false };

export interface InputHost {
  region(x: number, y: number): Region;
  hover(p: { x: number; y: number } | null): void;
  pan(dx: number, dy: number, y: number): void;
  zoom(factor: number, x: number): void;
  stretchPrice(factor: number, y: number): void;
  resetPrice(y: number): void;
  reset(): void;
  selectStart(x: number): void;
  selectMove(x: number): void;
  selectEnd(): void;
  selectClear(): void;
  click(x: number, y: number): void;
  key(action: 'left' | 'right' | 'zoomIn' | 'zoomOut' | 'latest' | 'fit' | 'escape'): void;
  /** Counts for the leak check. */
  counters: { listeners: number; frames: number; timers: number };
}

interface Ptr {
  id: number;
  x: number;
  y: number;
  type: string;
}

type Mode = 'none' | 'pan' | 'select' | 'priceDrag' | 'timeDrag' | 'pinch' | 'crosshair';

export interface InputHandle {
  set(o: Partial<InteractionOptions>): void;
  get(): InteractionOptions;
  destroy(): void;
}

export function attachInput(el: HTMLElement, host: InputHost, initial: Partial<InteractionOptions> = {}): InputHandle {
  const win = el.ownerDocument.defaultView!;
  const ac = new AbortController();
  const opts: InteractionOptions = { ...DEFAULT_INTERACTION, ...initial };
  const ptrs = new Map<number, Ptr>();
  let mode: Mode = 'none';
  let start = { x: 0, y: 0, t: 0, moved: false };
  let last = { x: 0, y: 0 };
  let pinch = { dist: 0, mid: 0 };
  let samples: Array<{ t: number; x: number }> = [];
  let momentum = 0;
  let longPress: ReturnType<typeof setTimeout> | 0 = 0;
  let stickyCrosshair = false;

  const listen = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, o: AddEventListenerOptions = {}) => {
    el.addEventListener(type, fn as EventListener, { ...o, signal: ac.signal });
    host.counters.listeners++;
  };
  const local = (e: { clientX: number; clientY: number }) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const stopMomentum = () => {
    if (momentum) {
      win.cancelAnimationFrame(momentum);
      momentum = 0;
      host.counters.frames--;
    }
  };
  const clearLongPress = () => {
    if (longPress) {
      clearTimeout(longPress);
      longPress = 0;
      host.counters.timers--;
    }
  };
  const cursor = (c: string) => {
    if (el.style.cursor !== c) el.style.cursor = c;
  };
  const cursorFor = (r: Region) => (r === 'priceAxis' ? 'ns-resize' : r === 'timeAxis' ? 'ew-resize' : r === 'plot' ? (opts.crosshair ? 'crosshair' : 'default') : 'default');

  const startMomentum = () => {
    if (!opts.kinetic || !opts.pan) return;
    const now = performance.now();
    const recent = samples.filter((s) => now - s.t < 100);
    if (recent.length < 2) return;
    const a = recent[0]!;
    const b = recent[recent.length - 1]!;
    let v = (b.x - a.x) / Math.max(1, b.t - a.t); // px per ms
    if (Math.abs(v) < 0.25) return;
    let prev = now;
    const step = (t: number) => {
      const dt = Math.min(48, t - prev);
      prev = t;
      host.pan(v * dt, 0, 0);
      v *= Math.pow(0.94, dt / 16);
      if (Math.abs(v) < 0.02) {
        momentum = 0;
        host.counters.frames--;
        return;
      }
      momentum = win.requestAnimationFrame(step);
    };
    momentum = win.requestAnimationFrame(step);
    host.counters.frames++;
  };

  listen('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stopMomentum();
    el.focus({ preventScroll: true });
    const p = local(e);
    ptrs.set(e.pointerId, { id: e.pointerId, ...p, type: e.pointerType });
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already gone */
    }
    if (ptrs.size === 2 && opts.zoom) {
      // Second finger: pinch. Whatever one-finger gesture was running ends here.
      clearLongPress();
      if (mode === 'select') host.selectEnd();
      const [a, b] = [...ptrs.values()];
      pinch = { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y), mid: (a!.x + b!.x) / 2 };
      mode = 'pinch';
      return;
    }
    if (ptrs.size > 1) return;
    start = { x: p.x, y: p.y, t: performance.now(), moved: false };
    last = p;
    samples = [{ t: start.t, x: p.x }];
    const region = host.region(p.x, p.y);
    if (region === 'priceAxis') mode = opts.zoom ? 'priceDrag' : 'none';
    else if (region === 'timeAxis') mode = opts.zoom ? 'timeDrag' : 'none';
    else if (region === 'plot') {
      if (opts.select && (e.shiftKey || opts.selectMode)) {
        mode = 'select';
        host.selectStart(p.x);
      } else if (e.pointerType === 'mouse') mode = opts.pan ? 'pan' : 'none';
      else {
        mode = opts.pan ? 'pan' : 'none';
        // Touch: hold still to read values instead of panning.
        if (opts.crosshair) {
          longPress = setTimeout(() => {
            longPress = 0;
            host.counters.timers--;
            if (!start.moved && ptrs.size === 1) {
              mode = 'crosshair';
              stickyCrosshair = true;
              host.hover(last);
            }
          }, 380);
          host.counters.timers++;
        }
      }
    } else mode = 'none';
    if (mode === 'pan' && e.pointerType === 'mouse') cursor('grabbing');
  });

  listen('pointermove', (e) => {
    const p = local(e);
    const tracked = ptrs.get(e.pointerId);
    if (!tracked) {
      // Plain mouse hover.
      if (e.pointerType === 'mouse' && ptrs.size === 0) {
        const r = host.region(p.x, p.y);
        cursor(cursorFor(r));
        if (opts.crosshair) host.hover(r === 'plot' ? p : null);
      }
      return;
    }
    tracked.x = p.x;
    tracked.y = p.y;
    if (mode === 'pinch') {
      const [a, b] = [...ptrs.values()];
      if (!a || !b) return;
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = (a.x + b.x) / 2;
      if (pinch.dist > 10 && dist > 10) host.zoom(dist / pinch.dist, mid);
      if (opts.pan) host.pan(mid - pinch.mid, 0, 0);
      pinch = { dist, mid };
      return;
    }
    const dx = p.x - last.x;
    const dy = p.y - last.y;
    if (!start.moved && Math.hypot(p.x - start.x, p.y - start.y) > (e.pointerType === 'mouse' ? 3 : 8)) {
      start.moved = true;
      clearLongPress();
      if (mode === 'pan' && stickyCrosshair) {
        stickyCrosshair = false;
        host.hover(null);
      }
    }
    last = p;
    switch (mode) {
      case 'pan':
        if (!start.moved) return;
        host.pan(dx, dy, start.y);
        samples.push({ t: performance.now(), x: p.x });
        if (samples.length > 8) samples.shift();
        if (e.pointerType === 'mouse' && opts.crosshair) host.hover(p);
        break;
      case 'select':
        host.selectMove(p.x);
        if (opts.crosshair) host.hover(p);
        break;
      case 'priceDrag':
        host.stretchPrice(Math.exp(-dy * 0.006), start.y);
        break;
      case 'timeDrag':
        host.zoom(Math.exp(dx * 0.008), Number.NaN);
        break;
      case 'crosshair':
        host.hover(p);
        break;
      case 'none':
        if (e.pointerType === 'mouse' && opts.crosshair) host.hover(host.region(p.x, p.y) === 'plot' ? p : null);
        break;
    }
  });

  const end = (e: PointerEvent, cancelled: boolean) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    clearLongPress();
    if (mode === 'pinch') {
      // One finger left: don't turn the rest of the pinch into a pan jump.
      if (ptrs.size === 0) mode = 'none';
      else {
        const rest = [...ptrs.values()][0]!;
        last = { x: rest.x, y: rest.y };
        start = { x: rest.x, y: rest.y, t: performance.now(), moved: true };
        samples = [];
        mode = opts.pan ? 'pan' : 'none';
      }
      return;
    }
    if (ptrs.size) return;
    const p = local(e);
    const wasTap = !start.moved && performance.now() - start.t < 500;
    if (mode === 'select') {
      if (wasTap) host.selectClear();
      else host.selectEnd();
    } else if (mode === 'pan' && !cancelled) {
      if (wasTap) {
        if (e.pointerType !== 'mouse' && stickyCrosshair) {
          stickyCrosshair = false;
          host.hover(null);
        } else host.click(p.x, p.y);
      } else startMomentum();
    } else if (mode === 'crosshair') {
      // Keep the crosshair after a long-press so the values can be read; the next tap clears it.
    } else if (wasTap && (mode === 'none' || mode === 'priceDrag' || mode === 'timeDrag') && !cancelled) host.click(p.x, p.y);
    if (e.pointerType === 'mouse') cursor(cursorFor(host.region(p.x, p.y)));
    mode = 'none';
  };
  listen('pointerup', (e) => end(e, false));
  listen('pointercancel', (e) => end(e, true));
  listen('lostpointercapture', (e) => end(e, true));
  listen('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && !ptrs.size) host.hover(null);
  });

  listen(
    'wheel',
    (e) => {
      if (!opts.zoom && !opts.pan) return;
      e.preventDefault();
      stopMomentum();
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      const dx = e.deltaX * scale;
      const dy = e.deltaY * scale;
      const p = local(e);
      const region = host.region(p.x, p.y);
      if (region === 'priceAxis') {
        if (opts.zoom) host.stretchPrice(Math.exp(-dy * 0.002), p.y);
        return;
      }
      if (opts.pan && (Math.abs(dx) > Math.abs(dy) || e.shiftKey)) {
        host.pan(-(Math.abs(dx) > Math.abs(dy) ? dx : dy), 0, p.y);
        return;
      }
      // ctrlKey is a trackpad pinch: small deltas, so a stronger factor.
      if (opts.zoom) host.zoom(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), p.x);
    },
    { passive: false },
  );

  listen('dblclick', (e) => {
    const p = local(e);
    const r = host.region(p.x, p.y);
    if (r === 'priceAxis') host.resetPrice(p.y);
    else if (r === 'plot' || r === 'timeAxis') host.reset();
  });

  listen('contextmenu', (e) => {
    if (mode !== 'none' || stickyCrosshair) e.preventDefault();
  });

  listen('keydown', (e) => {
    if (!opts.keyboard || e.altKey || e.metaKey || e.ctrlKey) return;
    const map: Record<string, Parameters<InputHost['key']>[0]> = { ArrowLeft: 'left', ArrowRight: 'right', '+': 'zoomIn', '=': 'zoomIn', '-': 'zoomOut', _: 'zoomOut', End: 'latest', Home: 'fit', Escape: 'escape' };
    const a = map[e.key];
    if (!a) return;
    e.preventDefault();
    host.key(a);
  });

  return {
    set(o) {
      Object.assign(opts, o);
      if (!opts.crosshair) host.hover(null);
    },
    get: () => ({ ...opts }),
    destroy() {
      stopMomentum();
      clearLongPress();
      ac.abort();
      host.counters.listeners = 0;
      ptrs.clear();
    },
  };
}
