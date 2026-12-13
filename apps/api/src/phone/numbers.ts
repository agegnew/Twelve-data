// Phone numbers: one normal form (E.164, "+" and 8 to 15 digits), a masked form for screens, logs and the AI, and
// the check that a number the AI wants to save really came from the person's own message.

/** "+971 50-012 3456", "00971500123456" → "+971500123456". Null when it is not an international number. */
export function normalizePhone(raw: string): string | null {
  let t = raw.trim().replace(/[\s().-]/g, '');
  if (t.startsWith('00')) t = `+${t.slice(2)}`;
  return /^\+[1-9]\d{7,14}$/.test(t) ? t : null;
}

export const last4 = (e164: string): string => e164.slice(-4);

/** "+971500123456" → "+971 ••• 3456": enough to recognise, never the whole number. */
export function maskPhone(e164: string): string {
  const cc = e164.length > 11 ? e164.slice(0, 4) : e164.slice(0, 2);
  return `${cc} ••• ${last4(e164)}`;
}

const WORDS: Record<string, string> = { zero: '0', oh: '0', o: '0', one: '1', two: '2', three: '3', four: '4', for: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };

/**
 * Spoken numbers as digits: voice input arrives as "zero five zero zero one …", sometimes with "double five" or
 * "triple zero". Other words are kept, so ordinary text is unchanged.
 */
export function spokenDigits(text: string): string {
  return text.replace(/\b(?:(double|triple)\s+)?(zero|oh|o|one|two|three|four|for|five|six|seven|eight|nine)\b/gi, (_m, rep: string | undefined, w: string) => {
    const d = WORDS[w.toLowerCase()]!;
    return rep ? d.repeat(rep.toLowerCase() === 'double' ? 2 : 3) : d;
  });
}

/**
 * True when the number appears in the person's message: its last 9 digits (all of them for shorter numbers) occur
 * among the message's digits, so "050 012 3456", "+971500123456" or "zero five zero zero one two three four five sine
 * four" all count, and a number the model made up does not.
 */
export function phoneInMessage(e164: string, message: string): boolean {
  const digits = spokenDigits(message).replace(/\D/g, '');
  const tail = e164.replace(/\D/g, '').slice(-9);
  return tail.length >= 7 && digits.includes(tail);
}
