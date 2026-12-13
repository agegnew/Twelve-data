// Number formatting for axes, legends and cards. Locale-free on purpose: identical output in every runtime.

/** 100250.5 with 2 decimals → "100,250.50". Negative numbers use a real minus sign. */
export function formatPrice(v: number, decimals: number): string {
  if (!Number.isFinite(v)) return '—';
  const s = Math.abs(v).toFixed(Math.max(0, Math.min(10, decimals)));
  const [int, frac] = s.split('.');
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${v < 0 ? '−' : ''}${grouped}${frac ? `.${frac}` : ''}`;
}

/** 1234 → "1.23K", 5600000 → "5.6M". */
export function formatCompact(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const [d, s] = a >= 1e12 ? [1e12, 'T'] : a >= 1e9 ? [1e9, 'B'] : a >= 1e6 ? [1e6, 'M'] : a >= 1e3 ? [1e3, 'K'] : [1, ''];
  const n = v / (d as number);
  return `${n.toFixed(Math.abs(n) >= 100 || d === 1 ? 0 : Math.abs(n) >= 10 ? 1 : 2)}${s}`;
}

export function formatPct(v: number, digits = 2): string {
  if (!Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(digits)}%`;
}

/** 95_000 ms → "1m 35s", 7_200_000 → "2h", 90_000_000 → "1d 1h". */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d) return `${d}d${h ? ` ${h}h` : ''}`;
  if (h) return `${h}h${m ? ` ${m}m` : ''}`;
  if (m) return `${m}m${sec && m < 10 ? ` ${sec}s` : ''}`;
  return `${sec}s`;
}
