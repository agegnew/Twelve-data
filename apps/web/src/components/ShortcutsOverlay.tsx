import { useRef } from 'react';
import { shortcutGroups, useModalDialog, WIDE_DIALOG_CLASS } from './hotkeys.ts';

function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="flex shrink-0 items-center gap-1">
      {keys.map((k, i) =>
        k === '–' ? (
          <span key={i} className="text-ink-400" aria-hidden="true">
            –
          </span>
        ) : (
          <kbd key={i} className="num min-w-7 rounded border border-ink-600 bg-ink-800 px-1.5 py-0.5 text-center font-sans text-[12px] text-ink-100">
            {k}
          </kbd>
        ),
      )}
    </span>
  );
}

export function ShortcutsOverlay({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useModalDialog(ref, onClose);

  return (
    <dialog ref={ref} aria-labelledby="shortcuts-title" className={WIDE_DIALOG_CLASS}>
      <div className="flex max-h-[calc(100dvh-32px)] flex-col">
        <div className="flex items-center justify-between border-b border-ink-700 px-5 py-3.5">
          <h2 id="shortcuts-title" className="text-[15px] font-semibold">
            Keyboard shortcuts
          </h2>
          <button type="button" data-autofocus onClick={onClose} className="rounded-md px-2.5 py-1 text-ink-300 hover:bg-ink-800 hover:text-ink-100">
            Close
          </button>
        </div>
        <div className="grid gap-x-8 gap-y-5 overflow-y-auto px-5 py-4 sm:grid-cols-2">
          {shortcutGroups().map((g) => (
            <section key={g.title} aria-labelledby={`shortcuts-${g.title}`}>
              <h3 id={`shortcuts-${g.title}`} className="mb-2 text-ink-400">
                {g.title}
              </h3>
              <dl className="space-y-2">
                {g.items.map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-4">
                    <dt className="text-ink-100">{item.label}</dt>
                    <dd>
                      <Keys keys={item.keys} />
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
        <p className="border-t border-ink-700 px-5 py-2.5 text-2xs text-ink-400">Shortcuts pause while you type in a field.</p>
      </div>
    </dialog>
  );
}
