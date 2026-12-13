// The phone button beside a level's alert bell: "call me when the price crosses this". Shown only when phone calls
// are set up and a number is saved. Turning it on also rings the chart's bell; the call itself comes from the server.
import { useState } from 'react';
import { alertsFor, toggleAlert, useAlerts } from '../state/alerts.ts';
import { useWorkspace } from '../state/workspace.ts';
import { armPhoneAlert, cancelPhoneAlert, phoneAlertAt, phoneProblem, priceText, usePhone } from './phoneStore.ts';

export function CallToggle({ bellId, price, label }: { bellId: string; price: number; label: string }) {
  const enabled = usePhone((s) => s.enabled && s.number !== null);
  const number = usePhone((s) => s.number);
  const seriesKey = useWorkspace((s) => s.seriesKey);
  const armed = usePhone((s) => phoneAlertAt(s.alerts, seriesKey, price));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!enabled || !seriesKey) return null;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      if (armed) await cancelPhoneAlert(armed.id);
      else {
        if (!alertsFor(useAlerts.getState().bySeries).some((a) => a.id === bellId)) toggleAlert(bellId, price, label);
        await armPhoneAlert(seriesKey, priceText(price), label);
      }
    } catch (err) {
      setError(phoneProblem(err));
    } finally {
      setBusy(false);
    }
  };

  const title = error ?? (armed ? `Trace will call ${number} when the price crosses this. Click to cancel the call.` : `Call me (${number}) when the price crosses this`);
  return (
    <button
      type="button"
      onClick={() => void toggle()}
      disabled={busy}
      aria-pressed={!!armed}
      aria-label={armed ? `Phone alert on ${label}: cancel it` : `Phone me when the price crosses ${label}`}
      title={title}
      className={`grid h-6 w-6 shrink-0 place-items-center rounded-md transition-colors disabled:opacity-50 ${error ? 'text-fall' : armed ? 'bg-lime/15 text-lime' : 'text-ink-400 opacity-70 hover:bg-ink-800 hover:text-ink-100 group-hover:opacity-100'}`}
    >
      <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
        <path
          d="M6.6 3.5h3l1.5 4.2-2 1.4a12 12 0 0 0 5.8 5.8l1.4-2 4.2 1.5v3a2 2 0 0 1-2.2 2A17 17 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2z"
          fill={armed ? 'currentColor' : 'none'}
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}
