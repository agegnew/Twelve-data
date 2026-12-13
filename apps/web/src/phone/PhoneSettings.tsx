// Settings → Phone calls: save a number, place a test call, and see or cancel the phone alerts and reminder calls
// that are waiting. The AI analyst can set all of these from the conversation too ("call me if it breaks 100k").
import { useEffect, useId, useState } from 'react';
import { cancelPhoneAlert, cancelPhoneReminder, forgetPhoneNumber, phoneProblem, refreshPhone, savePhoneNumber, testPhoneCall, usePhone } from './phoneStore.ts';

const btnPrimary = 'min-h-10 rounded-md bg-mark px-4 font-medium text-ink-950 hover:bg-[#d6f98f] disabled:opacity-50';
const btnSecondary = 'min-h-10 rounded-md border border-ink-600 px-4 text-ink-100 hover:bg-ink-800 disabled:opacity-50';
const btnLink = 'text-ink-300 underline-offset-2 hover:text-ink-100 hover:underline';

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function PhoneSettings() {
  const uid = useId();
  const p = usePhone();
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'forget'>(null);
  const [note, setNote] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    void refreshPhone();
  }, []);

  const run = async (what: 'save' | 'test' | 'forget', fn: () => Promise<string>) => {
    setBusy(what);
    setNote(null);
    try {
      setNote({ tone: 'ok', text: await fn() });
    } catch (err) {
      setNote({ tone: 'error', text: phoneProblem(err) });
    } finally {
      setBusy(null);
    }
  };

  if (!p.loaded) return <p className="text-ink-400">Checking phone calls…</p>;
  if (!p.enabled) {
    return (
      <p className="max-w-prose text-ink-400">
        Phone calls are not set up on this server. The operator adds Twilio credentials (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER) to turn them on.
      </p>
    );
  }

  return (
    <div className="grid max-w-2xl gap-6">
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          void run('save', async () => {
            await savePhoneNumber(draft.trim());
            setDraft('');
            return 'Saved. Try a test call to hear it.';
          });
        }}
      >
        <label htmlFor={`${uid}-num`} className="text-ink-300">
          Your mobile number {p.number && <span className="text-ink-400">(now {p.number})</span>}
        </label>
        <div className="flex flex-wrap gap-2">
          <input
            id={`${uid}-num`}
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="+971 50 123 4567"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="min-h-10 w-64 rounded-md border border-ink-700 bg-ink-800 px-3 font-code text-[13px] text-ink-100 placeholder:font-sans placeholder:text-ink-400 hover:border-ink-600"
          />
          <button type="submit" disabled={busy !== null || !draft.trim()} className={btnPrimary}>
            {busy === 'save' ? 'Saving…' : p.number ? 'Change number' : 'Save number'}
          </button>
          {p.number && (
            <button type="button" disabled={busy !== null} className={btnSecondary} onClick={() => void run('test', async () => (await testPhoneCall(), 'Calling you now. Pick up to hear Trace.'))}>
              {busy === 'test' ? 'Calling…' : 'Test call'}
            </button>
          )}
        </div>
        <p className="text-2xs text-ink-400">
          With the country code. Calls last under a minute. {p.callsLeftToday} call{p.callsLeftToday === 1 ? '' : 's'} left on this server today.
          {p.number && (
            <>
              {' '}
              <button type="button" className={btnLink} disabled={busy !== null} onClick={() => void run('forget', async () => (await forgetPhoneNumber(), 'Number removed. Its phone alerts and reminders are cancelled.'))}>
                Remove my number
              </button>
            </>
          )}
        </p>
        {note && (
          <p role={note.tone === 'error' ? 'alert' : 'status'} className={note.tone === 'error' ? 'text-fall' : 'text-rise'}>
            {note.text}
          </p>
        )}
      </form>

      <div>
        <h3 className="font-medium text-ink-100">Waiting to call you</h3>
        {p.alerts.length === 0 && p.reminders.length === 0 ? (
          <p className="mt-1 text-ink-400">Nothing yet. Ask Trace “call me if it breaks the high”, or “call me in 30 minutes to check gold”.</p>
        ) : (
          <ul className="mt-2 divide-y divide-ink-800 border-y border-ink-800">
            {p.alerts.map((a) => (
              <li key={a.id} className="flex items-center gap-3 py-2">
                <span className="text-ink-100">
                  {a.symbol} {a.side === 'below' ? 'rises above' : 'falls below'} <span className="num">{a.price}</span>
                </span>
                <span className="text-2xs text-ink-400">{a.label}</span>
                <button type="button" className={`ml-auto ${btnLink}`} onClick={() => void cancelPhoneAlert(a.id).catch((e: unknown) => setNote({ tone: 'error', text: phoneProblem(e) }))}>
                  Cancel
                </button>
              </li>
            ))}
            {p.reminders.map((r) => (
              <li key={r.id} className="flex items-center gap-3 py-2">
                <span className="text-ink-100">
                  Reminder at <span className="num">{time(r.dueAt)}</span>
                </span>
                <span className="truncate text-2xs text-ink-400">{r.text}</span>
                <button type="button" className={`ml-auto ${btnLink}`} onClick={() => void cancelPhoneReminder(r.id).catch((e: unknown) => setNote({ tone: 'error', text: phoneProblem(e) }))}>
                  Cancel
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {p.calls.length > 0 && (
        <div>
          <h3 className="font-medium text-ink-100">Recent calls</h3>
          <ul className="mt-2 grid gap-1">
            {p.calls.map((c) => (
              <li key={c.id} className="text-[13px]">
                <span className="num text-ink-400">{time(c.createdAt)}</span> <span className="text-ink-100">{c.summary}</span>{' '}
                {c.status === 'placed' ? <span className="text-rise">called</span> : <span className="text-fall">not placed: {c.error}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
