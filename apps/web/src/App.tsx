import { lazy, Suspense, useEffect } from 'react';
import { closeSettings, openSettings, useRoute } from './ai/navigation.ts';
import { ChartStage } from './components/ChartStage.tsx';
import { Header } from './components/Header.tsx';
import { closeOverlay, currentOverlay, isEditableTarget, matchesKey, openOverlay, toggleOverlay, useOverlay } from './components/hotkeys.ts';
import { InstrumentPalette } from './components/InstrumentPalette.tsx';
import { switchInterval } from './components/IntervalSwitcher.tsx';
import { QuoteStrip } from './components/QuoteStrip.tsx';
import { focusAsk, RightRail } from './components/RightRail.tsx';
import { ShareDialog } from './components/ShareDialog.tsx';
import { ShortcutsOverlay } from './components/ShortcutsOverlay.tsx';
import { StatusBar } from './components/StatusBar.tsx';
import { Sidebar } from './components/Sidebar.tsx';
import { AlertToasts } from './components/AlertToasts.tsx';
import { SignalsBar } from './components/SignalsBar.tsx';
import { INTERVALS } from './format.ts';
import { boot, dismissNotice, useWorkspace } from './state/workspace.ts';
import { useLayout } from './state/layout.ts';

// Separate routes load on demand so the chart's first paint does not wait for them.
const SettingsPage = lazy(() => import('./ai/SettingsPage.tsx').then((m) => ({ default: m.SettingsPage })));
const SharedView = lazy(() => import('./components/SharedView.tsx').then((m) => ({ default: m.SharedView })));

const TITLES = { chart: 'Trace · market investigations', settings: 'Settings · Trace', share: 'Shared snapshot · Trace' } as const;

export function App() {
  const route = useRoute();
  useEffect(() => {
    document.title = TITLES[route];
  }, [route]);
  // A shared link is read-only and token-authorized: it must not create a session or start the live stream.
  if (route === 'share') {
    return (
      <Suspense fallback={<RouteLoading />}>
        <SharedView />
      </Suspense>
    );
  }
  return <Workspace settingsOpen={route === 'settings'} />;
}

function RouteLoading() {
  return (
    <p className="grid h-full place-items-center text-ink-400" role="status">
      Loading…
    </p>
  );
}

// boot() creates the session and starts the stream; it must run once per page even under StrictMode's double effects.
let booted = false;

/** Workspace-wide shortcuts. Chart keys (arrows, +/−, Home, F, I, P) belong to the chart and are handled there. */
function useShellHotkeys(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat) return;
      if (matchesKey(e, { key: 'k', mod: true })) {
        e.preventDefault();
        toggleOverlay('palette');
        return;
      }
      if (currentOverlay() !== null || isEditableTarget(e.target)) return;
      if (matchesKey(e, { key: '?' })) {
        e.preventDefault();
        openOverlay('shortcuts');
      } else if (matchesKey(e, { key: '/' })) {
        e.preventDefault();
        focusAsk();
      } else if (matchesKey(e, { key: ',' })) {
        e.preventDefault();
        openSettings();
      } else {
        const interval = INTERVALS.find((d) => matchesKey(e, { key: d.hotkey }));
        if (!interval) return;
        e.preventDefault();
        switchInterval(interval.label);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}

function Banners() {
  const state = useWorkspace((s) => s.boot);
  const bootError = useWorkspace((s) => s.bootError);
  const notice = useWorkspace((s) => s.notice);
  return (
    <>
      {state === 'error' && (
        <div role="alert" className="border-b border-fall/40 bg-fall/10 px-5 py-2 text-ink-100">
          {bootError}{' '}
          <button type="button" className="ml-2 underline" onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      )}
      {notice && (
        <div role="status" className={`flex items-center gap-3 border-b px-5 py-2 ${notice.tone === 'error' ? 'border-fall/40 bg-fall/10' : 'border-ink-700 bg-ink-850'}`}>
          <span className="text-ink-100">{notice.text}</span>
          <button type="button" className="ml-auto text-ink-300 underline" onClick={dismissNotice}>
            Dismiss
          </button>
        </div>
      )}
    </>
  );
}

function Workspace({ settingsOpen }: { settingsOpen: boolean }) {
  const focus = useLayout((s) => s.focus);
  const overlay = useOverlay();

  useEffect(() => {
    if (booted) return;
    booted = true;
    void boot();
  }, []);

  useEffect(() => {
    if (settingsOpen) closeOverlay();
  }, [settingsOpen]);

  useShellHotkeys(!settingsOpen);

  return (
    <>
      {/* The workspace stays mounted under Settings so the chart viewport and the Ask Trace conversation survive the round trip. */}
      <div className="flex h-full flex-col" inert={settingsOpen} aria-hidden={settingsOpen || undefined}>
        <Header />
        <Banners />
        <div className="flex min-h-0 flex-1">
          <Sidebar />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <main
              className={`grid min-h-0 flex-1 grid-cols-1 gap-3 pr-3 pb-1 max-md:pl-3 sm:pr-4 ${
                focus ? 'grid-rows-1' : 'grid-rows-[minmax(420px,66dvh)_minmax(30rem,auto)] max-sm:grid-rows-[minmax(660px,auto)_minmax(30rem,auto)] max-lg:overflow-y-auto lg:grid-cols-[minmax(0,1fr)_400px] lg:grid-rows-1 2xl:grid-cols-[minmax(0,1fr)_440px]'
              }`}
            >
              <div className="card flex min-h-0 min-w-0 flex-col overflow-hidden">
                <QuoteStrip />
                <ChartStage />
                <SignalsBar />
              </div>
              {!focus && <RightRail />}
            </main>
            <StatusBar />
          </div>
        </div>
        <AlertToasts />
      </div>

      {overlay === 'palette' && <InstrumentPalette onClose={closeOverlay} />}
      {overlay === 'shortcuts' && <ShortcutsOverlay onClose={closeOverlay} />}
      {overlay === 'share' && <ShareDialog onClose={closeOverlay} />}

      {settingsOpen && (
        <div className="fixed inset-0 z-40 overflow-y-auto bg-ink-950">
          <Suspense fallback={<RouteLoading />}>
            <SettingsPage onClose={closeSettings} />
          </Suspense>
        </div>
      )}
    </>
  );
}
