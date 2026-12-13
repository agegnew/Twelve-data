// Model picker: an ARIA 1.2 combobox over the models the provider reports for this key, with free text as a fallback.
import type { AiModelInfo } from '@trace/contracts';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronIcon } from './icons.tsx';

interface Props {
  id: string;
  value: string;
  onChange: (value: string, picked: boolean) => void;
  models: AiModelInfo[] | null;
  invalid: boolean;
  describedBy: string;
  disabled?: boolean;
}

export function ModelCombobox({ id, value, onChange, models, invalid, describedBy, disabled }: Props) {
  const listId = useId();
  const [open, setOpen] = useState(false);
  // null: the list was opened without typing, so show every model; a string filters by what was typed.
  const [filter, setFilter] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const wrap = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const options = useMemo(() => {
    const all = models ?? [];
    if (filter === null || !filter.trim()) return all;
    const q = filter.trim().toLowerCase();
    return all.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
  }, [models, filter]);

  const canOpen = !!models?.length;
  const expanded = open && canOpen && options.length > 0;

  useEffect(() => {
    if (!expanded || active < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active, expanded]);

  const show = () => {
    if (!canOpen) return;
    setFilter(null);
    const at = (models ?? []).findIndex((m) => m.id === value);
    setActive(at >= 0 ? at : 0);
    setOpen(true);
  };
  const choose = (m: AiModelInfo) => {
    onChange(m.id, true);
    setOpen(false);
    setFilter(null);
  };

  return (
    <div
      ref={wrap}
      className="relative"
      onBlur={(e) => {
        if (!wrap.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <div className="flex">
        <input
          id={id}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={listId}
          aria-activedescendant={expanded && active >= 0 && options[active] ? `${listId}-${active}` : undefined}
          aria-invalid={invalid}
          aria-describedby={describedBy}
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          placeholder="Type a model id"
          disabled={disabled}
          value={value}
          onChange={(e) => {
            onChange(e.target.value, false);
            setFilter(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              if (!expanded) show();
              else setActive((i) => Math.min(options.length - 1, i + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              if (expanded) setActive((i) => Math.max(0, i - 1));
            } else if (e.key === 'Enter' && expanded && options[active]) {
              e.preventDefault();
              choose(options[active]);
            } else if (e.key === 'Escape' && expanded) {
              // Close only the list; the page-level Escape (back to chart) must not fire as well.
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          }}
          className={`num min-h-10 w-full rounded-l-md border bg-ink-800 px-3 font-code text-[13px] text-ink-100 placeholder:font-sans placeholder:text-ink-400 hover:border-ink-600 disabled:opacity-60 ${invalid ? 'border-fall' : 'border-ink-700'}`}
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label="Show models"
          disabled={!canOpen || disabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => (expanded ? setOpen(false) : show())}
          className="grid w-10 shrink-0 place-items-center rounded-r-md border border-l-0 border-ink-700 bg-ink-800 text-ink-300 hover:bg-ink-700 disabled:opacity-40"
        >
          <ChevronIcon />
        </button>
      </div>
      {expanded && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Models"
          className="absolute inset-x-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-md border border-ink-700 bg-ink-850 py-1 shadow-xl shadow-black/40"
        >
          {options.map((m, i) => (
            <li
              key={m.id}
              id={`${listId}-${i}`}
              data-index={i}
              role="option"
              aria-selected={m.id === value}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(m)}
              className={`flex cursor-pointer items-center justify-between gap-3 px-3 py-2 ${i === active ? 'bg-ink-700' : ''}`}
            >
              <span className="min-w-0">
                <span className={`block truncate font-code text-[13px] ${m.id === value ? 'text-ink-100' : 'text-ink-300'}`}>{m.id}</span>
                {m.label && m.label !== m.id && <span className="block truncate text-2xs text-ink-400">{m.label}</span>}
              </span>
              {m.recommended && <span className="shrink-0 rounded border border-rise/40 px-1.5 text-2xs text-rise">Recommended</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
