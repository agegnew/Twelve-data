/**
 * True when a single-letter shortcut must not fire: the person is typing, holds a modifier, a modal is open, or
 * another surface covers the workspace.
 */
export function shortcutBlocked(e: KeyboardEvent): boolean {
  if (e.altKey || e.ctrlKey || e.metaKey || e.defaultPrevented || e.repeat) return true;
  const t = e.target;
  if (t instanceof HTMLElement) {
    if (t.isContentEditable) return true;
    if (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT') return true;
  }
  // Another part of the app owns the keyboard while its modal dialog is open (native showModal() or ARIA).
  return modalOpen();
}

function modalOpen(): boolean {
  if (document.querySelector('[aria-modal="true"]')) return true;
  // The Settings page covers the workspace and makes it inert; workspace shortcuts must not act behind it.
  if (document.querySelector('[inert]')) return true;
  try {
    return document.querySelector('dialog:modal') !== null;
  } catch {
    return document.querySelector('dialog[open]') !== null; // browsers without :modal
  }
}
