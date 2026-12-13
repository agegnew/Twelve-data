// Chart colours, mirroring the @theme tokens in styles.css (canvas drawing cannot read CSS variables cheaply).
export const C = {
  bg: '#0e1116',
  text: '#79828f',
  grid: 'rgba(255, 255, 255, 0.045)',
  border: '#232a35',
  rise: '#35d0a0',
  fall: '#f2626b',
  avg: '#f0b95a',
  mark: '#c6f36a',
  warn: '#f0a35a',
  ink950: '#08090c',
  ink100: '#eef1f5',
  ink300: '#aab1bd',
  ink400: '#79828f',
  ink600: '#333c4b',
  provisional: 'rgba(169, 181, 201, 0.55)',
} as const;

/**
 * Overlay indicator colours. Checked with the dataviz palette validator (dark mode, surface #111d30) together with
 * the rule-average amber: lightness band, chroma, colour-blind separation and 3:1 contrast all pass. A colour is
 * assigned when an indicator is added and stays with it, so removing one never repaints the others.
 */
export const SLOT_COLORS = ['#338ced', '#e24d8b', '#9887ef'] as const;
/** RSI lives in its own pane, so it can reuse a slot hue without sitting next to an overlay of the same colour. */
export const RSI_COLOR = '#9887ef';

export function withAlpha(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

export const FONT = "'IBM Plex Sans', system-ui, sans-serif";
