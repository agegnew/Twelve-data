import type { FeedStatusPayload } from '@trace/contracts';
import { describe, expect, it } from 'vitest';
import { emptyChartMessage } from './chartMessages.ts';

const status = (transport: FeedStatusPayload['transport'], detail: string | null): FeedStatusPayload => ({ transport, source: 'twelve_data', lastObservationAt: null, detail });

describe('empty chart message', () => {
  it('shows the server reason instead of "Loading" when the key refuses the series', () => {
    expect(emptyChartMessage('ready', 'open', status('degraded', 'Not available with this Twelve Data key: symbol requires a paid plan'))).toEqual({
      title: 'No bars to show',
      detail: 'Not available with this Twelve Data key: symbol requires a paid plan. Try another interval or instrument.',
    });
  });

  it('shows a credit wait the same way, without a doubled full stop', () => {
    expect(emptyChartMessage('ready', 'open', status('degraded', 'Waiting for Twelve Data credits until 10:01 UTC.'))?.detail).toBe(
      'Waiting for Twelve Data credits until 10:01 UTC. Try another interval or instrument.',
    );
  });

  it('has a plain fallback when the server gives no detail', () => {
    expect(emptyChartMessage('ready', 'open', status('closed', null))?.detail).toBe('The market feed is closed. Try another interval or instrument.');
  });

  it('keeps "Loading" while history is on its way, and says when the connection is being restored', () => {
    expect(emptyChartMessage('ready', 'open', status('connecting', 'Loading history from Twelve Data'))).toEqual({ title: 'Loading market history…', detail: null });
    expect(emptyChartMessage('ready', 'open', null)).toEqual({ title: 'Loading market history…', detail: null });
    expect(emptyChartMessage('starting', 'connecting', status('degraded', 'x'))).toEqual({ title: 'Loading market history…', detail: null });
    expect(emptyChartMessage('ready', 'reconnecting', status('live', null))).toEqual({ title: 'Reconnecting to Trace…', detail: null });
  });

  it('says nothing when boot failed (the banner explains it)', () => {
    expect(emptyChartMessage('error', 'closed', null)).toBeNull();
  });
});
