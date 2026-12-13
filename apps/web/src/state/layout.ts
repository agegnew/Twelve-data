// Focus mode: the chart takes the whole width (the Trace Intelligence rail is hidden). Remembered per browser.
import { create } from 'zustand';

const KEY = 'trace.focus.v1';
const saved = () => {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
};
export const useLayout = create<{ focus: boolean }>(() => ({ focus: typeof localStorage === 'undefined' ? false : saved() }));
export function setFocus(focus: boolean): void {
  useLayout.setState({ focus });
  try {
    localStorage.setItem(KEY, focus ? '1' : '0');
  } catch {
    /* lasts for this page */
  }
  // The chart re-measures on resize.
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
}
