// What Trace says on the phone. Short on purpose: every call spends trial minutes, and a price is easier to hear
// once and then again at the end. Prices are the exact decimals the service checked, never the browser's text.

const NAMES: Record<string, string> = {
  BTC: 'Bitcoin',
  ETH: 'Ethereum',
  SOL: 'Solana',
  XRP: 'X R P',
  DOGE: 'Dogecoin',
  EUR: 'euro',
  USD: 'dollar',
  GBP: 'pound',
  JPY: 'yen',
  XAU: 'gold',
  XAG: 'silver',
};

/** "BTC/USD" → "Bitcoin dollar", "AAPL" → "A A P L", "DEMO/USD" → "DEMO dollar". */
export function spokenSymbol(symbol: string): string {
  return symbol
    .split(/[/:.-]/)
    .filter(Boolean)
    .map((p) => NAMES[p.toUpperCase()] ?? (p.length <= 4 && /^[A-Z]+$/.test(p) && p !== 'DEMO' ? p.split('').join(' ') : p))
    .join(' ');
}

/** Free text a person or the AI wrote, made safe to speak: letters, digits and plain punctuation, at most 120 characters. */
export function speakable(text: string, max = 120): string {
  return text
    .replace(/[^\p{L}\p{N}\s.,:;!?'%$+/()-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

export function alertSpeech(a: { symbol: string; price: string; label: string; direction: 'up' | 'down'; last: string }): string[] {
  const sym = spokenSymbol(a.symbol);
  const label = speakable(a.label, 60);
  const move = a.direction === 'up' ? 'rose above' : 'fell below';
  return [
    `Hi, this is Trace with your price alert. ${sym} just ${move} ${a.price}. The last price is ${a.last}.${label ? ` Your note: ${label}.` : ''}`,
    `Again, ${sym} ${move} ${a.price}. The alert is now off. Good luck out there.`,
  ];
}

export function reminderSpeech(text: string): string[] {
  const t = speakable(text) || 'You asked me to remind you.';
  return [`Hi, this is Trace with your reminder. ${t}`, `Again: ${t}. Talk soon.`];
}

export const TEST_SPEECH = ['Hi, this is Trace. Phone calls are set up, so I can call you when a price alert triggers or a reminder is due. Bye for now.'];
