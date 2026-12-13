// Header gear for the AI settings page (/settings), with a dot once a provider is connected.
// The ',' shortcut belongs to the shell's hotkeys (App.tsx), which also call openSettings().
import { useEffect } from 'react';
import { useWorkspace } from '../state/workspace.ts';
import { isConfigured, loadAiSettings, useAiSettings } from './aiStore.ts';
import { GearIcon } from './icons.tsx';
import { openSettings } from './navigation.ts';
import { PROVIDER_INFO } from './providers.ts';

/** Header button that opens the AI settings page. */
export function AiSettingsButton() {
  const boot = useWorkspace((s) => s.boot);
  const settings = useAiSettings((s) => s.settings);
  const configured = isConfigured(settings);

  // The settings call needs the session cookie, which exists once the workspace has booted.
  useEffect(() => {
    if (boot === 'ready') void loadAiSettings();
  }, [boot]);

  const label = configured ? `AI settings. Connected to ${PROVIDER_INFO[settings.provider].label}, ${settings.model}` : 'AI settings';
  return (
    <button
      type="button"
      onClick={openSettings}
      aria-label={label}
      title="AI settings (,)"
      className="relative grid h-9 w-9 shrink-0 place-items-center rounded-md border border-ink-600 text-ink-300 hover:bg-ink-800 hover:text-ink-100"
    >
      <GearIcon size={17} />
      {configured && <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-rise ring-2 ring-ink-900" aria-hidden="true" />}
    </button>
  );
}
