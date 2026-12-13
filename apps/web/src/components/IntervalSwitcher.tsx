import type { InstrumentsResponse, SeriesIdentity } from '@trace/contracts';
import { ApiFailure } from '../api.ts';
import { INTERVALS, type IntervalDef } from '../format.ts';
import { activeStore, selectSeries, useWorkspace, type Pinned } from '../state/workspace.ts';

type InstrumentItem = InstrumentsResponse['items'][number];

/**
 * Reads optional availability hints the market service may attach to an instrument or series option
 * (e.g. `available: false` with a provider reason). Absent hints mean available.
 */
export function readAvailability(...sources: unknown[]): { available: boolean; reason: string | null } {
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const o = source as Record<string, unknown>;
    const nested = o.availability;
    if (nested && typeof nested === 'object') {
      const inner = readAvailability(nested);
      if (!inner.available) return inner;
    }
    const status = typeof o.status === 'string' ? o.status : typeof nested === 'string' ? nested : null;
    if (o.available === false || o.isAvailable === false || status === 'unavailable' || status === 'restricted') {
      const reason = [o.unavailableReason, o.reason, o.availabilityReason, o.message].find((r): r is string => typeof r === 'string' && r.length > 0);
      return { available: false, reason: reason ?? null };
    }
  }
  return { available: true, reason: null };
}

/** Identity of the series on screen: the pinned snapshot's, else the selected live series. */
export function currentIdentity(st: { instruments: InstrumentItem[]; seriesKey: string | null; pinned: Pinned | null }): SeriesIdentity | null {
  if (st.pinned) return st.pinned.snapshot.series;
  if (!st.seriesKey) return null;
  for (const item of st.instruments) for (const o of item.seriesOptions) if (o.seriesKey === st.seriesKey) return o;
  return activeStore()?.identity ?? null;
}

export interface IntervalChoice {
  def: IntervalDef;
  option: SeriesIdentity | null;
  available: boolean;
  /** Why the interval cannot be picked; null when it can. */
  reason: string | null;
  current: boolean;
}

/** The five switcher slots for the symbol on screen, each mapped to a concrete series the server offers. */
export function intervalChoices(instruments: InstrumentItem[], identity: SeriesIdentity | null): IntervalChoice[] {
  if (!identity) return INTERVALS.map((def) => ({ def, option: null, available: false, reason: 'Loading instruments', current: false }));
  const pairs = instruments.flatMap((item) =>
    item.symbol === identity.symbol ? item.seriesOptions.filter((o) => o.provider === identity.provider).map((o) => ({ item, o })) : [],
  );
  return INTERVALS.map((def) => {
    const names: readonly string[] = def.names;
    const current = names.includes(identity.interval);
    const hit = pairs.find((p) => names.includes(p.o.interval));
    if (!hit) return { def, option: null, available: false, reason: `${def.bars} are not offered for ${identity.symbol} in this demo`, current };
    const a = readAvailability(hit.o, hit.item);
    return { def, option: hit.o, available: a.available, reason: a.available ? null : (a.reason ?? `Not available for ${identity.symbol} with this data key`), current };
  });
}

/** Switches the workspace to another series; failures become a visible notice instead of an unhandled rejection. */
export async function changeSeries(seriesKey: string, what: string): Promise<void> {
  try {
    await selectSeries(seriesKey);
  } catch (err) {
    const why = err instanceof ApiFailure && err.status ? err.message : 'the server could not be reached';
    useWorkspace.setState({ notice: { tone: 'error', text: `Could not switch to ${what}: ${why}` } });
  }
}

/**
 * Identity of the series the person last chose: a switch in progress counts as chosen, so a second key press is
 * judged against it (pressing the same interval twice does nothing; another interval replaces the choice).
 */
export function intendedIdentity(st: { instruments: InstrumentItem[]; seriesKey: string | null; pinned: Pinned | null; switchingTo: string | null }): SeriesIdentity | null {
  return st.switchingTo ? currentIdentity({ instruments: st.instruments, seriesKey: st.switchingTo, pinned: null }) : currentIdentity(st);
}

/** Hotkey entry point (1–5). Does nothing for an interval that is already chosen, not offered or unavailable. */
export function switchInterval(label: IntervalDef['label']): void {
  const st = useWorkspace.getState();
  const choice = intervalChoices(st.instruments, intendedIdentity(st)).find((c) => c.def.label === label);
  if (!choice?.option || !choice.available || choice.current) return;
  void changeSeries(choice.option.seriesKey, `${choice.option.symbol} ${choice.def.label}`);
}

export function IntervalSwitcher() {
  const instruments = useWorkspace((s) => s.instruments);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const pinned = useWorkspace((s) => s.pinned);
  const switchingTo = useWorkspace((s) => s.switchingTo);
  const identity = currentIdentity({ instruments, seriesKey, pinned });
  const choices = intervalChoices(instruments, identity);
  const pendingKey = switchingTo && switchingTo !== seriesKey ? switchingTo : null;

  // Clicks follow the same rule as the 1–5 keys: the latest choice wins, even while an earlier one is saving.
  const pick = (c: IntervalChoice) => {
    if (!c.option || !c.available) return;
    switchInterval(c.def.label);
  };

  return (
    <div role="group" aria-label="Interval" aria-busy={pendingKey !== null} className="seg shrink-0">
      {choices.map((c) => {
        const disabled = !c.available;
        const pending = pendingKey !== null && c.option?.seriesKey === pendingKey;
        return (
          <button
            key={c.def.label}
            type="button"
            aria-pressed={c.current}
            aria-disabled={disabled || undefined}
            aria-keyshortcuts={c.def.hotkey}
            aria-label={disabled ? `${c.def.label}: ${c.reason}` : c.def.bars}
            title={disabled ? (c.reason ?? undefined) : `${c.def.bars} · key ${c.def.hotkey}`}
            onClick={() => pick(c)}
            className={`num h-8 min-w-10 rounded-[0.6rem] px-2.5 text-[13px] font-medium transition-colors ${
              c.current
                ? 'seg-on'
                : disabled
                  ? 'cursor-not-allowed text-ink-400/45'
                  : 'text-ink-300 hover:bg-ink-800 hover:text-ink-100'
            } ${pending ? 'animate-pulse' : ''}`}
          >
            {c.def.label}
          </button>
        );
      })}
    </div>
  );
}
