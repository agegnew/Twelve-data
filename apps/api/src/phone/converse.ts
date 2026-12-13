// Talking back on a phone call: the person asks a short question after Trace's message, and their own AI key answers
// in one or two spoken sentences. The only numbers it is given are the engine's facts about the chart (the same
// plain-language summary agents read), so the call says nothing the chart does not show.
import { describeLive, resolveSeries } from '../agentApi.ts';
import { providerAdapter } from '../ai/providers/index.ts';
import type { HistoryTurn } from '../ai/providers/types.ts';
import { agentTools } from '../ai/tools.ts';
import type { Services } from '../routes.ts';
import type { AnswerFn, CanAnswerFn, PhoneTurn } from './callScript.ts';

function systemPrompt(opening: string, facts: string): string {
  return [
    'You are Trace, a market assistant, speaking on a phone call with the person who asked you to call them.',
    `You opened the call by saying: "${opening}"`,
    'Answer their question in one or two short spoken sentences, like a friendly analyst on the phone.',
    'Plain words only: no markdown, lists, symbols, links or emojis. Say a price the way it is written in the facts, never with more digits.',
    'Use only the numbers in the facts below. If they do not cover the question, say so and suggest opening Trace.',
    'Never give financial advice or predictions; describe what the chart shows.',
    '',
    'Facts about their chart, computed by the Trace engine:',
    facts || '(The chart facts are not available right now.)',
  ].join('\n');
}

/** Spoken-friendly text: no markup, no line breaks, bounded. */
export function speakableAnswer(text: string): string {
  return text
    .replace(/\{\{[^}]*\}\}/g, '')
    .replace(/[*_#`>|~[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}

/** Fast models for spoken answers, per provider (the person's own key; their chosen model is the fallback). */
const PHONE_MODEL: Partial<Record<string, string>> = { anthropic: 'claude-haiku-5-5', gemini: 'gemini-3.5-flash-lite' };

export function phoneAnswerer(s: Services): { answer: AnswerFn; canAnswer: CanAnswerFn } {
  const canAnswer: CanAnswerFn = (owner) => {
    try {
      const ai = s.aiSettings.resolve(owner);
      return ai.model !== '' && ai.apiKey !== '';
    } catch {
      return false;
    }
  };
  const answer: AnswerFn = async (owner, seriesKey, question, turns, timeoutMs) => {
    try {
      const ai = s.aiSettings.resolve(owner);
      if (!ai.model) return null;
      let facts = '';
      try {
        const buffer = resolveSeries(s.market, seriesKey ? { seriesKey } : {});
        facts = describeLive(s.market, buffer, { bars: 100, indicators: [] }, s.config.publicOrigin).summary;
      } catch {
        // No loaded series: the model is told the facts are unavailable.
      }
      const [first, ...rest] = turns;
      const history: HistoryTurn[] = rest.map((t: PhoneTurn) => ({ role: t.role, text: t.text }));
      const deadline = Date.now() + timeoutMs;
      const ask = async (model: string) => {
        const left = Math.max(1000, deadline - Date.now());
        const conversation = providerAdapter(ai.provider).startConversation({ apiKey: ai.apiKey, model, history, userMessage: question, timeoutMs: left, maxRetries: 0, fast: true });
        const result = await conversation.step({ system: systemPrompt(first?.text ?? '', facts), tools: agentTools(false), toolChoice: 'none', signal: AbortSignal.timeout(left) });
        return result.refused ? null : speakableAnswer(result.text) || null;
      };
      // A phone answer is one or two spoken sentences: the provider's fast model answers it in a fraction of the time
      // (on the person's own key). If that model is refused, their chosen model answers instead.
      const quick = PHONE_MODEL[ai.provider];
      if (quick && quick !== ai.model) {
        try {
          return await ask(quick);
        } catch (err) {
          if (Date.now() >= deadline - 1500 || (err as { name?: string })?.name === 'TimeoutError') return null;
        }
      }
      return await ask(ai.model);
    } catch {
      return null;
    }
  };
  return { answer, canAnswer };
}
