import type { InstrumentsResponse, SeriesIdentity } from '@trace/contracts';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { apiRequest, ApiFailure } from '../api.ts';
import { ASSET_GROUPS, assetGroup, INTERVALS, intervalLabel, providerLabel, type AssetGroup } from '../format.ts';
import { useWorkspace } from '../state/workspace.ts';
import { PALETTE_CLASS, useModalDialog } from './hotkeys.ts';
import { changeSeries, currentIdentity, readAvailability } from './IntervalSwitcher.tsx';

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_CACHE_MS = 10 * 60_000;
const MIN_SEARCH_CHARS = 2;

type InstrumentItem = InstrumentsResponse['items'][number];

interface Entry {
  id: string;
  symbol: string;
  name: string;
  detail: string;
  /** Short right-hand label: "Current", "Unavailable", "Not streamed in this demo"… */
  badge: string | null;
  badgeTone: 'current' | 'muted';
  selectable: boolean;
  /** Series to open when chosen. */
  seriesKey: string | null;
  score: number;
}

// ------------------------------------------------------------------ fuzzy matching
const squash = (s: string) => s.toLowerCase().replace(/[\s/._-]/g, '');

/** Higher is better; null means no match. Prefix beats substring beats an in-order subsequence. */
function fuzzyScore(query: string, text: string): number | null {
  const q = squash(query);
  const t = squash(text);
  if (!q) return 0;
  if (!t) return null;
  const at = t.indexOf(q);
  if (at === 0) return 100 - Math.min(20, t.length - q.length);
  if (at > 0) return 70 - Math.min(20, at);
  let from = 0;
  let score = 0;
  let streak = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, from);
    if (found < 0) return null;
    streak = found === from ? streak + 1 : 0;
    score += 1 + streak;
    from = found + 1;
  }
  return Math.min(45, score);
}

function bestScore(query: string, fields: Array<[string, number]>): number | null {
  let best: number | null = null;
  for (const [text, bonus] of fields) {
    const s = fuzzyScore(query, text);
    if (s !== null && (best === null || s + bonus > best)) best = s + bonus;
  }
  return best;
}

// ------------------------------------------------------------------ curated instruments (what the server streams)
const intervalRank = (interval: string) => {
  const i = INTERVALS.findIndex((d) => (d.names as readonly string[]).includes(interval));
  return i < 0 ? INTERVALS.length : i;
};

export function curatedEntry(item: InstrumentItem, index: number, current: SeriesIdentity | null, currentKey: string | null): Entry & { group: AssetGroup } {
  const provider = item.seriesOptions[0]?.provider ?? '';
  const group = assetGroup({ symbol: item.symbol, assetType: item.assetType, provider });
  const usable = item.seriesOptions.filter((o) => readAvailability(o, item).available).sort((a, b) => intervalRank(a.interval) - intervalRank(b.interval));
  // Optional server hints beyond the contract (the market service adds them; absent means fall back).
  const extra = item as InstrumentItem & { defaultSeriesKey?: unknown; sourceLabel?: unknown };
  // Keep the interval on screen when this instrument offers it; otherwise its default, else its shortest usable one.
  const target =
    usable.find((o) => o.interval === current?.interval) ?? usable.find((o) => o.seriesKey === extra.defaultSeriesKey) ?? usable[0] ?? null;
  const isCurrent = item.seriesOptions.some((o) => o.seriesKey === currentKey);
  const unavailable = readAvailability(item, ...item.seriesOptions);
  const intervals = item.seriesOptions
    .slice()
    .sort((a, b) => intervalRank(a.interval) - intervalRank(b.interval))
    .map((o) => intervalLabel(o.interval))
    .join(' ');
  // Names like "BTC/USD · Twelve Data" repeat the symbol; show the provider instead.
  const name = item.name.toLowerCase().startsWith(item.symbol.toLowerCase()) ? providerLabel(provider) : item.name;
  const source =
    typeof extra.sourceLabel === 'string' && extra.sourceLabel
      ? extra.sourceLabel
      : provider === 'synthetic_fixture'
        ? 'Synthetic, not market data'
        : providerLabel(provider);
  return {
    id: `palette-instrument-${index}`,
    group,
    symbol: item.symbol,
    name,
    detail: target ? `${source} · ${intervals}` : (unavailable.reason ?? 'Not available with this data key'),
    badge: isCurrent ? 'Current' : target ? null : 'Unavailable',
    badgeTone: isCurrent ? 'current' : 'muted',
    selectable: target !== null,
    seriesKey: target?.seriesKey ?? null,
    score: 0,
  };
}

