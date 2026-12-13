// Fixed-window call budgets for Ask Trace. A request is checked against several budgets at once (this session, and
// the operator's shared key across all sessions) and is charged to all of them or to none, so a refusal by one budget
// never spends another. Expired windows are evicted instead of clearing every counter, so a flood of new keys cannot
// reset everyone's count.

export class WindowBudget {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  used(key: string, now = Date.now()): number {
    const w = this.windows.get(key);
    return w && now - w.start < this.windowMs ? w.count : 0;
  }

  charge(key: string, now = Date.now()): void {
    const w = this.windows.get(key);
    if (w && now - w.start < this.windowMs) {
      w.count += 1;
      return;
    }
    this.windows.delete(key);
    this.windows.set(key, { start: now, count: 1 });
    this.evict(now);
  }

  /** Seconds until the key's current window ends (0 when it has none). */
  retryAfterSeconds(key: string, now = Date.now()): number {
    const w = this.windows.get(key);
    return w ? Math.max(0, Math.ceil((w.start + this.windowMs - now) / 1000)) : 0;
  }

  private evict(now: number): void {
    if (this.windows.size <= this.maxKeys) return;
    for (const [k, w] of this.windows) if (now - w.start >= this.windowMs) this.windows.delete(k);
    // Still too many live windows: drop the oldest (Map order is window start order, as windows are re-inserted).
    for (const k of this.windows.keys()) {
      if (this.windows.size <= this.maxKeys) break;
      this.windows.delete(k);
    }
  }
}

export interface BudgetCharge {
  budget: WindowBudget;
  key: string;
  limit: number;
}

/** Charges one unit to every budget, or to none. Returns the first exhausted charge, or null when all were charged. */
export function chargeAll(charges: readonly BudgetCharge[], now = Date.now()): BudgetCharge | null {
  for (const c of charges) if (c.budget.used(c.key, now) >= c.limit) return c;
  for (const c of charges) c.budget.charge(c.key, now);
  return null;
}
