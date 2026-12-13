// Plain-language text for the chart area. No React and no chart library here: unit tests import it directly.
import type { FeedStatusPayload } from '@trace/contracts';
import type { StreamState } from '../state/streamClient.ts';

/**
 * What the empty chart area says. While the feed for the series is degraded or closed (e.g. the data key refuses it,
 * or the server waits for provider credits), the server's reason is shown instead of an endless "Loading".
 */
export function emptyChartMessage(
  boot: 'starting' | 'ready' | 'error',
  streamState: StreamState,
  status: FeedStatusPayload | null,
): { title: string; detail: string | null } | null {
  if (boot === 'error') return null;
  if (boot === 'ready' && streamState === 'reconnecting') return { title: 'Reconnecting to Trace…', detail: null };
  if (boot === 'ready' && status && (status.transport === 'degraded' || status.transport === 'closed')) {
    const reason = status.detail ?? (status.transport === 'closed' ? 'The market feed is closed.' : 'The market feed is degraded.');
    return { title: 'No bars to show', detail: `${reason.replace(/\.$/, '')}. Try another interval or instrument.` };
  }
  return { title: 'Loading market history…', detail: null };
}
