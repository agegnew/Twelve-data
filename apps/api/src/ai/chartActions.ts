// "Talk to the chart": workspace actions the analyst writes as directive lines at the end of a reply, like drawings.
// The service checks each line's form and drops what it cannot read; the browser applies the rest, checking them
// against what the workspace offers (loaded symbols, intervals, indicator limits). Prices must be verifiable numbers
// (a fact, an observed price, or a number the person gave), exactly as for drawings.
import { AGENT_MAX_ACTIONS, type AgentAction } from '@trace/contracts';
import { normalizePhone, phoneInMessage } from '../phone/numbers.ts';
import { barRef, type Ctx, priceOf } from './chartDraw.ts';

const ACTION = /^[ \t]*@(show|interval|indicator|zoom|alert|scan|echoes|phone|call|remind)\b[ \t]*(.*)$/gim;
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9./:-]{0,31}$/;
const INTERVAL_ALIASES: Record<string, string> = {
  '1m': '1min', '1min': '1min', '1minute': '1min',
  '5m': '5min', '5min': '5min', '5minutes': '5min',
  '15m': '15min', '15min': '15min', '15minutes': '15min',
  '1h': '1h', '60m': '1h', '60min': '1h', '1hour': '1h', hourly: '1h',
  '1d': '1day', '1day': '1day', daily: '1day', '1D': '1day',
};
const INDICATORS: Record<string, 'sma' | 'ema' | 'bbands' | 'rsi' | 'volume'> = {
  sma: 'sma', ma: 'sma', ema: 'ema', bb: 'bbands', bbands: 'bbands', bollinger: 'bbands', rsi: 'rsi', volume: 'volume', vol: 'volume',
};

export function normalizeInterval(t: string): string | null {
  return INTERVAL_ALIASES[t] ?? INTERVAL_ALIASES[t.toLowerCase()] ?? null;
}

const int = (t: string | undefined, lo: number, hi: number): number | null => {
  if (!t || !/^\d{1,4}$/.test(t)) return null;
  const v = Number(t);
  return v >= lo && v <= hi ? v : null;
};

function parse(kind: string, rest: string, ctx: Ctx): AgentAction | null {
  const w = rest.split(/\s+/).filter(Boolean);
  switch (kind) {
    case 'show':
    case 'interval': {
      // "@show BTC/USD 1h", "@show 15min", "@interval 1h".
      let symbol: string | null = null;
      let interval: string | null = null;
      for (const t of w.slice(0, 2)) {
        const iv = normalizeInterval(t);
        if (iv) interval = iv;
        else if (kind === 'show' && SYMBOL.test(t) && !symbol) symbol = t.toUpperCase();
        else return null;
      }
      return symbol || interval ? { kind: 'series', symbol, interval } : null;
    }
    case 'indicator': {
      // "@indicator add sma 50", "@indicator remove rsi", "@indicator add bb 20 2".
      const op = w[0]?.toLowerCase();
      const ind = INDICATORS[w[1]?.toLowerCase() ?? ''];
      if ((op !== 'add' && op !== 'remove') || !ind) return null;
      const period = ind === 'volume' ? null : int(w[2], 2, 500);
      if (w[2] && ind !== 'volume' && period === null) return null;
      const k = ind === 'bbands' && w[3] && /^\d{1,2}(?:\.\d)?$/.test(w[3]) ? w[3] : null;
      return { kind: 'indicator', op, indicator: ind, period, k };
    }
    case 'zoom': {
      // "@zoom last-120" (the latest 120 candles), "@zoom all", "@zoom latest", "@zoom <bar>".
      const t = w[0]?.toLowerCase() ?? '';
      if (t === 'all' || t === 'fit') return { kind: 'zoom', to: 'all', bars: null, barId: null };
      if (t === 'latest' || t === 'now' || t === 'last') return { kind: 'zoom', to: 'latest', bars: null, barId: null };
      const lastN = /^last-?(\d{1,4})$/.exec(t);
      if (lastN) {
        const n = int(lastN[1], 10, 5000);
        return n ? { kind: 'zoom', to: 'bars', bars: n, barId: null } : null;
      }
      const i = barRef(w[0], ctx);
      return i !== null && i < ctx.bars.length ? { kind: 'zoom', to: 'bar', bars: null, barId: ctx.bars[i]!.id } : null;
    }
    case 'alert':
    case 'call': {
      // "@alert <price> label"; "@call <price> label" is the same alert that also phones the person.
      const price = w[0] ? priceOf(w[0], ctx.bars.length - 1, ctx) : null;
      if (!price) return null;
      const label = w.slice(1).join(' ').replace(/[{}<>@]/g, '').trim().slice(0, 40) || 'Alert';
      return { kind, price, label };
    }
    case 'phone': {
      // "@phone +971 50 123 4567": only a number the person wrote or said in this conversation (this message or an
      // earlier one of theirs), never one the model made up or read in its own earlier answers.
      const number = normalizePhone(rest.replace(/[^\d+]/g, ''));
      const theirs = !!number && (phoneInMessage(number, ctx.message) || (!!ctx.personEarlier && phoneInMessage(number, ctx.personEarlier)));
      return theirs ? { kind: 'phone', number: number! } : null;
    }
    case 'remind': {
      // "@remind 30m Check the breakout", "@remind 2h Look at gold", "@remind 45 text" (minutes).
      const m = /^(\d{1,4})(m|min|mins|minutes?|h|hr|hrs|hours?)?$/i.exec(w[0] ?? '');
      if (!m) return null;
      const minutes = Number(m[1]) * (/^h/i.test(m[2] ?? '') ? 60 : 1);
      if (minutes < 1 || minutes > 1440) return null;
      const text = w.slice(1).join(' ').replace(/[{}<>@]/g, '').trim().slice(0, 120);
      return { kind: 'remind', minutes, text: text || 'Check the chart' };
    }
    case 'scan': {
      // "@scan", "@scan down", "@scan up 50".
      let direction: 'up' | 'down' = 'up';
      let period: number | null = null;
      for (const t of w.slice(0, 2)) {
        if (t === 'up' || t === 'down') direction = t;
        else if (int(t, 2, 500) !== null) period = int(t, 2, 500);
        else return null;
      }
      return { kind: 'scan', period, direction };
    }
    case 'echoes': {
      // "@echoes", "@echoes 30 20" (window, horizon).
      const window = int(w[0], 10, 120);
      const horizon = int(w[1], 3, 120);
      if ((w[0] && window === null) || (w[1] && horizon === null)) return null;
      return { kind: 'echoes', window, horizon };
    }
  }
  return null;
}

/** Removes action lines from the answer and returns the valid ones (at most AGENT_MAX_ACTIONS, one series switch). */
export function extractActions(answer: string, ctx: Ctx): { text: string; actions: AgentAction[] } {
  const found: Array<[string, string]> = [];
  const text = answer.replace(ACTION, (_m, kind: string, rest: string) => {
    found.push([kind.toLowerCase(), rest.trim()]);
    return '';
  });
  if (!found.length) return { text: answer, actions: [] };
  const actions: AgentAction[] = [];
  for (const [kind, rest] of found) {
    if (actions.length >= AGENT_MAX_ACTIONS) break;
    const a = parse(kind, rest, ctx);
    if (!a) continue;
    if (a.kind === 'series' && actions.some((x) => x.kind === 'series')) continue;
    actions.push(a);
  }
  return { text: text.replace(/\n{3,}/g, '\n\n').trim(), actions };
}