// ------------------------------------------------------------------ Twelve Data search (server proxy)
interface SearchHit {
  symbol: string;
  name: string;
  detail: string;
  streamed: boolean;
  seriesKey: string | null;
  plan: string | null;
}

type Loose = Record<string, unknown>;
const obj = (v: unknown): Loose | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Loose) : null);
const str = (...vs: unknown[]): string | null => {
  for (const v of vs) if (typeof v === 'string' && v.trim()) return v.trim();
  return null;
};

/** Reads GET /api/v1/instruments/search without assuming whether it passes Twelve Data's snake_case through. */
function normalizeSearch(body: unknown): SearchHit[] {
  const root = obj(body);
  const list = [root?.items, root?.results, root?.data, body].find(Array.isArray) as unknown[] | undefined;
  const seen = new Set<string>();
  const hits: SearchHit[] = [];
  for (const raw of list ?? []) {
    const o = obj(raw);
    const symbol = str(o?.symbol);
    if (!o || !symbol) continue;
    const exchange = str(o.exchange, o.venue, o.micCode, o.mic_code);
    const key = `${symbol}|${exchange ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const firstOption = Array.isArray(o.seriesOptions) ? obj(o.seriesOptions[0]) : null;
    hits.push({
      symbol,
      name: str(o.name, o.instrumentName, o.instrument_name) ?? symbol,
      detail: [str(o.type, o.instrumentType, o.instrument_type, o.assetType), exchange, str(o.country)].filter(Boolean).join(' · '),
      streamed: o.streamed === true || o.isStreamed === true,
      seriesKey: str(o.seriesKey, firstOption?.seriesKey),
      plan: str(obj(o.access)?.plan, o.plan),
    });
  }
  return hits;
}

type SearchState =
  | { phase: 'idle' }
  | { phase: 'loading'; q: string }
  | { phase: 'done'; q: string; hits: SearchHit[] }
  | { phase: 'unavailable'; q: string; reason: string | null }
  | { phase: 'failed'; q: string };

const searchCache = new Map<string, { at: number; hits: SearchHit[] }>();
let searchUnsupported = false;

function useTwelveDataSearch(query: string): SearchState {
  const q = query.trim();
  const [state, setState] = useState<SearchState>({ phase: 'idle' });

  useEffect(() => {
    if (q.length < MIN_SEARCH_CHARS) {
      setState({ phase: 'idle' });
      return;
    }
    if (searchUnsupported) {
      setState({ phase: 'unavailable', q, reason: null });
      return;
    }
    const cached = searchCache.get(q.toLowerCase());
    if (cached && Date.now() - cached.at < SEARCH_CACHE_MS) {
      setState({ phase: 'done', q, hits: cached.hits });
      return;
    }
    setState({ phase: 'loading', q });
    const ctrl = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const body = await apiRequest<unknown>('GET', `/api/v1/instruments/search?q=${encodeURIComponent(q)}`, undefined, ctrl.signal);
        const root = obj(body);
        if (root?.status === 'unavailable') {
          setState({ phase: 'unavailable', q, reason: str(root.reason) });
          return;
        }
        const hits = normalizeSearch(body);
        searchCache.set(q.toLowerCase(), { at: Date.now(), hits });
        setState({ phase: 'done', q, hits });
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (err instanceof ApiFailure && (err.status === 404 || err.status === 422)) {
          searchUnsupported = true;
          setState({ phase: 'unavailable', q, reason: null });
        } else setState({ phase: 'failed', q });
      }
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [q]);

  return state;
}

function searchEntry(hit: SearchHit, index: number): Entry {
  const selectable = hit.streamed && hit.seriesKey !== null;
  return {
    id: `palette-search-${index}`,
    symbol: hit.symbol,
    name: hit.name,
    detail: [hit.detail, hit.plan ? `Twelve Data plan: ${hit.plan}` : null].filter(Boolean).join(' · '),
    badge: selectable ? null : 'Not streamed in this demo',
    badgeTone: 'muted',
    selectable,
    seriesKey: hit.seriesKey,
    score: 0,
  };
}

// ------------------------------------------------------------------ component
function Row({ e, active, onPick, onHover }: { e: Entry; active: boolean; onPick: (e: Entry) => void; onHover: (e: Entry) => void }) {
  return (
    <div
      id={e.id}
      role="option"
      aria-selected={active}
      aria-disabled={!e.selectable || undefined}
      onMouseMove={() => e.selectable && onHover(e)}
      // Keep focus in the search field so typing continues after a mouse click.
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={() => e.selectable && onPick(e)}
      className={`mx-2 flex items-center gap-3 rounded-md px-3 py-2 ${e.selectable ? 'cursor-pointer' : 'cursor-default'} ${active ? 'bg-ink-800' : ''}`}
    >
      <div className={`min-w-0 flex-1 ${e.selectable ? '' : 'opacity-60'}`}>
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-semibold text-ink-100">{e.symbol}</span>
          <span className="truncate text-ink-300">{e.name}</span>
        </div>
        {e.detail && <div className="num truncate text-2xs text-ink-400">{e.detail}</div>}
      </div>
      {e.badge && <span className={`shrink-0 text-2xs ${e.badgeTone === 'current' ? 'text-mark' : 'text-ink-400'}`}>{e.badge}</span>}
    </div>
  );
}

export function InstrumentPalette({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useModalDialog(ref, onClose);
  const instruments = useWorkspace((s) => s.instruments);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const pinned = useWorkspace((s) => s.pinned);
  const [query, setQuery] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const search = useTwelveDataSearch(query);

  const current = currentIdentity({ instruments, seriesKey, pinned });

  const groups = useMemo(() => {
    const q = query.trim();
    const all = instruments.map((item, i) => curatedEntry(item, i, current, seriesKey));
    return ASSET_GROUPS.map((group) => {
      const entries = all
        .filter((e) => e.group === group)
        .flatMap((e) => {
          const score = q ? bestScore(q, [[e.symbol, 10], [e.name, 0], [group, -15]]) : 0;
          return score === null ? [] : [{ ...e, score }];
        });
      if (q) entries.sort((a, b) => b.score - a.score);
      return { group, entries };
    }).filter((g) => g.entries.length > 0);
  }, [instruments, current, seriesKey, query]);

  const curatedSymbols = useMemo(() => new Set(instruments.map((i) => i.symbol.toUpperCase())), [instruments]);
  const searchEntries = search.phase === 'done' ? search.hits.filter((h) => !curatedSymbols.has(h.symbol.toUpperCase())).map(searchEntry) : [];

  const selectable = [...groups.flatMap((g) => g.entries), ...searchEntries].filter((e) => e.selectable);
  const currentEntry = groups.flatMap((g) => g.entries).find((e) => e.badge === 'Current');
  const active = selectable.find((e) => e.id === activeId) ?? (query.trim() ? selectable[0] : (currentEntry ?? selectable[0])) ?? null;

  useEffect(() => {
    if (active) document.getElementById(active.id)?.scrollIntoView({ block: 'nearest' });
  }, [active?.id]);

  const pick = (e: Entry) => {
    if (!e.selectable || !e.seriesKey) return;
    onClose();
    if (e.seriesKey !== seriesKey || pinned) void changeSeries(e.seriesKey, e.symbol);
  };

  const onKeyDown = (ev: KeyboardEvent<HTMLInputElement>) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      if (!selectable.length) return;
      const i = active ? selectable.indexOf(active) : -1;
      const next = ev.key === 'ArrowDown' ? (i + 1) % selectable.length : (i - 1 + selectable.length) % selectable.length;
      setActiveId(selectable[next]!.id);
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      if (active) pick(active);
    }
  };

  const q = query.trim();
  let searchNote: string | null = null;
  if (search.phase === 'loading') searchNote = 'Searching Twelve Data…';
  else if (search.phase === 'unavailable') searchNote = `Twelve Data search is not available here${search.reason ? `: ${search.reason}` : '.'}`;
  else if (search.phase === 'failed') searchNote = 'Twelve Data search failed. Try again in a moment.';
  else if (search.phase === 'done' && searchEntries.length === 0) searchNote = `No other Twelve Data matches for “${search.q}”.`;
  const nothingCurated = groups.length === 0;

  return (
    <dialog ref={ref} aria-label="Find an instrument" className={PALETTE_CLASS}>
      <div className="flex max-h-[min(640px,calc(100dvh-14dvh))] flex-col">
        <div className="flex items-center gap-3 border-b border-ink-700 px-4 focus-within:border-mark/60">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" className="shrink-0 text-ink-400">
            <circle cx="7" cy="7" r="4.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M10.5 10.5 14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
          <label htmlFor="palette-input" className="sr-only">
            Find an instrument
          </label>
          <input
            id="palette-input"
            data-autofocus
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-autocomplete="list"
            aria-activedescendant={active?.id}
            autoComplete="off"
            spellCheck={false}
            placeholder="Search symbols, names or markets"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveId(null);
            }}
            onKeyDown={onKeyDown}
            className="h-13 min-w-0 flex-1 bg-transparent text-[15px] text-ink-100 placeholder:text-ink-400 focus-visible:outline-none"
          />
          <kbd className="shrink-0 rounded border border-ink-700 px-1.5 py-0.5 font-sans text-2xs text-ink-400 max-sm:hidden">Esc</kbd>
        </div>

        <div id="palette-list" role="listbox" aria-label="Instruments" className="min-h-0 flex-1 overflow-y-auto py-2">
          {groups.map(({ group, entries }) => (
            <div key={group} role="group" aria-labelledby={`palette-group-${group.replace(/\W+/g, '-')}`} className="pb-1">
              <div id={`palette-group-${group.replace(/\W+/g, '-')}`} role="presentation" className="px-5 pb-1 pt-2 text-2xs text-ink-400">
                {group}
              </div>
              {entries.map((e) => (
                <Row key={e.id} e={e} active={active?.id === e.id} onPick={pick} onHover={(x) => setActiveId(x.id)} />
              ))}
            </div>
          ))}
          {nothingCurated && <p className="px-5 py-2 text-ink-400">{q ? `No streamed instrument matches “${q}”.` : 'Instruments are still loading.'}</p>}

          {q.length >= MIN_SEARCH_CHARS && (
            <div role="group" aria-labelledby="palette-group-search" className="mt-1 border-t border-ink-700 pt-1">
              <div id="palette-group-search" role="presentation" className="px-5 pb-1 pt-2 text-2xs text-ink-400">
                Search Twelve Data
              </div>
              {searchEntries.map((e) => (
                <Row key={e.id} e={e} active={active?.id === e.id} onPick={pick} onHover={(x) => setActiveId(x.id)} />
              ))}
            </div>
          )}
        </div>

        <p className="px-5 pb-2 text-2xs text-ink-400 empty:p-0" aria-live="polite">
          {searchNote}
        </p>

        <div className="flex flex-wrap gap-x-4 gap-y-1 border-t border-ink-700 px-4 py-2 text-2xs text-ink-400">
          <span>↑ ↓ to move</span>
          <span>Enter to open</span>
          <span>Esc to close</span>
          <span className="ml-auto max-sm:hidden">Search results are informational unless the server streams them.</span>
        </div>
      </div>
    </dialog>
  );
}
