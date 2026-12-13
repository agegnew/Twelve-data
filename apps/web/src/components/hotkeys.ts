// Keyboard plumbing for the application shell: key matching, the single open overlay, and modal dialog focus.
import { useEffect, useRef, useSyncExternalStore, type RefObject } from 'react';

/** Window events other parts of the app listen to (the shell only dispatches them). */
export const SHELL_EVENTS = {
  focusAsk: 'trace:focus-ask',
  toggleHud: 'trace:toggle-hud',
} as const;

export function isMacLike(): boolean {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform ?? navigator.platform ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/** "⌘" on Apple platforms, "Ctrl" elsewhere. */
export function modKeyLabel(): string {
  return isMacLike() ? '⌘' : 'Ctrl';
}

/** True when the key press belongs to a text field or other editable control, where shortcuts must not fire. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = (target as HTMLInputElement).type;
  return !['button', 'checkbox', 'radio', 'range', 'reset', 'submit', 'color', 'file', 'image'].includes(type);
}

export interface KeySpec {
  /** KeyboardEvent.key, compared case-insensitively for letters. */
  key: string;
  /** Requires ⌘ on Apple platforms and Ctrl elsewhere. */
  mod?: boolean;
  alt?: boolean;
}

/**
 * Exact modifier match: a plain-key shortcut never fires with Ctrl, ⌘ or Alt held. Shift is ignored for symbols
 * ("?" and "+" need Shift on many layouts) but must be up for letters and digits.
 */
export function matchesKey(e: KeyboardEvent, spec: KeySpec): boolean {
  if (e.key.length === 1 ? e.key.toLowerCase() !== spec.key.toLowerCase() : e.key !== spec.key) return false;
  const mac = isMacLike();
  const modDown = mac ? e.metaKey : e.ctrlKey;
  const otherDown = mac ? e.ctrlKey : e.metaKey;
  if (Boolean(spec.mod) !== modDown || otherDown) return false;
  if (Boolean(spec.alt) !== e.altKey) return false;
  if (/^[a-z0-9]$/i.test(spec.key) && !spec.mod && e.shiftKey) return false;
  return true;
}

// ------------------------------------------------------------------ the one overlay that may be open at a time
export type Overlay = 'palette' | 'shortcuts' | 'share';

let overlay: Overlay | null = null;
const overlayListeners = new Set<() => void>();

function setOverlay(next: Overlay | null) {
  if (next === overlay) return;
  overlay = next;
  for (const fn of overlayListeners) fn();
}

export const openOverlay = (o: Overlay) => setOverlay(o);
export const closeOverlay = () => setOverlay(null);
export const toggleOverlay = (o: Overlay) => setOverlay(overlay === o ? null : o);
export const currentOverlay = () => overlay;

export function useOverlay(): Overlay | null {
  return useSyncExternalStore(
    (fn) => {
      overlayListeners.add(fn);
      return () => overlayListeners.delete(fn);
    },
    () => overlay,
    () => null,
  );
}

// ------------------------------------------------------------------ modal dialogs
/**
 * Opens a native <dialog> modally for as long as the component is mounted. The browser makes the page behind it
 * inert and keeps Tab inside; Esc and backdrop clicks call onClose; focus returns to where it was on unmount.
 * The element marked data-autofocus receives focus when the dialog opens.
 */
export function useModalDialog(ref: RefObject<HTMLDialogElement | null>, onClose: () => void) {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    // React's autoFocus runs before the dialog is open, so dialogs mark their first field with data-autofocus.
    dialog.querySelector<HTMLElement>('[data-autofocus]')?.focus();
    const onCancel = (e: Event) => {
      e.preventDefault();
      close.current();
    };
    // Some browsers close a dialog on a repeated Esc even when cancel is prevented; keep React state in step.
    const onNativeClose = () => close.current();
    // A press that starts inside the dialog and ends on the backdrop (e.g. selecting text) is not a dismissal.
    let downOnBackdrop = false;
    const onDown = (e: PointerEvent) => {
      downOnBackdrop = e.target === dialog;
    };
    const onBackdrop = (e: MouseEvent) => {
      if (downOnBackdrop && e.target === dialog) close.current();
      downOnBackdrop = false;
    };
    dialog.addEventListener('cancel', onCancel);
    dialog.addEventListener('close', onNativeClose);
    dialog.addEventListener('pointerdown', onDown);
    dialog.addEventListener('click', onBackdrop);
    return () => {
      dialog.removeEventListener('cancel', onCancel);
      dialog.removeEventListener('close', onNativeClose);
      dialog.removeEventListener('pointerdown', onDown);
      dialog.removeEventListener('click', onBackdrop);
      if (dialog.open) dialog.close();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [ref]);
}

// Shared look of the shell's dialogs; each dialog's inner wrapper fills the box so only backdrop clicks hit <dialog>.
const DIALOG_BASE =
  'max-h-[calc(100dvh-32px)] overflow-hidden rounded-xl border border-ink-700 bg-ink-900 p-0 text-ink-100 shadow-2xl shadow-black/40 backdrop:bg-ink-950/75';
/** Centered dialog. */
export const DIALOG_CLASS = `${DIALOG_BASE} m-auto w-[min(560px,calc(100vw-24px))]`;
/** Centered dialog for two-column reference content. */
export const WIDE_DIALOG_CLASS = `${DIALOG_BASE} m-auto w-[min(720px,calc(100vw-24px))]`;
/** Command-palette placement: near the top, so results grow downwards without the input moving. */
export const PALETTE_CLASS = `${DIALOG_BASE} mx-auto mt-[10dvh] w-[min(640px,calc(100vw-24px))]`;

// ------------------------------------------------------------------ reference list for the "?" overlay
export interface ShortcutGroup {
  title: string;
  items: Array<{ keys: string[]; label: string }>;
}

export function shortcutGroups(): ShortcutGroup[] {
  const mod = modKeyLabel();
  return [
    {
      title: 'Workspace',
      items: [
        { keys: [mod, 'K'], label: 'Find an instrument' },
        { keys: ['1', '–', '5'], label: 'Interval: 1m, 5m, 15m, 1h, 1D' },
        { keys: ['/'], label: 'Ask Trace' },
        { keys: [','], label: 'Settings' },
        { keys: ['?'], label: 'This list of shortcuts' },
        { keys: ['Esc'], label: 'Close a dialog or clear a selection' },
      ],
    },
    {
      title: 'Chart',
      items: [
        { keys: ['←', '→'], label: 'Pan through history' },
        { keys: ['+', '−'], label: 'Zoom in and out' },
        { keys: ['Home'], label: 'Return to the latest bar' },
        { keys: ['F'], label: 'Fit all loaded bars' },
        { keys: ['I'], label: 'Show or hide indicators' },
        { keys: ['P'], label: 'Show or hide the speed HUD' },
      ],
    },
  ];
}
