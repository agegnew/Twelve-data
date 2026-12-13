// Clipboard helpers that never throw: browsers deny clipboard access in many contexts (insecure origin, no permission).

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy below.
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    // execCommand is deprecated but is the only synchronous fallback where the async Clipboard API is unavailable.
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function canReadClipboard(): boolean {
  return typeof navigator !== 'undefined' && window.isSecureContext && typeof navigator.clipboard?.readText === 'function';
}

/** Returns null when the browser refuses (permission denied, unsupported, or empty clipboard). */
export async function readClipboardText(): Promise<string | null> {
  if (!canReadClipboard()) return null;
  try {
    const text = await navigator.clipboard.readText();
    return text || null;
  } catch {
    return null;
  }
}
