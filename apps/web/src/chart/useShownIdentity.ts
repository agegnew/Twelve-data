import type { SeriesIdentity } from '@trace/contracts';
import { seriesIdentity, useWorkspace } from '../state/workspace.ts';

function identityKey(id: SeriesIdentity | null): string {
  return id ? `${id.seriesKey}\u0000${id.symbol}\u0000${id.interval}\u0000${id.provider}\u0000${id.currency}` : '';
}

/**
 * The identity of the series on the chart (pinned snapshot or live). Re-renders only when it changes: feed status
 * messages can arrive hundreds of times a second under the stress feed, and none of them change who the series is.
 */
export function useShownIdentity(): SeriesIdentity | null {
  useWorkspace(() => identityKey(seriesIdentity()));
  return seriesIdentity();
}
