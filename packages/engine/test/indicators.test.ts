import { describe, expect, it } from 'vitest';
import { bollingerSeries, emaSeries, rsiSeries } from '../src/index.ts';

describe('emaSeries: seed = SMA of the first N closes, alpha = 2/(N+1)', () => {
  it('N=3 (alpha 0.5): closes 1,2,3,4,5', () => {
    // seed at index 2: (1+2+3)/3 = 2
    // index 3: 2 + 0.5·(4−2) = 3
    // index 4: 3 + 0.5·(5−3) = 4
    expect(emaSeries(['1', '2', '3', '4', '5'], 3)).toEqual([null, null, '2', '3', '4']);
  });

  it('N=4 (alpha 0.4): closes 10,11,12,13,9', () => {
    // seed at index 3: (10+11+12+13)/4 = 46/4 = 11.5
    // index 4: 11.5 + 0.4·(9−11.5) = 11.5 − 1 = 10.5
    expect(emaSeries(['10', '11', '12', '13', '9'], 4)).toEqual([null, null, null, '11.5', '10.5']);
  });

  it('N=9 uses alpha 2/10 = 0.2 (not 1/N or 2/N)', () => {
    // seed at index 8: (1+…+9)/9 = 45/9 = 5
    // index 9: 5 + 0.2·(19−5) = 5 + 2.8 = 7.8   (alpha 1/9 would give 6.555…, alpha 2/9 would give 8.111…)
    const out = emaSeries(['1', '2', '3', '4', '5', '6', '7', '8', '9', '19'], 9);
    expect(out.slice(0, 8)).toEqual(Array(8).fill(null));
    expect(out[8]).toBe('5');
    expect(out[9]).toBe('7.8');
  });

  it('an invalid price restarts the seed instead of carrying a guess', () => {
    // N=3: index 2 = (1+2+3)/3 = 2; "x" resets; new seed over 4,6,8 = 18/3 = 6 at index 6;
    // index 7: 6 + 0.5·(10−6) = 8
    expect(emaSeries(['1', '2', '3', 'x', '4', '6', '8', '10'], 3)).toEqual([null, null, '2', null, null, null, '6', '8']);
  });

  it('too few closes or an invalid period gives only nulls', () => {
    expect(emaSeries(['1', '2'], 3)).toEqual([null, null]);
    expect(emaSeries(['1', '2', '3'], 0)).toEqual([null, null, null]);
    expect(emaSeries(['1', '2', '3'], 1.5)).toEqual([null, null, null]);
  });
});

describe('rsiSeries: Wilder smoothing, RSI = 100·avgGain/(avgGain+avgLoss)', () => {
  it('N=2: closes 10,13,12,14,12.5', () => {
    // changes: +3, −1, +2, −1.5
    // index 2 (first N changes): avgGain = (3+0)/2 = 1.5, avgLoss = (0+1)/2 = 0.5 → 100·1.5/2 = 75
    // index 3: avgGain = (1.5·1 + 2)/2 = 1.75, avgLoss = (0.5·1 + 0)/2 = 0.25 → 100·1.75/2 = 87.5
    //          (a plain 2-change average would give gain 1, loss 0.5 → 66.67, so this proves Wilder smoothing)
    // index 4: avgGain = (1.75 + 0)/2 = 0.875, avgLoss = (0.25 + 1.5)/2 = 0.875 → 50
    expect(rsiSeries(['10', '13', '12', '14', '12.5'], 2)).toEqual([null, null, '75', '87.5', '50']);
  });

  it('the first value needs N+1 closes (N changes)', () => {
    // N=4 with 4 closes: only 3 changes → nothing yet
    expect(rsiSeries(['10', '11', '12', '13'], 4)).toEqual([null, null, null, null]);
    // 5 closes: changes +1,+1,+1,−1 → avgGain 3/4 = 0.75, avgLoss 1/4 = 0.25 → 100·0.75/1 = 75
    expect(rsiSeries(['10', '11', '12', '13', '12'], 4)).toEqual([null, null, null, null, '75']);
  });

  it('a flat window is unavailable (null), never 50 or NaN; a later rise is 100', () => {
    // N=4, five equal closes: avgGain = avgLoss = 0 → null
    // sixth close +1: avgGain = (0·3 + 1)/4 = 0.25, avgLoss = 0 → 100·0.25/0.25 = 100
    expect(rsiSeries(['5', '5', '5', '5', '5'], 4)).toEqual([null, null, null, null, null]);
    expect(rsiSeries(['5', '5', '5', '5', '5', '6'], 4)).toEqual([null, null, null, null, null, '100']);
  });

  it('only losses gives exactly 0', () => {
    // N=4: changes −1 ×4 → avgGain 0, avgLoss 1 → 0
    expect(rsiSeries(['10', '9', '8', '7', '6'], 4)).toEqual([null, null, null, null, '0']);
  });

  it('an invalid price restarts the warm-up', () => {
    // after "x": 10 → 13 (+3), 13 → 12 (−1) → avgGain 1.5, avgLoss 0.5 → 75 at the last index
    expect(rsiSeries(['10', '13', 'x', '10', '13', '12'], 2)).toEqual([null, null, null, null, null, '75']);
  });
});

describe('bollingerSeries: SMA(N) ± k·population standard deviation', () => {
  it('closes 2,4,4,4,5,5,7,9 with N=8, k=2', () => {
    // mean = 40/8 = 5; squared deviations 9,1,1,1,0,0,4,16 → sum 32; population variance 32/8 = 4 → σ = 2
    // upper = 5 + 2·2 = 9, lower = 5 − 2·2 = 1   (sample σ = √(32/7) ≈ 2.138 would give upper ≈ 9.276)
    const out = bollingerSeries(['2', '4', '4', '4', '5', '5', '7', '9'], 8, '2');
    expect(out.slice(0, 7)).toEqual(Array(7).fill(null));
    expect(out[7]).toEqual({ mid: '5', upper: '9', lower: '1' });
  });

  it('N=2, k=1 over 1,3,3: σ=1 then σ=0', () => {
    // window (1,3): mean 2, deviations ±1, variance 1, σ 1 → 3 / 1
    // window (3,3): mean 3, σ 0 → bands collapse to 3
    expect(bollingerSeries(['1', '3', '3'], 2, '1')).toEqual([null, { mid: '2', upper: '3', lower: '1' }, { mid: '3', upper: '3', lower: '3' }]);
  });

  it('a decimal multiplier: N=2, k=1.5 over 10,14', () => {
    // mean 12, deviations ±2, variance 4, σ 2 → 12 ± 3
    expect(bollingerSeries(['10', '14'], 2, '1.5')[1]).toEqual({ mid: '12', upper: '15', lower: '9' });
  });

  it('invalid multiplier, invalid period or an invalid close in the window gives null', () => {
    expect(bollingerSeries(['1', '3'], 2, 'x')).toEqual([null, null]);
    expect(bollingerSeries(['1', '3'], 2, '-1')).toEqual([null, null]);
    expect(bollingerSeries(['1', '3'], 0, '2')).toEqual([null, null]);
    // windows (1,x) and (x,3) contain the invalid close; (3,5) does not: mean 4, σ 1, k 2 → 6 / 2
    expect(bollingerSeries(['1', 'x', '3', '5'], 2, '2')).toEqual([null, null, null, { mid: '4', upper: '6', lower: '2' }]);
  });
});
