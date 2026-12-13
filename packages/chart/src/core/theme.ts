// Colours and fonts. Two built-in themes; any field can be overridden through options.

export interface Theme {
  /** Behind everything; 'transparent' lets the host's own surface show through. */
  background: string;
  /** Backdrop of labels drawn over the data (must be opaque-ish even when the background is transparent). */
  surface: string;
  /** Colour behind the time axis when `background` is transparent (defaults to `surface`). */
  axisBg?: string;
  text: string;
  muted: string;
  grid: string;
  border: string;
  up: string;
  down: string;
  flat: string;
  volumeUp: string;
  volumeDown: string;
  crosshair: string;
  labelBg: string;
  labelText: string;
  accent: string;
  warn: string;
  gap: string;
  selection: string;
  echo: string;
  font: string;
}

export const DARK: Theme = {
  background: '#0d0f12',
  surface: '#0d0f12',
  text: '#d5dae1',
  muted: '#7f8894',
  grid: 'rgba(255,255,255,0.05)',
  border: '#232830',
  up: '#26b07e',
  down: '#ef5f6b',
  flat: '#8a929e',
  volumeUp: 'rgba(38,176,126,0.30)',
  volumeDown: 'rgba(239,95,107,0.30)',
  crosshair: 'rgba(214,220,229,0.55)',
  labelBg: '#2b3139',
  labelText: '#eef1f5',
  accent: '#c6f36a',
  warn: '#f2b44f',
  gap: 'rgba(242,180,79,0.55)',
  selection: 'rgba(198,243,106,0.10)',
  echo: '#8fb7ff',
  font: '"IBM Plex Sans", "Inter", system-ui, -apple-system, "Segoe UI", sans-serif',
};

export const LIGHT: Theme = {
  ...DARK,
  background: '#ffffff',
  surface: '#ffffff',
  text: '#1d232b',
  muted: '#6b7480',
  grid: 'rgba(0,0,0,0.06)',
  border: '#e3e6ea',
  up: '#119e6a',
  down: '#d9434f',
  volumeUp: 'rgba(17,158,106,0.25)',
  volumeDown: 'rgba(217,67,79,0.25)',
  crosshair: 'rgba(40,46,56,0.5)',
  labelBg: '#2b3139',
  accent: '#5c8d00',
  selection: 'rgba(92,141,0,0.10)',
  echo: '#3d6fd8',
};
