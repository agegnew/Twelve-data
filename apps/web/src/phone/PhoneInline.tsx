// The number field Trace shows under an answer when a call or reminder needs a phone number. Saving it here sets up
// what was waiting; Settings → Phone calls is only an alternative, never a required detour.
import { useState } from 'react';
import { type Applied, completePhone } from '../ai/actions.ts';
import { usePhone } from './phoneStore.ts';

export function PhoneInline() {
  const saved = usePhone((s) => s.number);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Applied[] | null>(null);

  if (done) {
    return (
      <ul className="mt-1 space-y-1" aria-live="polite">
        {done.map((a, i) => (
          <li key={i} className={`flex items-start gap-1.5 text-xs ${a.ok ? 'text-ink-100' : 'text-warn'}`}>
            <span aria-hidden="true" className={a.ok ? 'text-mark' : ''}>{a.ok ? '✓' : '!'}</span>
            <span>{a.text}</span>
          </li>
        ))}
      </ul>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await completePhone(value));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The number was not saved.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="mt-1.5 flex flex-wrap items-center gap-2" aria-label="Phone number for this call">
      <input
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={saved ? `Calls go to ${saved}` : '+971 50 123 4567'}
        aria-label="Your mobile number, with the country code"
        className="h-8 w-48 rounded-md border border-ink-700 bg-ink-950 px-2.5 text-xs text-ink-100 placeholder:text-ink-400 focus:border-mark focus:outline-none"
      />
      <button
        type="submit"
        disabled={busy || !value.trim()}
        className="h-8 rounded-md bg-mark px-3 text-xs font-medium text-ink-950 disabled:opacity-50"
      >
        {busy ? 'Saving…' : 'Save & set up the call'}
      </button>
      {error && <p className="basis-full text-2xs text-warn">{error}</p>}
      <p className="basis-full text-2xs text-ink-400">Used only to call you. You can remove it any time in Settings.</p>
    </form>
  );
}
