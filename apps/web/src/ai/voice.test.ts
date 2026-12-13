import { describe, expect, it } from 'vitest';
import { speakable, speechChunks } from './voice.ts';

describe('voice text', () => {
  it('reads markdown aloud without symbols and keeps decimals whole', () => {
    const md = '## Summary\n- **BTC/USD** closed at `47942.29`, below [SMA20](#f) 53728.3355.\n- RSI14: 32.95';
    expect(speakable(md)).toBe('Summary. BTC USD closed at 47942.29, below SMA20 53728.3355. RSI14: 32.95');
  });

  it('starts with a short chunk, never splits inside a number, and caps length', () => {
    const text = 'Close 47942.29 is below SMA20 53728.3355. ' + 'The window had many bars and a long description of what happened. '.repeat(40);
    const chunks = speechChunks(text);
    expect(chunks[0]).toBe('Close 47942.29 is below SMA20 53728.3355.');
    expect(chunks.every((c) => c.length <= 400)).toBe(true);
    expect(chunks.join(' ').length).toBeLessThanOrEqual(1600);
    expect(chunks.join(' ')).not.toMatch(/\d\. \d/);
  });
});
