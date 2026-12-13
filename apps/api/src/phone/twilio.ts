// The one Twilio call Trace makes: "phone this number and say this". The spoken script travels inline as TwiML
// (the Calls API's Twiml parameter), so Twilio never needs to reach back into this server: it works locally too.
// The auth token stays here; browsers never see it.

export interface TwilioAccount {
  accountSid: string;
  authToken: string;
  from: string;
}

export type CallOutcome = { ok: true; sid: string } | { ok: false; code: number | null; message: string };

const TIMEOUT_MS = 15_000;
/** Ring for at most this long, and never let a call run past TIME_LIMIT_S: the trial account has 75 minutes. */
const RING_S = 30;
const TIME_LIMIT_S = 60;

const escapeXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** A short spoken script: each part is one <Say>, with a pause between them. */
export function sayTwiml(parts: readonly string[]): string {
  const body = parts.map((p) => `<Say>${escapeXml(p)}</Say>`).join('<Pause length="1"/>');
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Pause length="1"/>${body}</Response>`;
}

/** Twilio's error codes people actually hit, in plain words. */
function explain(code: number | null, fallback: string): string {
  switch (code) {
    case 21219:
      return 'This Twilio trial account can only call numbers verified in the Twilio console. Verify the number there, or upgrade the account.';
    case 21215:
    case 13227:
      return 'Calls to this country are not enabled in the Twilio console (Voice → Settings → Geo permissions).';
    case 21211:
      return 'Twilio says this phone number is not valid.';
    case 21210:
    case 21212:
      return 'The Twilio "from" number is not usable on this account.';
    case 20003:
    case 20404:
      return 'Twilio refused the account credentials (check TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN).';
    default:
      return fallback;
  }
}

/** What the call plays: inline TwiML (paid accounts), or a URL Twilio fetches the TwiML from (works on trial accounts). */
export type CallScript = { twiml: string } | { url: string };

/** Twilio's answer to a parameter a trial account may not use. */
const TRIAL_PARAMS = /trial accounts have limited parameter access/i;

export async function placeCall(account: TwilioAccount, to: string, script: string | CallScript, doFetch: typeof fetch = fetch): Promise<CallOutcome> {
  const s: CallScript = typeof script === 'string' ? { twiml: script } : script;
  const what: Record<string, string> = 'url' in s ? { Url: s.url } : { Twiml: s.twiml };
  const first = await postCall(account, { To: to, From: account.from, ...what, Timeout: String(RING_S), TimeLimit: String(TIME_LIMIT_S) }, doFetch);
  // A trial account may refuse the ring and length limits: try once more with only what it accepts.
  if (!first.ok && TRIAL_PARAMS.test(first.message)) return postCall(account, { To: to, From: account.from, ...what }, doFetch);
  return first;
}

async function postCall(account: TwilioAccount, params: Record<string, string>, doFetch: typeof fetch): Promise<CallOutcome> {
  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(account.accountSid)}/Calls.json`;
  const body = new URLSearchParams(params);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
      signal: ac.signal,
    });
    const json = (await res.json().catch(() => null)) as { sid?: unknown; code?: unknown; message?: unknown } | null;
    if (res.ok && typeof json?.sid === 'string') return { ok: true, sid: json.sid };
    const code = typeof json?.code === 'number' ? json.code : null;
    const message = typeof json?.message === 'string' ? json.message : `Twilio answered ${res.status}.`;
    return { ok: false, code, message: explain(code, message) };
  } catch {
    return { ok: false, code: null, message: 'Twilio did not answer in time.' };
  } finally {
    clearTimeout(timer);
  }
}
