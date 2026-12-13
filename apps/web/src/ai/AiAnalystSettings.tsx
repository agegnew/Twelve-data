// Settings → AI analyst: choose a provider, bring a key (or use the server's), pick a model, test it, save it.
// The typed key lives only in this component's state until it is saved, and is cleared right after.
import { AiModelId, AiSettingsUpdate, type AiKeySource, type AiModelInfo, type AiProvider, type AiSettingsView } from '@trace/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { useWorkspace } from '../state/workspace.ts';
import { aiApi, isAbort, problemOf } from './aiApi.ts';
import { isConfigured, loadAiSettings, setAiSettings, useAiSettings } from './aiStore.ts';
import { canReadClipboard, readClipboardText } from './clipboard.ts';
import { EyeIcon, EyeOffIcon, ExternalIcon } from './icons.tsx';
import { ModelCombobox } from './ModelCombobox.tsx';
import { pickServerModel, serverModelChoices } from './serverModels.ts';
import { fmtLatency, PROVIDER_INFO, PROVIDER_ORDER } from './providers.ts';

const keySchema = AiSettingsUpdate.shape.apiKey;

type KeyCheck = { ok: true; value: string } | { ok: false; error: string | null; shortOnly: boolean };

/** Same rule the server applies (the contract's ApiKeyInput): 8 to 512 printable ASCII characters, no spaces. */
function checkKey(raw: string): KeyCheck {
  const v = raw.trim();
  if (!v) return { ok: false, error: null, shortOnly: false };
  const r = keySchema.safeParse(v);
  if (r.success && r.data) return { ok: true, value: r.data };
  const issue = r.success ? undefined : r.error.issues[0];
  if (issue?.code === 'too_big') return { ok: false, error: 'That key is too long (512 characters at most).', shortOnly: false };
  return { ok: false, error: issue?.message ?? 'That does not look like an API key.', shortOnly: issue?.code === 'too_small' };
}

function hasServerKey(saved: AiSettingsView | null, p: AiProvider) {
  return saved?.serverProviders.find((s) => s.provider === p) ?? null;
}

function sourceFor(saved: AiSettingsView | null, p: AiProvider): AiKeySource {
  const server = !!hasServerKey(saved, p);
  if (saved?.provider === p && saved.keySource !== 'none') return saved.keySource === 'server' && !server ? 'own' : saved.keySource;
  return server ? 'server' : 'own';
}

function modelFor(saved: AiSettingsView | null, p: AiProvider): string {
  if (saved?.provider === p && saved.model) return saved.model;
  return hasServerKey(saved, p)?.defaultModel ?? '';
}

/** Keeps a model the live list contains, else the provider's recommendation; never preselects an id the list lacks. */
function pickModel(current: string, list: AiModelInfo[], fallback: string | null): string {
  const ids = new Set(list.map((m) => m.id));
  if (current && ids.has(current)) return current;
  const rec = list.find((m) => m.recommended);
  if (rec) return rec.id;
  if (fallback && ids.has(fallback)) return fallback;
  return current;
}

type Credential = { provider: AiProvider; keySource: AiKeySource; apiKey?: string };
type ModelsState = { phase: 'idle' } | { phase: 'loading' } | { phase: 'ready'; list: AiModelInfo[] } | { phase: 'error'; code: string; message: string };
type TestState = { phase: 'idle' } | { phase: 'running' } | { phase: 'ok'; model: string; latencyMs: number; message: string } | { phase: 'fail'; message: string };
type SaveState = { phase: 'idle' } | { phase: 'saving' } | { phase: 'done'; message: string } | { phase: 'error'; message: string };

const btnPrimary = 'min-h-10 rounded-md bg-mark px-4 font-medium text-ink-950 hover:bg-[#d6f98f] disabled:opacity-50';
const btnSecondary = 'min-h-10 rounded-md border border-ink-600 px-4 text-ink-100 hover:bg-ink-800 disabled:opacity-50';

