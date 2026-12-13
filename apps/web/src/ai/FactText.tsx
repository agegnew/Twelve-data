// Renders answer text: a safe markdown subset where engine numbers become chips that light up their bars, evidence ids
// become chips that open the evidence, and numbers the server could not trace to the engine are visibly flagged.
import type { AgentFact } from '@trace/contracts';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { focusBars } from '../state/workspace.ts';
import { parseBlocks, type Inline } from './markdown.ts';
import { displayNumber, tokenize, unitSuffix, type Matcher } from './numbers.ts';

interface TextEnv {
  matcher: Matcher;
  onEvidence: (id: string) => void;
  /** Called when a fact chip is selected; the default only highlights its bars. */
  onFact?: (fact: AgentFact) => void;
}
const Env = createContext<TextEnv | null>(null);

export function FactChip({ fact, written, suffix = '' }: { fact: AgentFact; written?: string; suffix?: string }) {
  const env = useContext(Env);
  const number = displayNumber(written ?? fact.value);
  const shown = { ...number, text: number.text + suffix };
  const exact = `${fact.value}${unitSuffix(fact.unit)}`;
  const hasBars = fact.barIds.length > 0;
  return (
    <button
      type="button"
      onClick={() => (env?.onFact ? env.onFact(fact) : void focusBars(fact.barIds))}
      disabled={!hasBars}
      title={`${fact.label}: ${exact}${hasBars ? '. Select to highlight its bars on the chart.' : ''}`}
      aria-label={`${shown.text}, ${fact.label}, exact value ${exact}${hasBars ? '. Highlight on chart' : ''}`}
      className="num inline rounded px-0.5 text-ink-100 underline decoration-mark/60 decoration-1 underline-offset-4 hover:bg-mark/15 hover:decoration-mark disabled:cursor-default disabled:no-underline"
    >
      {shown.text}
    </button>
  );
}

export function EvidenceChip({ id, onSelect }: { id: string; onSelect: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onSelect(id)}
      title={`Evidence ${id}. Select to show it in the evidence panel.`}
      aria-label={`Evidence ${id}`}
      className="mx-px inline rounded border border-ink-600 bg-ink-800 px-1 font-code text-2xs leading-5 text-ink-300 hover:border-mark/50 hover:text-ink-100"
    >
      {id.length > 14 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id}
    </button>
  );
}

function Tokens({ text }: { text: string }) {
  const env = useContext(Env);
  if (!env) return <>{text}</>;
  const parts = tokenize(text, env.matcher);
  return (
    <>
      {parts.map((p, i) => {
        switch (p.t) {
          case 'text':
            return <span key={i}>{p.v}</span>;
          case 'fact':
            return <FactChip key={i} fact={p.fact} />;
          case 'missing':
            return (
              <span key={i} className="text-ink-400" title={`The answer referred to a fact (${p.id}) this turn did not compute`}>
                (value unavailable)
              </span>
            );
          case 'evd':
            return <EvidenceChip key={i} id={p.id} onSelect={env.onEvidence} />;
          case 'num':
            if (p.fact) return <FactChip key={i} fact={p.fact} written={p.v} suffix={p.suffix} />;
            if (p.unverified) {
              return (
                <span key={i} className="num underline decoration-warn decoration-dotted decoration-2 underline-offset-4" title="Matches no value in the engine results or your question">
                  {p.v}
                  {p.suffix}
                  <span className="sr-only"> (matches no engine value)</span>
                </span>
              );
            }
            return (
              <span key={i} className="num">
                {p.v}
                {p.suffix}
              </span>
            );
        }
      })}
    </>
  );
}

function Inlines({ items }: { items: Inline[] }) {
  return (
    <>
      {items.map((inl, i) =>
        inl.t === 'strong' ? (
          <strong key={i} className="font-semibold text-ink-100">
            <Tokens text={inl.v} />
          </strong>
        ) : inl.t === 'code' ? (
          <code key={i} className="rounded bg-ink-800 px-1 font-code text-[0.92em]">
            <Tokens text={inl.v} />
          </code>
        ) : (
          <Tokens key={i} text={inl.v} />
        ),
      )}
    </>
  );
}

export function RichText({
  text,
  matcher,
  onEvidence,
  onFact,
  className,
}: {
  text: string;
  matcher: Matcher;
  onEvidence: (id: string) => void;
  onFact?: (fact: AgentFact) => void;
  className?: string;
}) {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  const env = useMemo(() => ({ matcher, onEvidence, onFact }), [matcher, onEvidence, onFact]);
  const out: ReactNode[] = blocks.map((b, i) => {
    switch (b.t) {
      case 'h':
        return (
          <p key={i} className="font-medium text-ink-100">
            <Inlines items={b.inl} />
          </p>
        );
      case 'p':
        return (
          <p key={i}>
            {b.lines.map((line, j) => (
              <span key={j}>
                {j > 0 && <br />}
                <Inlines items={line} />
              </span>
            ))}
          </p>
        );
      case 'ul':
        return (
          <ul key={i} className="list-disc space-y-1 pl-5 marker:text-ink-600">
            {b.items.map((item, j) => (
              <li key={j}>
                <Inlines items={item} />
              </li>
            ))}
          </ul>
        );
      case 'ol':
        return (
          <ol key={i} start={b.start} className="list-decimal space-y-1 pl-5 marker:text-ink-400">
            {b.items.map((item, j) => (
              <li key={j}>
                <Inlines items={item} />
              </li>
            ))}
          </ol>
        );
    }
  });
  return (
    <Env.Provider value={env}>
      <div className={`space-y-2 leading-relaxed text-ink-100 ${className ?? ''}`}>{out}</div>
    </Env.Provider>
  );
}
