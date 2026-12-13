// Conversation history sent with each agent turn. Pure: no store, no network, so it is unit-tested directly.
import type { AgentDrawing, AgentHistoryItem } from '@trace/contracts';
import type { ChatItem } from './askStore.ts';

/** Contract caps (AgentTurnRequest.history): at most 12 items of at most 4,000 characters. */
export const MAX_HISTORY = 24;
export const MAX_HISTORY_TEXT = 4000;

/**
 * Earlier turns for the model, oldest first: question/answer pairs only, so roles always alternate and an unanswered
 * question never dangles. Keeps the most recent 6 pairs.
 */
export function buildHistory(items: readonly ChatItem[]): AgentHistoryItem[] {
  const out: AgentHistoryItem[] = [];
  for (const it of items) {
    if (it.kind !== 'answer') continue;
    const q = it.question.trim().slice(0, MAX_HISTORY_TEXT);
    const drew = it.response.drawings?.length ? `\n(${it.response.clearDrawings ? 'cleared the chart, then ' : ''}drew: ${it.response.drawings.map(describeDrawing).join('; ')})` : it.response.clearDrawings ? '\n(cleared the chart)' : '';
    const a = `${it.response.answer.trim()}${drew}`.trim().slice(0, MAX_HISTORY_TEXT);
    if (!q || !a) continue;
    out.push({ role: 'user', text: q }, { role: 'assistant', text: a });
  }
  return out.slice(-MAX_HISTORY);
}

/** One line per drawing, in the same vocabulary the analyst draws with (bar ids and exact prices). */
export function describeDrawing(d: AgentDrawing): string {
  const l = d.label ? ` "${d.label}"` : '';
  switch (d.kind) {
    case 'line':
      return `line ${d.price} ${d.tone}${l}`;
    case 'zone':
      return `zone ${d.from} ${d.to} ${d.tone}${l}`;
    case 'trend':
      return `trend ${d.fromBarId} ${d.fromPrice} ${d.toBarId} ${d.toPrice}${l}`;
    case 'circle':
      return `circle ${d.barId}${d.toBarId ? ` ${d.toBarId}` : ''}${d.low && d.high ? ` ${d.low} ${d.high}` : d.price ? ` ${d.price}` : ''} ${d.tone}${l}`;
    case 'path':
      return `path ${d.points.map((q) => `${q.barId} ${q.price}`).join(' ')} ${d.tone}${l}`;
    case 'box':
      return `box ${d.fromBarId} ${d.toBarId} ${d.low} ${d.high} ${d.tone}${l}`;
    case 'arrow':
      return `arrow ${d.barId} ${d.direction} ${d.tone}${l}`;
    case 'highlight':
      return `highlight ${d.fromBarId} ${d.toBarId} ${d.tone}${l}`;
    case 'text':
      return `text ${d.barId} ${d.price}${l}`;
  }
}