export function AiAnalystSettings() {
  const boot = useWorkspace((s) => s.boot);
  const bootError = useWorkspace((s) => s.bootError);
  const phase = useAiSettings((s) => s.phase);
  const message = useAiSettings((s) => s.message);
  const saved = useAiSettings((s) => s.settings);

  useEffect(() => {
    if (boot === 'ready') void loadAiSettings({ force: true });
  }, [boot]);

  if (boot === 'error') return <p className="text-fall">{bootError ?? 'Trace could not start a session.'} Reload the page to try again.</p>;
  if (phase === 'unavailable') {
    return <p className="rounded-md border border-ink-700 bg-ink-850 px-4 py-3 text-ink-300">The AI analyst is not available on this server yet. Charts, rules, evidence and the agent API work without it.</p>;
  }
  if (phase === 'error') {
    return (
      <div className="flex flex-wrap items-center gap-3 text-fall" role="alert">
        <span>{message}</span>
        <button type="button" className={btnSecondary} onClick={() => void loadAiSettings({ force: true })}>
          Try again
        </button>
      </div>
    );
  }
  if (phase !== 'ready' || !saved) {
    return (
      <div className="space-y-3" aria-busy="true">
        <p className="sr-only">Loading AI settings…</p>
        <div className="h-5 w-64 animate-pulse rounded bg-ink-800" />
        <div className="grid gap-2 sm:grid-cols-3">
          {PROVIDER_ORDER.map((p) => (
            <div key={p} className="h-16 animate-pulse rounded-lg bg-ink-850" />
          ))}
        </div>
      </div>
    );
  }
  return <AnalystForm saved={saved} />;
}

function StatusLine({ saved }: { saved: AiSettingsView }) {
  if (!isConfigured(saved)) {
    return (
      <p className="flex items-center gap-2 text-ink-300">
        <span className="h-2 w-2 rounded-full bg-ink-400" aria-hidden="true" />
        Not connected. Ask Trace needs a provider, a model and a key.
      </p>
    );
  }
  const via = saved.keySource === 'server' ? 'server key' : `your key ${saved.keyHint ?? ''}`.trim();
  return (
    <p className="flex flex-wrap items-center gap-x-2 text-ink-300">
      <span className="h-2 w-2 rounded-full bg-rise" aria-hidden="true" />
      <span className="text-ink-100">Connected</span>
      <span>
        {PROVIDER_INFO[saved.provider].label} · <span className="font-code text-[13px]">{saved.model}</span> · {via}
      </span>
    </p>
  );
}

