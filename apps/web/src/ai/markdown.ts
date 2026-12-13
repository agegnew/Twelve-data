// A deliberately tiny markdown subset for model answers: paragraphs, headings, bullet and numbered lists, **bold** and
// `code`. It produces plain data that React renders as text nodes, so model output can never inject markup.

export type Inline = { t: 'text'; v: string } | { t: 'strong'; v: string } | { t: 'code'; v: string };

export type Block =
  | { t: 'p'; lines: Inline[][] }
  | { t: 'h'; inl: Inline[] }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'ol'; start: number; items: Inline[][] };

type ListBlock = Extract<Block, { t: 'ul' | 'ol' }>;

const HEADING = /^\s{0,3}#{1,6}\s+(.+)$/;
const BULLET = /^\s{0,3}[-*•]\s+(.+)$/;
const NUMBERED = /^\s{0,3}(\d{1,3})[.)]\s+(.+)$/;
const INLINE = /`([^`\n]+)`|\*\*([^*\n]+?)\*\*/g;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let last = 0;
  for (const m of s.matchAll(INLINE)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ t: 'text', v: s.slice(last, at) });
    if (m[1] !== undefined) out.push({ t: 'code', v: m[1] });
    else out.push({ t: 'strong', v: m[2] ?? '' });
    last = at + m[0].length;
  }
  if (last < s.length) out.push({ t: 'text', v: s.slice(last) });
  return out;
}

export function parseBlocks(src: string): Block[] {
  const blocks: Block[] = [];
  let para: Inline[][] | null = null;
  let list: ListBlock | null = null;
  const endPara = () => {
    if (para) blocks.push({ t: 'p', lines: para });
    para = null;
  };
  const endList = () => {
    if (list) blocks.push(list);
    list = null;
  };

  for (const raw of src.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      endPara();
      endList();
      continue;
    }
    let m: RegExpExecArray | null;
    if ((m = HEADING.exec(line))) {
      endPara();
      endList();
      blocks.push({ t: 'h', inl: parseInline(m[1]!.replace(/\s*#+\s*$/, '')) });
      continue;
    }
    if ((m = BULLET.exec(line))) {
      endPara();
      if (list?.t !== 'ul') {
        endList();
        list = { t: 'ul', items: [] };
      }
      list.items.push(parseInline(m[1]!));
      continue;
    }
    if ((m = NUMBERED.exec(line))) {
      endPara();
      if (list?.t !== 'ol') {
        endList();
        list = { t: 'ol', start: Number(m[1]), items: [] };
      }
      list.items.push(parseInline(m[2]!));
      continue;
    }
    // An indented line right after a list item continues that item.
    const current: ListBlock | null = list;
    if (current && /^\s/.test(raw) && current.items.length) {
      current.items[current.items.length - 1]!.push({ t: 'text', v: ' ' }, ...parseInline(line.trim()));
      continue;
    }
    endList();
    (para ??= []).push(parseInline(line.trim()));
  }
  endPara();
  endList();
  return blocks;
}
