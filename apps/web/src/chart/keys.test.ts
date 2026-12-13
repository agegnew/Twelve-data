import { afterEach, describe, expect, it, vi } from 'vitest';
import { shortcutBlocked } from './keys.ts';

class FakeElement {
  isContentEditable = false;
  constructor(readonly tagName: string) {}
}

function page(present: string[]) {
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', { querySelector: (sel: string) => (present.includes(sel) ? {} : null) });
}

const press = (key: string, target: unknown = new FakeElement('BUTTON')) =>
  ({ key, target, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, repeat: false }) as unknown as KeyboardEvent;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('single-letter shortcuts', () => {
  it('fire on the workspace when nothing covers it', () => {
    page([]);
    expect(shortcutBlocked(press('p'))).toBe(false);
  });

  it('are blocked while the Settings page makes the workspace inert', () => {
    page(['[inert]']);
    expect(shortcutBlocked(press('p'))).toBe(true);
    expect(shortcutBlocked(press('i'))).toBe(true);
  });

  it('are blocked while typing or when a modal dialog is open', () => {
    page([]);
    expect(shortcutBlocked(press('p', new FakeElement('INPUT')))).toBe(true);
    page(['[aria-modal="true"]']);
    expect(shortcutBlocked(press('p'))).toBe(true);
  });
});
