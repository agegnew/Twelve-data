import type { ChartController } from '../chart/ChartController.ts';
import { indicatorColor, indicatorLabel, removeIndicator, useIndicators, type IndicatorSpec } from '../chart/indicatorStore.ts';
import { C } from '../chart/theme.ts';
import { activeSource, ruleLinePeriod, useWorkspace } from '../state/workspace.ts';
import { IndicatorMenu } from './IndicatorMenu.tsx';
import { DrawTools } from '../draw/DrawTools.tsx';
import { clearDrawings, useDrawings } from '../ai/drawings.ts';

const toolBtn = 'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-ink-300 transition-colors hover:bg-ink-800 hover:text-ink-100';
const chip = 'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-ink-700/80 bg-ink-950/50 text-ink-300';

/** Row above the chart: indicators on the left; speed HUD, fit and latest on the right. */
export function ChartToolbar({ controller }: { controller: ChartController | null }) {
  const items = useIndicators((s) => s.items);
  // The average drawn on the chart: a shown crossing result keeps its own period until the edited rule is run.
  const period = useWorkspace((s) => ruleLinePeriod(s));
  const drawn = useDrawings((s) => s.items.length);

  return (
    <div role="group" aria-label="Chart tools" className="flex items-center gap-2 px-4 py-2">
      <IndicatorMenu controller={controller} />
      <DrawTools />
      <ul aria-label="Indicators on the chart" className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto [scrollbar-width:none]">
        <li className={`${chip} px-2`}>
          <Swatch color={C.avg} />
          <span className="num">SMA {period}</span>
        </li>
        {items.map((s) => (
          <IndicatorChip key={s.id} spec={s} />
        ))}
        {drawn > 0 && (
          <li className={`${chip} border-mark/50 px-2`}>
            <Swatch color={C.mark} />
            <span>AI drawings</span>
            <button type="button" onClick={clearDrawings} aria-label="Remove AI drawings" className="-mr-1 rounded px-1 text-ink-400 hover:bg-ink-800 hover:text-ink-100">
              ×
            </button>
          </li>
        )}
      </ul>
      <div className="flex shrink-0 items-center gap-0.5">
        <button type="button" className={toolBtn} aria-keyshortcuts="F" onClick={() => controller?.fitContent()} title="Fit all loaded bars (F when the chart has focus)">
          Fit
        </button>
        <button type="button" className={toolBtn} aria-keyshortcuts="Home" onClick={() => controller?.returnToLatest()} title="Return to the latest bar (Home when the chart has focus)">
          Latest
        </button>
      </div>
    </div>
  );
}

function Swatch({ color }: { color: string }) {
  return <span aria-hidden="true" className="inline-block h-0.5 w-3 rounded-full" style={{ background: color }} />;
}

function IndicatorChip({ spec }: { spec: IndicatorSpec }) {
  const label = indicatorLabel(spec);
  const color = indicatorColor(spec);
  return (
    <li className={`${chip} pl-2 pr-0.5`}>
      {color ? <Swatch color={color} /> : <VolumeSwatch />}
      <span className="num">{label}</span>
      {spec.kind === 'volume' && <VolumeNote />}
      <button
        type="button"
        className="grid h-6 w-6 place-items-center rounded text-ink-400 hover:bg-ink-700 hover:text-ink-100"
        aria-label={`Remove ${label}`}
        onClick={() => removeIndicator(spec.id)}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M2 2 L8 8 M8 2 L2 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
    </li>
  );
}

function VolumeSwatch() {
  return (
    <span aria-hidden="true" className="inline-flex h-2.5 items-end gap-px">
      <span className="h-1.5 w-1 bg-rise/60" />
      <span className="h-2.5 w-1 bg-fall/60" />
    </span>
  );
}

/** Says so when the active feed has no volume, instead of drawing nothing silently. */
function VolumeNote() {
  useWorkspace((s) => s.marketVersion);
  const bars = activeSource()?.bars ?? [];
  if (!bars.length || bars.some((b) => b.volume !== null)) return null;
  return <span className="text-ink-400">not in this feed</span>;
}
