import { describe, expect, it } from 'vitest';
import { classifyStroke, isArrowHead, keyPoints } from './recognize.ts';

type P = [number, number];
const circle = (cx: number, cy: number, r: number, turns = 1, n = 40): P[] =>
  Array.from({ length: n + 1 }, (_, i) => {
    const a = (i / n) * turns * 2 * Math.PI;
    return [cx + r * Math.cos(a) + (i % 3) * 0.6, cy + r * 0.7 * Math.sin(a)];
  });
const line = (a: P, b: P, n = 20): P[] => Array.from({ length: n + 1 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n]);

describe('reading freehand strokes', () => {
  it('a hand-drawn ring is a loop, even when it does not quite close', () => {
    expect(classifyStroke(circle(200, 150, 60)).form).toBe('loop');
    expect(classifyStroke(circle(200, 150, 60, 0.88)).form).toBe('loop');
  });

  it('a wobbly straight stroke is a line, and flat ones point sideways', () => {
    const wobble = line([10, 200], [300, 190]).map(([x, y], i): P => [x, y + (i % 2 ? 2 : -2)]);
    const r = classifyStroke(wobble);
    expect(r.form).toBe('line');
    expect(r.dir).toBe('right');
    expect(classifyStroke(line([10, 300], [200, 60])).dir).toBe('up');
  });

  it('a shaft with a short hook back at its end is an arrow pointing at the far end', () => {
    const shaft = line([20, 300], [220, 100]);
    const head: P[] = [[205, 118], [190, 104], [220, 100], [212, 125]];
    const r = classifyStroke([...shaft, ...head]);
    expect(r.form).toBe('arrow');
    expect(r.tip).toBe(shaft.length - 1);
    expect(r.dir).toBe('up');
  });

  it('a zigzag forecast is a path whose key points keep its turns', () => {
    const zig: P[] = [...line([0, 200], [80, 120], 10), ...line([80, 120], [140, 180], 10).slice(1), ...line([140, 180], [260, 60], 10).slice(1)];
    const r = classifyStroke(zig);
    expect(r.form).toBe('path');
    expect(r.keys.length).toBeGreaterThanOrEqual(4);
    expect(r.keys[0]).toBe(0);
    expect(r.keys.at(-1)).toBe(zig.length - 1);
  });

  it('a small V at the end of a stroke is its arrowhead; one far away is not', () => {
    const shaft = line([20, 300], [220, 100]);
    expect(isArrowHead([[200, 112], [221, 101], [208, 124]], shaft)).toBe(true);
    expect(isArrowHead([[20, 290], [30, 280], [40, 295]], shaft)).toBe(false);
  });

  it('key points are capped', () => {
    const wave: P[] = Array.from({ length: 200 }, (_, i) => [i * 3, 100 + 40 * Math.sin(i / 6)]);
    expect(keyPoints(wave, 2, 6).length).toBeLessThanOrEqual(6);
  });
});
