// Tiny client-side routing shared by the shell and the AI pages. Routes: '/' chart, '/settings', '/s#<token>' share.
import { useSyncExternalStore } from 'react';

export type Route = 'chart' | 'settings' | 'share';

const EVENT = 'trace:navigate';

function current(): Route {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/settings') return 'settings';
  if (path === '/s') return 'share';
  return 'chart';
}

function subscribe(fn: () => void): () => void {
  window.addEventListener('popstate', fn);
  window.addEventListener(EVENT, fn);
  return () => {
    window.removeEventListener('popstate', fn);
    window.removeEventListener(EVENT, fn);
  };
}

export function useRoute(): Route {
  return useSyncExternalStore(subscribe, current, () => 'chart');
}

export function navigate(path: string): void {
  if (location.pathname + location.hash === path) return;
  history.pushState({}, '', path);
  window.dispatchEvent(new Event(EVENT));
}

// The control that opened Settings (the header gear, the Ask panel link, or whatever had focus when ',' was pressed).
// The workspace stays mounted under Settings, so nothing re-mounts to take focus back; this does it instead.
let returnFocus: HTMLElement | null = null;

function restoreFocusAfterSettings(): void {
  if (current() === 'settings' || !returnFocus) return;
  const el = returnFocus;
  returnFocus = null;
  // One frame later the shell has re-rendered and lifted `inert` from the workspace.
  requestAnimationFrame(() => {
    if (el.isConnected && !el.closest('[inert]')) el.focus({ preventScroll: true });
  });
}

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', restoreFocusAfterSettings);
  window.addEventListener(EVENT, restoreFocusAfterSettings);
}

export function openSettings(): void {
  if (current() !== 'settings') {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    returnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
  }
  navigate('/settings');
}

/** Returns to the chart. Uses history.back() when the settings page was opened from the chart, so Back works naturally. */
export function closeSettings(): void {
  if (history.state && typeof history.state === 'object' && history.length > 1) {
    history.back();
    return;
  }
  navigate('/');
}
