/// <reference lib="webworker" />
// Chart indicator maths off the main thread. Messages only update bookkeeping; the engine work runs in small steps
// between messages, so a burst of ticks merges into one recompute instead of queueing one per tick.
import { IndicatorScheduler, type IndicatorJob } from './indicatorScheduler.ts';

const scheduler = new IndicatorScheduler();
let timer: ReturnType<typeof setTimeout> | null = null;
let timerDue = Infinity;

function pump() {
  timer = null;
  timerDue = Infinity;
  for (const result of scheduler.step()) (self as unknown as Worker).postMessage(result);
  schedule();
}

function schedule() {
  const wait = scheduler.nextDueIn();
  if (wait === null) return;
  const due = performance.now() + wait;
  if (timer !== null && timerDue <= due) return;
  if (timer !== null) clearTimeout(timer);
  timerDue = due;
  // A macrotask, not a microtask: queued messages must be able to run (and merge) between steps.
  timer = setTimeout(pump, wait);
}

self.onmessage = (ev: MessageEvent<IndicatorJob>) => {
  scheduler.accept(ev.data);
  schedule();
};
