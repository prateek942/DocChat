// Turns positioned PDF text items into text paragraphs and markdown tables.
// Pure function: no pdfjs import, so it is unit-testable.
import type { Block, Item } from './types.ts';

type Cell = { x: number; x2: number; text: string };
type Line = { y: number; h: number; cells: Cell[] };

const median = (a: number[]) => {
  if (!a.length) return 0;
  const s = [...a].sort((p, q) => p - q);
  return s[Math.floor(s.length / 2)];
};

export function buildLines(items: Item[]): Line[] {
  const its = items.filter((i) => i.str.trim().length > 0);
  if (!its.length) return [];
  const charW = median(its.filter((i) => i.str.length > 0 && i.w > 0).map((i) => i.w / i.str.length)) || 5;
  const h = median(its.map((i) => i.h)) || 10;
  // group by baseline
  const sorted = [...its].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Item[][] = [];
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row[0].y - it.y) <= h * 0.4) row.push(it);
    else rows.push([it]);
  }
  const gap = charW * 1.6; // wider than a word space, narrower than a column gutter
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    const cells: Cell[] = [];
    for (const it of row) {
      const last = cells[cells.length - 1];
      if (last && it.x - last.x2 <= gap) {
        const needSpace = it.x - last.x2 > charW * 0.2 && !last.text.endsWith(' ') && !it.str.startsWith(' ');
        last.text += (needSpace ? ' ' : '') + it.str;
        last.x2 = Math.max(last.x2, it.x + it.w);
      } else cells.push({ x: it.x, x2: it.x + it.w, text: it.str });
    }
    for (const c of cells) c.text = c.text.replace(/\s+/g, ' ').trim();
    return { y: row[0].y, h: Math.max(...row.map((r) => r.h)), cells: cells.filter((c) => c.text) };
  });
}

// Column ranges = union of cell x-intervals, merging small alignment gaps (e.g. left header + right-aligned numbers).
function columnRanges(rows: Line[]): Array<[number, number]> {
  const iv = rows.flatMap((r) => r.cells.map((c) => [c.x, c.x2] as [number, number])).sort((a, b) => a[0] - b[0]);
  const cols: Array<[number, number]> = [];
  for (const [a, b] of iv) {
    const last = cols[cols.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else cols.push([a, b]);
  }
  const maxCells = Math.max(0, ...rows.map((r) => r.cells.length));
  const inCol = (c: Cell, [a, b]: [number, number]) => { const m = (c.x + c.x2) / 2; return m >= a && m <= b; };
  while (cols.length > maxCells && cols.length > 2) {
    const gaps = cols.slice(1).map((c, k) => c[0] - cols[k][1]);
    const medGap = median(gaps);
    let best = -1;
    for (let k = 0; k < gaps.length; k++) {
      if (gaps[k] > medGap * 0.5) continue;
      if (rows.some((r) => r.cells.some((c) => inCol(c, cols[k])) && r.cells.some((c) => inCol(c, cols[k + 1])))) continue;
      if (best < 0 || gaps[k] < gaps[best]) best = k;
    }
    if (best < 0) break;
    cols.splice(best, 2, [cols[best][0], Math.max(cols[best][1], cols[best + 1][1])]);
  }
  return cols;
}

function renderTable(rows: Line[]): string {
  const cols = columnRanges(rows);
  const maxCells = Math.max(...rows.map((r) => r.cells.length));
  const colIdx = (c: Cell) => {
    const mid = (c.x + c.x2) / 2;
    const hit = cols.findIndex(([a, b]) => mid >= a && mid <= b);
    if (hit >= 0) return hit;
    let best = 0;
    for (let k = 1; k < cols.length; k++)
      if (Math.abs((cols[k][0] + cols[k][1]) / 2 - mid) < Math.abs((cols[best][0] + cols[best][1]) / 2 - mid)) best = k;
    return best;
  };
  let grid: string[][];
  if (cols.length >= 2 && cols.length <= maxCells + 2) {
    grid = [];
    for (const r of rows) {
      if (r.cells.length === 1 && grid.length) {
        const idx = colIdx(r.cells[0]);
        grid[grid.length - 1][idx] = grid[grid.length - 1][idx] ? `${grid[grid.length - 1][idx]} ${r.cells[0].text}` : r.cells[0].text;
        continue;
      }
      const out = Array<string>(cols.length).fill('');
      for (const c of r.cells) {
        const idx = colIdx(c);
        out[idx] = out[idx] ? `${out[idx]} ${c.text}` : c.text;
      }
      grid.push(out);
    }
  } else grid = rows.map((r) => r.cells.map((c) => c.text)); // fallback: unaligned
  const w = Math.max(...grid.map((g) => g.length));
  const fmt = (g: string[]) => `| ${[...g, ...Array(w - g.length).fill('')].map((s) => s.replace(/\|/g, '/')).join(' | ')} |`;
  return [fmt(grid[0]), `| ${Array(w).fill('---').join(' | ')} |`, ...grid.slice(1).map(fmt)].join('\n');
}

export function itemsToBlocks(items: Item[]): Block[] {
  const lines = buildLines(items).filter((l) => l.cells.length);
  if (!lines.length) return [];
  const spacing = median(lines.slice(1).map((l, i) => lines[i].y - l.y).filter((d) => d > 0)) || 12;
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) blocks.push({ kind: 'text', text: para.join(' ').replace(/\s+/g, ' ').trim() });
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    if (lines[i].cells.length >= 2) {
      let j = i;
      while (j < lines.length) {
        if (lines[j].cells.length >= 2) { j++; continue; }
        const gapOk = j > i && lines[j - 1].y - lines[j].y <= spacing * 1.4;
        const nextMulti = lines[j + 1]?.cells.length >= 2;
        const c = lines[j].cells[0];
        const overlaps = columnRanges(lines.slice(i, j)).filter(([a, b]) => c.x <= b && c.x2 >= a).length;
        if (gapOk && nextMulti && overlaps <= 1) { j++; continue; }
        break;
      }
      if (lines.slice(i, j).filter((l) => l.cells.length >= 2).length >= 2) {
        flush();
        blocks.push({ kind: 'table', text: renderTable(lines.slice(i, j)) });
        i = j;
        continue;
      }
    }
    const prev = lines[i - 1];
    if (prev && prev.y - lines[i].y > spacing * 1.6) flush();
    para.push(lines[i].cells.map((c) => c.text).join(' '));
    i++;
  }
  flush();
  return blocks.filter((b) => b.text.length > 0);
}
