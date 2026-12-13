// Reads a freehand stroke the way a person means it: a loop around something, an arrow, a straight line, or a path.
// Works in screen pixels (what the person saw while drawing), so the price/time scales do not distort the shape.

export type StrokeForm = 'loop' | 'arrow' | 'line' | 'path';
export type Dir = 'up' | 'down' | 'right' | 'left';
export interface StrokeRead {
  form: StrokeForm;
  /** Index of the arrow's tip (the point farthest from the start); the last point otherwise. */
  tip: number;
  /** A few indexes that keep the stroke's shape (start, turns, end). */
  keys: number[];
  /** Screen direction from the start to the tip. */
  dir: Dir;
}

type P = readonly [number, number];
const dist = (a: P, b: P) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Distance from p to the segment a–b. */
function segDist(p: P, a: P, b: P): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (!len2) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

function pathLength(pts: readonly P[], from = 0, to = pts.length - 1): number {
  let L = 0;
  for (let i = from + 1; i <= to; i++) L += dist(pts[i - 1]!, pts[i]!);
  return L;
}

function maxDeviation(pts: readonly P[], from: number, to: number): { d: number; at: number } {
  let d = 0;
  let at = from;
  for (let i = from + 1; i < to; i++) {
    const e = segDist(pts[i]!, pts[from]!, pts[to]!);
    if (e > d) {
      d = e;
      at = i;
    }
  }
  return { d, at };
}

/** Douglas–Peucker: the indexes that keep the shape within eps pixels, at most `max` of them. */
export function keyPoints(pts: readonly P[], eps: number, max = 6): number[] {
  if (pts.length <= 2) return pts.map((_, i) => i);
  const keep = new Set([0, pts.length - 1]);
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const { d, at } = maxDeviation(pts, a, b);
    if (d > eps && at > a && at < b) {
      keep.add(at);
      stack.push([a, at], [at, b]);
    }
  }
  let out = [...keep].sort((x, y) => x - y);
  // Too many turns: keep the ones that deviate most from their neighbours' chord.
  while (out.length > max) {
    let worst = 1;
    let least = Infinity;
    for (let k = 1; k < out.length - 1; k++) {
      const e = segDist(pts[out[k]!]!, pts[out[k - 1]!]!, pts[out[k + 1]!]!);
      if (e < least) {
        least = e;
        worst = k;
      }
    }
    out = out.filter((_, k) => k !== worst);
  }
  return out;
}

export function direction(a: P, b: P): Dir {
  const dx = b[0] - a[0];
  const dy = a[1] - b[1]; // screen y grows downward
  // Mostly sideways only when the climb is under ~20°.
  if (Math.abs(dy) < Math.abs(dx) * 0.36) return dx >= 0 ? 'right' : 'left';
  return dy > 0 ? 'up' : 'down';
}

/** Sum of signed turning angles along the stroke (radians). A full circle turns about ±2π. */
function turning(pts: readonly P[]): number {
  let sum = 0;
  let prev: number | null = null;
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1]!;
    const [x1, y1] = pts[i]!;
    if (x0 === x1 && y0 === y1) continue;
    const a = Math.atan2(y1 - y0, x1 - x0);
    if (prev !== null) {
      let d = a - prev;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      sum += d;
    }
    prev = a;
  }
  return sum;
}

export function classifyStroke(pts: readonly P[]): StrokeRead {
  const n = pts.length;
  const last = n - 1;
  const first = pts[0] ?? [0, 0];
  const end = pts[last] ?? first;
  const fallback: StrokeRead = { form: 'line', tip: last, keys: n > 1 ? [0, last] : [0], dir: direction(first, end) };
  if (n < 3) return fallback;

  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys), 1);
  const L = pathLength(pts);
  const chord = dist(first, end);
  const keys = keyPoints(pts, Math.max(4, size * 0.07));

  // A loop: the pen comes back near where it started after going around, or turns through most of a circle.
  const turn = Math.abs(turning(pts));
  if ((chord < size * 0.35 && L > size * 1.8) || (turn > 4.4 && chord < size * 0.6)) return { form: 'loop', tip: last, keys, dir: direction(first, end) };

  // An arrow in one stroke: a fairly straight shaft to the farthest point, then a short hook back (the head).
  let tip = 0;
  for (let i = 1; i < n; i++) if (dist(first, pts[i]!) > dist(first, pts[tip]!)) tip = i;
  const shaft = dist(first, pts[tip]!);
  if (tip < last && shaft > 24) {
    const tail = pathLength(pts, tip, last);
    const straight = maxDeviation(pts, 0, tip).d < shaft * 0.2;
    if (straight && tail > L * 0.06 && tail < L * 0.55 && tail < shaft * 0.8) return { form: 'arrow', tip, keys: [0, tip], dir: direction(first, pts[tip]!) };
  }

  // A straight line: nothing strays far from the chord.
  if (chord > 16 && maxDeviation(pts, 0, last).d < Math.max(5, chord * 0.09)) return { form: 'line', tip: last, keys: [0, last], dir: direction(first, end) };

  return { form: 'path', tip: last, keys, dir: direction(first, end) };
}

/**
 * A short "V" drawn at the end of an earlier stroke is that stroke's arrowhead. Returns true when `head` (pixels)
 * is small next to the shaft and touches the shaft's end.
 */
export function isArrowHead(head: readonly P[], shaft: readonly P[]): boolean {
  if (head.length < 3 || shaft.length < 2) return false;
  const tipEnd = shaft[shaft.length - 1]!;
  const xs = head.map((p) => p[0]);
  const ys = head.map((p) => p[1]);
  const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
  const shaftLen = dist(shaft[0]!, tipEnd);
  if (size > Math.max(60, shaftLen * 0.5)) return false;
  const reach = Math.max(14, size * 0.45);
  return head.some((p) => dist(p, tipEnd) <= reach);
}
