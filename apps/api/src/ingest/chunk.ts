import type { ParsedPage } from './types.ts';

export type Chunk = {
  ord: number; pageStart: number | null; pageEnd: number | null;
  kind: 'text' | 'table'; heading: string | null; text: string;
};

const TARGET = 1000;  // chars; keeps chunks inside typical embedding-model windows
const MAX = 1400;
const OVERLAP = 150;
const TABLE_MAX = 1500; // fits inside bge-small's 512-token window without truncation

function splitLong(text: string): string[] {
  if (text.length <= MAX) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + TARGET, text.length);
    if (end < text.length) {
      const win = text.slice(start, end);
      const cut = Math.max(win.lastIndexOf('. '), win.lastIndexOf('; '), win.lastIndexOf('\n'));
      if (cut > TARGET * 0.5) end = start + cut + 1;
      else { const sp = win.lastIndexOf(' '); if (sp > TARGET * 0.5) end = start + sp; }
    }
    out.push(text.slice(start, end).trim());
    if (end >= text.length) break;
    start = Math.max(end - OVERLAP, start + 1);
  }
  return out.filter(Boolean);
}

function splitTable(text: string): string[] {
  if (text.length <= TABLE_MAX) return [text];
  const lines = text.split('\n');
  const head = lines.slice(0, 2).join('\n'); // header + separator repeated in every part
  const out: string[] = [];
  let cur: string[] = [];
  let len = head.length;
  for (const l of lines.slice(2)) {
    if (len + l.length > TARGET * 2 && cur.length) { out.push(`${head}\n${cur.join('\n')}`); cur = []; len = head.length; }
    cur.push(l); len += l.length + 1;
  }
  if (cur.length) out.push(`${head}\n${cur.join('\n')}`);
  return out;
}

export function chunkPages(pages: ParsedPage[]): Chunk[] {
  const out: Chunk[] = [];
  let buf: { text: string; ps: number | null; pe: number | null; heading: string | null } | null = null;
  const push = (c: Omit<Chunk, 'ord'>) => out.push({ ...c, ord: out.length });
  const flush = () => {
    if (buf && buf.text.trim()) push({ pageStart: buf.ps, pageEnd: buf.pe, kind: 'text', heading: buf.heading, text: buf.text.trim() });
    buf = null;
  };
  for (const pg of pages) {
    for (const b of pg.blocks) {
      if (b.kind === 'table') {
        flush();
        for (const part of splitTable(b.text)) push({ pageStart: pg.page, pageEnd: pg.page, kind: 'table', heading: b.heading ?? null, text: part });
        continue;
      }
      for (const piece of splitLong(b.text)) {
        const heading = b.heading ?? null;
        if (buf && (buf.heading !== heading || buf.text.length + piece.length + 2 > TARGET)) flush();
        if (!buf) buf = { text: piece, ps: pg.page, pe: pg.page, heading };
        else { buf.text += `\n\n${piece}`; buf.pe = pg.page; }
      }
    }
  }
  flush();
  return out;
}