function AnalystForm({ saved }: { saved: AiSettingsView }) {
  const uid = useId();
  const [provider, setProvider] = useState<AiProvider>(() => saved.provider ?? 'gemini');
  const [keySource, setKeySource] = useState<AiKeySource>(() => sourceFor(saved, saved.provider ?? 'gemini'));
  const [keyText, setKeyText] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [model, setModel] = useState(() => modelFor(saved, saved.provider ?? 'gemini'));
  const modelTouched = useRef(false);
  const [models, setModels] = useState<ModelsState>({ phase: 'idle' });
  const [test, setTest] = useState<TestState>({ phase: 'idle' });
  const [save, setSave] = useState<SaveState>({ phase: 'idle' });
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const removeButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const testAbort = useRef<AbortController | null>(null);
  useEffect(() => () => testAbort.current?.abort(), []);

  const info = PROVIDER_INFO[provider];
  const serverEntry = hasServerKey(saved, provider);
  const storedOwnKey = saved.provider === provider && saved.keySource === 'own' && !!saved.keyHint;
  const showStored = keySource === 'own' && storedOwnKey && !replacing;
  const keyCheck = checkKey(keyText);
  const typedKey = keySource === 'own' && keyCheck.ok ? keyCheck.value : null;
  const credential: Credential | null =
    keySource === 'server'
      ? serverEntry
        ? { provider, keySource: 'server' }
        : null
      : typedKey
        ? { provider, keySource: 'own', apiKey: typedKey }
        : !keyText.trim() && storedOwnKey
          ? { provider, keySource: 'own' }
          : null;
  const credKey = credential ? `${credential.provider}|${credential.keySource}|${credential.apiKey ?? 'stored'}` : '';
  const serverDefault = keySource === 'server' ? (serverEntry?.defaultModel ?? null) : null;
  const modelTrim = model.trim();
  // The shared key runs only the operator's default and the models the server lists for it; until the list arrives
  // (or when it cannot be loaded) only the default is offered.
  const serverChoices = keySource === 'server' ? serverModelChoices(models.phase === 'ready' ? models.list : null, serverDefault) : null;
  const modelValid = AiModelId.safeParse(modelTrim).success && (!serverChoices || serverChoices.some((m) => m.id === modelTrim));
  const rejectedMessage = models.phase === 'error' && models.code === 'AI_KEY_REJECTED' ? models.message : null;
  const keyRejected = rejectedMessage !== null;
  const keyError = keyCheck.ok ? rejectedMessage : keyCheck.error && (!keyCheck.shortOnly || keyTouched) ? keyCheck.error : null;
  const dirty = saved.provider !== provider || saved.model !== modelTrim || saved.keySource !== keySource || !!typedKey;
  const canSave = !!credential && modelValid && dirty && save.phase !== 'saving';
  const canTest = !!credential && modelValid && test.phase !== 'running';

  // Model list: right away for a server or stored key, 600 ms after a valid key stops changing.
  useEffect(() => {
    if (!credential) {
      setModels({ phase: 'idle' });
      return;
    }
    const ac = new AbortController();
    const timer = window.setTimeout(
      () => {
        setModels({ phase: 'loading' });
        aiApi.models(credential, ac.signal).then(
          (res) => {
            setModels({ phase: 'ready', list: res.models });
            if (credential.keySource === 'server') setModel((cur) => pickServerModel(cur, serverModelChoices(res.models, serverDefault), serverDefault));
            else if (!modelTouched.current) setModel((cur) => pickModel(cur, res.models, serverDefault));
          },
          (err: unknown) => {
            if (isAbort(err)) return;
            const p = problemOf(err, 'This server cannot list models yet. Type a model id instead.');
            setModels({ phase: 'error', code: p.code, message: p.message });
            if (credential.keySource === 'server') setModel((cur) => pickServerModel(cur, serverModelChoices(null, serverDefault), serverDefault));
            else if (!modelTouched.current && serverDefault) setModel((cur) => cur || serverDefault);
          },
        );
      },
      credential.apiKey ? 600 : 0,
    );
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
    // credKey captures every input of `credential`; re-running on object identity would refetch on each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credKey]);

  useEffect(() => {
    if (confirmRemove) confirmButton.current?.focus();
  }, [confirmRemove]);

  const resetResults = () => {
    testAbort.current?.abort();
    setTest({ phase: 'idle' });
    setSave({ phase: 'idle' });
  };

  const chooseProvider = (p: AiProvider) => {
    if (p === provider) return;
    setProvider(p);
    setKeySource(sourceFor(saved, p));
    setKeyText('');
    setKeyTouched(false);
    setShowKey(false);
    setReplacing(false);
    setPasteNote(null);
    setConfirmRemove(false);
    setModel(modelFor(saved, p));
    modelTouched.current = false;
    resetResults();
  };

  const onKeyChange = (v: string) => {
    setKeyText(v);
    setPasteNote(null);
    resetResults();
  };

  const paste = async () => {
    const text = await readClipboardText();
    keyInput.current?.focus();
    if (text === null) {
      setPasteNote('The browser did not allow reading the clipboard. Paste into the field with Ctrl+V (⌘V on a Mac).');
      return;
    }
    onKeyChange(text.trim());
    setKeyTouched(true);
  };

  const runTest = async () => {
    if (!credential || !modelValid) return;
    testAbort.current?.abort();
    const ac = new AbortController();
    testAbort.current = ac;
    setTest({ phase: 'running' });
    try {
      const res = await aiApi.test({ ...credential, keySource: credential.keySource, model: modelTrim }, ac.signal);
      setTest(res.ok ? { phase: 'ok', model: res.model || modelTrim, latencyMs: res.latencyMs, message: res.message } : { phase: 'fail', message: res.message || 'The provider did not accept the test call.' });
    } catch (err) {
      if (isAbort(err)) return;
      setTest({ phase: 'fail', message: problemOf(err, 'This server cannot test connections yet.').message });
    }
  };

  const runSave = async () => {
    if (!canSave || !credential) return;
    setSave({ phase: 'saving' });
    try {
      const body: AiSettingsUpdate = { provider, model: modelTrim, keySource, ...(typedKey ? { apiKey: typedKey } : {}) };
      const res = await aiApi.saveSettings(body);
      setAiSettings(res.settings);
      // The key is now only on the server; drop every copy the page holds.
      setKeyText('');
      setShowKey(false);
      setReplacing(false);
      setKeyTouched(false);
      setSave({ phase: 'done', message: `Saved. Ask Trace now uses ${info.label} · ${res.settings.model ?? modelTrim}.` });
    } catch (err) {
      setSave({ phase: 'error', message: problemOf(err, 'This server cannot save AI settings yet.').message });
    }
  };

  const runRemove = async () => {
    setRemoving(true);
    try {
      const res = await aiApi.removeSettings();
      if (res?.settings) setAiSettings(res.settings);
      else await loadAiSettings({ force: true });
      const next = useAiSettings.getState().settings;
      setConfirmRemove(false);
      setReplacing(false);
      setKeyText('');
      setKeySource(sourceFor(next, provider));
      modelTouched.current = false;
      setModel(modelFor(next, provider));
      setTest({ phase: 'idle' });
      setSave({ phase: 'done', message: 'Key removed from this browser session.' });
      window.setTimeout(() => keyInput.current?.focus(), 0);
    } catch (err) {
      setSave({ phase: 'error', message: problemOf(err).message });
    } finally {
      setRemoving(false);
    }
  };

  const keyHelpId = `${uid}-key-help`;
  const keyErrId = `${uid}-key-err`;
  const modelHelpId = `${uid}-model-help`;

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        void runSave();
      }}
    >
      <StatusLine saved={saved} />

      <fieldset>
        <legend className="mb-2 font-medium text-ink-100">Provider</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {PROVIDER_ORDER.map((p) => {
            const pi = PROVIDER_INFO[p];
            const selected = p === provider;
            const sub = saved.provider === p && isConfigured(saved) ? 'In use' : hasServerKey(saved, p) ? 'Server key available' : 'Your own key';
            return (
              <label
                key={p}
                className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2.5 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-mark ${selected ? 'border-mark/70 bg-mark/10' : 'border-ink-700 bg-ink-850 hover:border-ink-600'}`}
              >
                <input type="radio" name={`${uid}-provider`} value={p} checked={selected} onChange={() => chooseProvider(p)} className="sr-only" />
                <span aria-hidden="true" className={`grid h-8 w-8 shrink-0 place-items-center rounded-md text-[15px] font-semibold ${selected ? 'bg-mark text-ink-950' : 'bg-ink-700 text-ink-300'}`}>
                  {pi.monogram}
                </span>
                <span className="min-w-0">
                  <span className="block text-ink-100">{pi.label}</span>
                  <span className="block text-2xs text-ink-400">{sub}</span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>

      {serverEntry && (
        <fieldset>
          <legend className="mb-2 font-medium text-ink-100">Key</legend>
          <div className="flex flex-wrap gap-2">
            {(['own', 'server'] as const).map((src) => (
              <label
                key={src}
                className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-mark ${keySource === src ? 'border-mark/70 bg-mark/10 text-ink-100' : 'border-ink-700 text-ink-300 hover:border-ink-600'}`}
              >
                <input
                  type="radio"
                  name={`${uid}-source`}
                  value={src}
                  checked={keySource === src}
                  onChange={() => {
                    setKeySource(src);
                    if (src === 'server') {
                      // Only the shared key's own models are allowed: start from the saved one or the default.
                      modelTouched.current = false;
                      setModel(saved.provider === provider && saved.keySource === 'server' && saved.model ? saved.model : (serverEntry.defaultModel ?? ''));
                    } else if (!modelTouched.current) setModel(modelFor(saved, provider));
                    resetResults();
                  }}
                  className="accent-mark"
                />
                {src === 'own' ? 'Your own key' : 'Server key'}
              </label>
            ))}
          </div>
          {keySource === 'server' && (
            <p className="mt-2 text-ink-400">
              This Trace server provides a {info.label} key, so you can ask without your own.
              {serverEntry.defaultModel && (
                <>
                  {' '}
                  Default model: <span className="font-code text-[13px] text-ink-300">{serverEntry.defaultModel}</span>.
                </>
              )}
            </p>
          )}
        </fieldset>
      )}

      {keySource === 'own' &&
        (showStored ? (
          <div className="space-y-3">
            <p className="text-ink-300">
              <span className="font-code text-[13px] text-ink-100">Key {saved.keyHint}</span> · encrypted on the server for this browser session
            </p>
            {rejectedMessage && <p className="text-fall">{rejectedMessage} Replace the key to keep using {info.label}.</p>}
            {confirmRemove ? (
              <div
                role="group"
                aria-label="Confirm removing the key"
                className="space-y-3 rounded-md border border-fall/40 bg-fall/10 px-4 py-3"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setConfirmRemove(false);
                    window.setTimeout(() => removeButton.current?.focus(), 0);
                  }
                }}
              >
                <p className="text-ink-100">Remove the stored key? Ask Trace stops answering until you add a key again.</p>
                <div className="flex flex-wrap gap-2">
                  <button ref={confirmButton} type="button" disabled={removing} onClick={() => void runRemove()} className="min-h-10 rounded-md bg-fall px-4 font-medium text-ink-950 hover:bg-[#e48a84] disabled:opacity-60">
                    {removing ? 'Removing…' : 'Remove key'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmRemove(false);
                      window.setTimeout(() => removeButton.current?.focus(), 0);
                    }}
                    className={btnSecondary}
                  >
                    Keep key
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setReplacing(true);
                    resetResults();
                    window.setTimeout(() => keyInput.current?.focus(), 0);
                  }}
                  className={btnSecondary}
                >
                  Replace key
                </button>
                <button ref={removeButton} type="button" onClick={() => setConfirmRemove(true)} className="min-h-10 rounded-md border border-fall/50 px-4 text-fall hover:bg-fall/10">
                  Remove key
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <label htmlFor={`${uid}-key`} className="font-medium text-ink-100">
                {info.label} API key
              </label>
              <a href={info.keyUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-mark hover:underline">
                Get a key in {info.keyConsole}
                <ExternalIcon size={13} />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </div>
            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
                <input
                  ref={keyInput}
                  id={`${uid}-key`}
                  type={showKey ? 'text' : 'password'}
                  value={keyText}
                  onChange={(e) => onKeyChange(e.target.value)}
                  onBlur={() => setKeyTouched(true)}
                  autoComplete="off"
                  spellCheck={false}
                  autoCapitalize="none"
                  autoCorrect="off"
                  data-1p-ignore="true"
                  data-lpignore="true"
                  placeholder={`Paste your ${info.short} key`}
                  aria-invalid={!!keyError}
                  aria-describedby={`${keyHelpId}${keyError ? ` ${keyErrId}` : ''}`}
                  className={`min-h-10 w-full rounded-md border bg-ink-800 py-2 pl-3 pr-11 font-code text-[13px] text-ink-100 placeholder:font-sans placeholder:text-ink-400 hover:border-ink-600 ${keyError ? 'border-fall' : 'border-ink-700'}`}
                />
                <button
                  type="button"
                  onClick={() => setShowKey((s) => !s)}
                  aria-pressed={showKey}
                  aria-label={showKey ? 'Hide key' : 'Show key'}
                  className="absolute right-1 top-1/2 grid h-8 w-9 -translate-y-1/2 place-items-center rounded text-ink-400 hover:bg-ink-700 hover:text-ink-100"
                >
                  {showKey ? <EyeOffIcon /> : <EyeIcon />}
                </button>
              </div>
              {canReadClipboard() && (
                <button type="button" onClick={() => void paste()} className={btnSecondary}>
                  Paste
                </button>
              )}
              {replacing && (
                <button
                  type="button"
                  onClick={() => {
                    setReplacing(false);
                    setKeyText('');
                    resetResults();
                  }}
                  className={btnSecondary}
                >
                  Cancel
                </button>
              )}
            </div>
            {keyError && (
              <p id={keyErrId} className="text-fall">
                {keyError}
              </p>
            )}
            {pasteNote && <p className="text-warn">{pasteNote}</p>}
            <p id={keyHelpId} className="text-2xs leading-5 text-ink-400">
              Your key goes over HTTPS to Trace, is stored encrypted for this browser session, and is used only to call the provider you chose. It is never shown again or written to logs.
            </p>
          </div>
        ))}

      <div className="space-y-2">
        <label htmlFor={`${uid}-model`} className="block font-medium text-ink-100">
          Model
        </label>
        {serverChoices ? (
          <select
            id={`${uid}-model`}
            value={serverChoices.some((m) => m.id === modelTrim) ? modelTrim : ''}
            onChange={(e) => {
              modelTouched.current = true;
              setModel(e.target.value);
              resetResults();
            }}
            disabled={serverChoices.length === 0}
            aria-describedby={modelHelpId}
            className="min-h-10 w-full rounded-md border border-ink-700 bg-ink-800 px-3 font-code text-[13px] text-ink-100 hover:border-ink-600 disabled:opacity-60"
          >
            {!serverChoices.some((m) => m.id === modelTrim) && (
              <option value="" disabled>
                {serverChoices.length ? 'Choose a model' : 'No model available'}
              </option>
            )}
            {serverChoices.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id}
                {m.id === serverDefault ? ' (default)' : m.recommended ? ' (recommended)' : ''}
              </option>
            ))}
          </select>
        ) : (
          <ModelCombobox
            id={`${uid}-model`}
            value={model}
            onChange={(v) => {
              modelTouched.current = true;
              setModel(v);
              resetResults();
            }}
            models={models.phase === 'ready' ? models.list : null}
            invalid={!!modelTrim && !modelValid}
            describedBy={modelHelpId}
          />
        )}
        <p id={modelHelpId} className="text-2xs leading-5 text-ink-400" aria-live="polite">
          {serverChoices ? (
            models.phase === 'loading' ? (
              `Loading the models the server's ${info.label} key offers…`
            ) : models.phase === 'error' ? (
              <span className="text-warn">
                Could not load the server key's models: {models.message}{' '}
                {serverDefault ? 'Only its default model can be used now.' : 'No model can be used with the server key now.'}
              </span>
            ) : (
              serverChoices.length === 0
                ? 'No model can be used with the server key now. Use your own key.'
                : `The server key runs only ${serverChoices.length === 1 ? 'this model' : `these ${serverChoices.length} models`}. Use your own key for any other.`
            )
          ) : modelTrim && !modelValid ? (
            <span className="text-fall">Not a valid model id: letters, digits and . _ : / - only.</span>
          ) : models.phase === 'loading' ? (
            `Loading the models your key can use from ${info.label}…`
          ) : models.phase === 'ready' ? (
            models.list.length ? `${models.list.length} models from ${info.label}. Pick one, or type a model id.` : `${info.label} listed no models this key can use for chat. Type a model id.`
          ) : models.phase === 'error' && !(keyRejected && keySource === 'own') ? (
            <span className="text-warn">Could not load models: {models.message}</span>
          ) : keySource === 'own' && !credential ? (
            'Add a key to load the models it can use, or type a model id.'
          ) : (
            'Pick a model, or type a model id.'
          )}
        </p>
      </div>

      <div className="space-y-3 border-t border-ink-800 pt-5">
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => void runTest()} disabled={!canTest} className={btnSecondary}>
            {test.phase === 'running' ? 'Testing…' : 'Test connection'}
          </button>
          <button type="submit" disabled={!canSave} className={btnPrimary}>
            {save.phase === 'saving' ? 'Saving…' : typedKey ? 'Save key' : 'Save'}
          </button>
        </div>
        <div aria-live="polite" className="space-y-1">
          {test.phase === 'running' && <p className="text-ink-400">Making one real call to {info.label} that asks the model to use a tool…</p>}
          {test.phase === 'ok' && (
            <p className="text-rise">
              Connected · <span className="font-code text-[13px]">{test.model}</span> · <span className="num">{fmtLatency(test.latencyMs)}</span>
              {test.message && <span className="text-ink-400"> · {test.message}</span>}
            </p>
          )}
          {test.phase === 'fail' && <p className="text-fall">{test.message}</p>}
          {save.phase === 'done' && <p className="text-ink-300">{save.message}</p>}
          {save.phase === 'error' && <p className="text-fall">{save.message}</p>}
        </div>
      </div>
    </form>
  );
}
