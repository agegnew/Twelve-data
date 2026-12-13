// Line icons shared by the sidebar, header and Copilot.
export const ICONS = {
  chart: 'M4 19V5M4 19h16M8 15l3-4 3 2 4-6',
  copilot: 'M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8zM18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z',
  signals: 'M3 12h4l2.5-6 5 12 2.5-6H21',
  indicators: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
  draw: 'M4 20l1.2-4.6L16 4.6a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8zM14 7l3 3',
  pin: 'M9 4h6l-1 5 3 3H7l3-3zM12 12v8',
  share: 'M8 12h.01M16 7h.01M16 17h.01M9.5 11l5-3M9.5 13l5 3',
  agents: 'M8 4c-2 0-3 1-3 3v2c0 1.5-1 3-2 3 1 0 2 1.5 2 3v2c0 2 1 3 3 3M16 4c2 0 3 1 3 3v2c0 1.5 1 3 2 3-1 0-2 1.5-2 3v2c0 2-1 3-3 3',
  // A small robot head with a pen stroke beside it: "your agent draws here".
  agentPen: 'M5 9a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zM10 7V4.5M8.5 11h.01M11.5 11h.01M15 19l3.5-9 2 .8-3.5 9-2.2 1z',
  speed: 'M5 17a8 8 0 1 1 14 0M12 13l4-4',
  camera: 'M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1.5-2h6l1.5 2h2A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5zM12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  focus: 'M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4',
  help: 'M9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.7v.5M12 17h.01',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12l2-1-1-3-2.2.3-1.3-1.6L17 4.5 14 3.5l-1 2h-2l-1-2-3 1 .5 2.2-1.3 1.6L4 8 3 11l2 1v0l-2 1 1 3 2.2-.3 1.3 1.6L7 19.5l3 1 1-2h2l1 2 3-1-.5-2.2 1.3-1.6 2.2.3 1-3z',
} as const;

export function Glyph({ d, size = 19 }: { d: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

