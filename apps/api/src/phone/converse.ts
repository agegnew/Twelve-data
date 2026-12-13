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
      const conversation = providerAdapter(ai.provider).startConversation({ apiKey: ai.apiKey, model: ai.model, history, userMessage: question, timeoutMs, maxRetries: 0, fast: true });
      const result = await conversation.step({ system: systemPrompt(first?.text ?? '', facts), tools: agentTools(false), toolChoice: 'none', signal: AbortSignal.timeout(timeoutMs) });
      if (result.refused) return null;
      const text = speakableAnswer(result.text);
      return text || null;
    } catch {
      return null;
    }
  };
  return { answer, canAnswer };
}
