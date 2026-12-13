// Drawing toolbar (beside Indicators) and the pointer layer that turns drags into chart drawings.
import { useEffect, useRef } from 'react';
import type { ChartController } from '../chart/ChartController.ts';
import { userColor, type UserColor } from '../chart/primitives.ts';
import { isEditableTarget } from '../components/hotkeys.ts';
import { beginDraft, clearShapes, commitDraft, currentShapes, moveDraft, removeShape, setColor, setHover, setTool, undoShape, useUserDraw, type DrawTool } from './userDraw.ts';

const TOOLS: Array<{ id: DrawTool; label: string; key: string; d: string }> = [
  { id: 'none', label: 'Move the chart', key: 'V', d: 'M6 3l12 7.5-5.2 1.3L10.4 17z' },
  { id: 'pen', label: 'Pen: draw freely', key: 'B', d: 'M3 17c2.5 0 3.5-5 6.5-5s3 5 6 5 3.5-6 5.5-9' },
  { id: 'hline', label: 'Horizontal line (a level)', key: 'H', d: 'M3 12h18M7 12h.01' },
  { id: 'trend', label: 'Trend line', key: 'T', d: 'M5 18L19 6' },
  { id: 'arrow', label: 'Arrow', key: 'A', d: 'M5 19L19 5m0 0h-7m7 0v7' },
  { id: 'box', label: 'Box (a zone)', key: 'R', d: 'M4 6h16v12H4z' },
  { id: 'circle', label: 'Circle', key: 'C', d: 'M12 4.5a7.5 7.5 0 1 0 0.01 0' },
  { id: 'eraser', label: 'Eraser: click a drawing to remove it', key: 'E', d: 'M4 16.5l9.5-9.5 5 5-6.5 6.5H6.5zM13 19h7' },
];
const COLORS: Array<{ id: UserColor; label: string }> = [
  { id: 'bull', label: 'Green: bullish' },
  { id: 'bear', label: 'Red: bearish' },
  { id: 'mark', label: 'Blue' },
  { id: 'ink', label: 'White' },
];

function Icon({ d }: { d: string }) {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const iconBtn = 'grid h-8 w-8 place-items-center rounded-[0.6rem] transition-colors';

export function DrawTools() {
  const tool = useUserDraw((s) => s.tool);
  const color = useUserDraw((s) => s.color);
  const count = useUserDraw((s) => currentShapes(s).length);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isEditableTarget(e.target) || document.querySelector('dialog[open]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
        if (!currentShapes().length) return;
        e.preventDefault();
        undoShape();
        return;
      }
      if (e.key === 'Escape' && useUserDraw.getState().tool !== 'none') {
        setTool('none');
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = TOOLS.find((x) => x.key.toLowerCase() === e.key.toLowerCase() && x.id !== 'none');
      if (t && e.shiftKey) {
        e.preventDefault();
        setTool(t.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div role="toolbar" aria-label="Drawing tools" className="seg shrink-0">
      {TOOLS.map((t) => {
        const on = tool === t.id;
        return (
          <button
            key={t.id}
            type="button"
            aria-pressed={on}
            aria-label={t.label}
            title={`${t.label}${t.id === 'none' ? '' : ` (Shift+${t.key})`}`}
            onClick={() => setTool(t.id)}
            className={`${iconBtn} ${on ? 'seg-on text-ink-100' : 'text-ink-300 hover:bg-ink-800 hover:text-ink-100'}`}
          >
            <Icon d={t.d} />
          </button>
        );
      })}
      <span className="mx-1 h-5 w-px bg-ink-700" aria-hidden="true" />
      {COLORS.map((c) => (
        <button
          key={c.id}
          type="button"
          aria-pressed={color === c.id}
          aria-label={`Colour: ${c.label}`}
          title={c.label}
          onClick={() => setColor(c.id)}
          className="grid h-8 w-6 place-items-center"
        >
          <span
            className={`block h-3.5 w-3.5 rounded-full transition-transform ${color === c.id ? 'scale-110 ring-2 ring-white/70 ring-offset-2 ring-offset-ink-950' : 'opacity-80 hover:opacity-100'}`}
            style={{ background: userColor(c.id) }}
          />
        </button>
      ))}
      <span className="mx-1 h-5 w-px bg-ink-700" aria-hidden="true" />
      <button type="button" aria-label="Undo the last drawing" title="Undo (Ctrl+Z)" disabled={!count} onClick={undoShape} className={`${iconBtn} text-ink-300 hover:bg-ink-800 hover:text-ink-100 disabled:opacity-35`}>
        <Icon d="M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
      </button>
      <button type="button" aria-label="Remove all my drawings" title="Remove all my drawings" disabled={!count} onClick={clearShapes} className={`${iconBtn} text-ink-300 hover:bg-fall/15 hover:text-fall disabled:opacity-35`}>
        <Icon d="M4 7h16M9 7V4.5h6V7M6.5 7l1 12.5h9l1-12.5" />
      </button>
    </div>
  );
}

/** Captures pointer input over the chart while a drawing tool is on; the chart itself does not pan meanwhile. */
export function DrawOverlay({ controller }: { controller: ChartController | null }) {
  const tool = useUserDraw((s) => s.tool);
  const last = useRef<[number, number] | null>(null);
  if (tool === 'none' || !controller) return null;

  const local = (e: React.PointerEvent<HTMLDivElement>): [number, number] => {
    const r = e.currentTarget.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };

  return (
    <div
      aria-hidden="true"
      className="absolute inset-0 z-10"
      style={{ cursor: tool === 'eraser' ? 'pointer' : 'crosshair', touchAction: 'none' }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        const [x, y] = local(e);
        if (tool === 'eraser') {
          const id = controller.userHit(x, y);
          if (id) removeShape(id);
          return;
        }
        const pt = controller.toChartPoint(x, y);
        if (!pt) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        last.current = [x, y];
        beginDraft(pt);
      }}
      onPointerMove={(e) => {
        const [x, y] = local(e);
        if (tool === 'eraser') {
          setHover(controller.userHit(x, y));
          return;
        }
        if (!useUserDraw.getState().draft) return;
        if (tool === 'pen' && last.current && Math.hypot(x - last.current[0], y - last.current[1]) < 3) return;
        const pt = controller.toChartPoint(x, y);
        if (!pt) return;
        last.current = [x, y];
        moveDraft(pt);
      }}
      onPointerUp={() => {
        last.current = null;
        commitDraft();
      }}
      onPointerCancel={() => {
        last.current = null;
        commitDraft();
      }}
    />
  );
}
