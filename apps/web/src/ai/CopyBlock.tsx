import { copyText } from './clipboard.ts';
import { useFlash } from './hooks.ts';
import { CheckIcon } from './icons.tsx';

/** A labelled one-line command or URL with a Copy button and spoken "Copied" feedback. */
export function CopyBlock({ label, hint, value, id }: { label: string; hint?: string; value: string; id: string }) {
  const [flash, show] = useFlash();
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-3">
        <span id={`${id}-label`} className="text-ink-100">
          {label}
        </span>
        <button
          type="button"
          aria-describedby={`${id}-label`}
          onClick={async () => show((await copyText(value)) ? 'Copied' : 'Copy failed. Select the text instead.')}
          className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-ink-600 px-2.5 text-ink-300 hover:bg-ink-800 hover:text-ink-100"
        >
          {flash === 'Copied' && <CheckIcon size={14} className="text-rise" />}
          <span aria-live="polite">{flash === 'Copied' ? 'Copied' : 'Copy'}</span>
        </button>
      </div>
      {hint && <p className="mt-0.5 text-2xs text-ink-400">{hint}</p>}
      <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-ink-700 bg-ink-950 px-3 py-2 font-code text-2xs leading-5 text-ink-300">
        {value}
      </pre>
      {flash && flash !== 'Copied' && (
        <p role="status" className="mt-1 text-2xs text-warn">
          {flash}
        </p>
      )}
    </div>
  );
}
