import type { load as Load } from 'cheerio';
import { itemsToBlocks } from './layout.ts';
import type { Block, Item, ParsedDoc, ParsedPage } from './types.ts';

export type Kind = 'pdf' | 'docx' | 'text';

/** Decide type from extension AND magic bytes. Returns null if unsupported or mismatched. */
export function sniff(filename: string, buf: Buffer): Kind | null {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (ext === 'pdf') return buf.subarray(0, 5).toString('latin1') === '%PDF-' ? 'pdf' : null;
  if (ext === 'docx') return buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 3, 4])) ? 'docx' : null;
  if (ext === 'txt' || ext === 'md') {
    if (buf.includes(0)) return null;
    try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return 'text'; } catch { return null; }
  }
  return null;
}

export async function parsePdf(buf: Buffer, maxPages: number): Promise<ParsedDoc> {
  // @ts-ignore pdfjs legacy build ships without a typed entry on some versions
  const pdfjs: any = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: true, disableFontFace: true, verbosity: 0 });
  let pdf;
  try { pdf = await task.promise; }
  catch (e: any) {
    if (e?.name === 'PasswordException') throw new Error('This PDF is password-protected. Remove the password and upload again.');
    throw new Error('This PDF could not be read (it may be corrupt).');
  }
  if (pdf.numPages > maxPages) throw new Error(`This PDF has ${pdf.numPages} pages; the limit is ${maxPages}.`);
  const pages: ParsedPage[] = [];
  const empty: number[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const items: Item[] = (tc.items as any[]).filter((i) => typeof i.str === 'string').map((i) => ({
      str: i.str, x: i.transform[4], y: i.transform[5], w: i.width, h: i.height || Math.abs(i.transform[3]) }));
    const blocks = itemsToBlocks(items);
    if (blocks.reduce((n, b) => n + b.text.length, 0) < 15) empty.push(p);
    pages.push({ page: p, blocks });
    page.cleanup();
  }
  const warnings: string[] = [];
  if (empty.length === pages.length) throw new Error('No readable text found. This looks like a scanned document; OCR is not supported yet.');
  if (empty.length) warnings.push(`${empty.length} page(s) have no readable text (likely scanned images) and are NOT searchable: ${empty.slice(0, 15).join(', ')}${empty.length > 15 ? '…' : ''}.`);
  await pdf.destroy();
  return { pages, warnings };
}

function tableToMarkdown($: ReturnType<typeof Load>, table: any): string {
  const rows = $(table).find('tr').toArray().map((tr) => $(tr).children('th,td').toArray().map((c) => $(c).text().replace(/\s+/g, ' ').replace(/\|/g, '/').trim()));
  const w = Math.max(0, ...rows.map((r) => r.length));
  if (!w || !rows.length) return '';
  const fmt = (r: string[]) => `| ${[...r, ...Array(w - r.length).fill('')].join(' | ')} |`;
  return [fmt(rows[0]), `| ${Array(w).fill('---').join(' | ')} |`, ...rows.slice(1).map(fmt)].join('\n');
}

export async function parseDocx(buf: Buffer): Promise<ParsedDoc> {
  const mammoth = (await import('mammoth')).default;
  const { value: html, messages } = await mammoth.convertToHtml({ buffer: buf });
  const { load } = await import('cheerio');
  const $ = load(html);
  const blocks: Block[] = [];
  let heading: string | undefined;
  $('body').children().each((_, el: any) => {
    const tag = el.tagName?.toLowerCase();
    if (/^h[1-6]$/.test(tag)) { heading = $(el).text().trim(); if (heading) blocks.push({ kind: 'text', text: heading, heading }); }
    else if (tag === 'table') { const t = tableToMarkdown($, el); if (t) blocks.push({ kind: 'table', text: t, heading }); }
    else if (tag === 'ul' || tag === 'ol') $(el).find('li').each((_, li) => { const t = $(li).text().trim(); if (t) blocks.push({ kind: 'text', text: `- ${t}`, heading }); });
    else { const t = $(el).text().replace(/\s+/g, ' ').trim(); if (t) blocks.push({ kind: 'text', text: t, heading }); }
  });
  if (!blocks.length) throw new Error('No readable text found in this document.');
  const warnings = messages.length ? ['Some Word formatting (text boxes, comments, tracked changes) may not have been read.'] : [];
  return { pages: [{ page: null, blocks }], warnings };
}

export function parseText(buf: Buffer): ParsedDoc {
  const text = buf.toString('utf8').replace(/\r\n/g, '\n');
  const blocks: Block[] = [];
  let heading: string | undefined;
  for (const para of text.split(/\n{2,}/)) {
    const t = para.trim();
    if (!t) continue;
    const m = /^#{1,6}\s+(.+)$/.exec(t.split('\n')[0]);
    if (m) heading = m[1].trim();
    const isTable = t.split('\n').length >= 2 && t.split('\n').every((l) => l.trim().startsWith('|'));
    blocks.push({ kind: isTable ? 'table' : 'text', text: t, heading });
  }
  if (!blocks.length) throw new Error('The file is empty.');
  return { pages: [{ page: null, blocks }], warnings: [] };
}

export async function parseAny(kind: Kind, buf: Buffer, maxPages: number): Promise<ParsedDoc> {
  return kind === 'pdf' ? parsePdf(buf, maxPages) : kind === 'docx' ? parseDocx(buf) : parseText(buf);
}
