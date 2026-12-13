// Pen on/off from the Copilot side (typing composer and voice bar): draw your idea on the chart, then ask about it.
import { setTool, useUserDraw } from '../draw/userDraw.ts';

export function PenButton({ size = 'md' }: { size?: 'md' | 'lg' }) {
  const on = useUserDraw((s) => s.tool === 'pen');
  const box = size === 'lg' ? 'h-11 w-11' : 'h-9 w-9';
  return (
    <button
      type="button"
      onClick={() => setTool(on ? 'none' : 'pen')}
      aria-pressed={on}
      aria-label={on ? 'Stop drawing' : 'Draw on the chart'}
      title={on ? 'Pen is on: draw on the chart. Tap again (or Esc) to stop' : 'Draw on the chart, then ask about it'}
      className={`grid ${box} shrink-0 place-items-center rounded-full border transition-colors ${on ? 'border-mark bg-mark/20 text-mark' : 'border-ink-700 text-ink-300 hover:border-mark/60 hover:text-mark'}`}
    >
      <svg width={size === 'lg' ? 18 : 16} height={size === 'lg' ? 18 : 16} viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 20l1.2-4.6L16 4.6a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8zM14 7l3 3" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}
