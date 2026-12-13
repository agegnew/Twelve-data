/**
 * Test hooks for the headless checks (scripts/headless). They exist only in development builds, or when the page is
 * opened with ?debug: a production page puts no market data or chart internals on globals. (Anyone can still read a
 * page's memory and pixels with devtools; this keeps the data out of casual reach, it is not protection.)
 */
export const DEBUG_HOOKS = import.meta.env.DEV || (typeof location !== 'undefined' && new URLSearchParams(location.search).has('debug'));

export function exposeForTests(hooks: Record<string, unknown>): void {
  if (DEBUG_HOOKS) Object.assign(globalThis, hooks);
}
