import type { DB } from './db.ts';
import type { Embedder } from './embed.ts';

export type Hit = {
  chunkId: string; documentId: string; documentName: string; versionNo: number;
  pageStart: number | null; pageEnd: number | null; kind: string; heading: string | null; text: string;
  bm25Rank: number | null; dense: number | null; score: number;
};
export type Retrieval = { hits: Hit[]; topDense: number | null; bm25Count: number; usedDense: boolean };

const STOP = new Set('a an and are as at be but by for from has have how i if in is it its of on or that the their there these this to was were what when where which who whom why will with you your do does did can could should would about into than then they them we our not no'.split(' '));

export function ftsQuery(q: string): string | null {
  const toks = [...new Set((q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && !STOP.has(t)))].slice(0, 24);
  return toks.length ? toks.map((t) => `"${t}"`).join(' OR ') : null;
}

const dot = (a: Float32Array, b: Float32Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const toVec = (b: Uint8Array) => new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
export const vecToBlob = (v: Float32Array) => new Uint8Array(v.buffer, v.byteOffset, v.byteLength);

/** Every query below is scoped by user_id and by "current, ready version". */
export async function retrieve(db: DB, embedder: Embedder | null, o: { userId: string; query: string; docIds?: string[]; k: number }): Promise<Retrieval> {
  const docFilter = o.docIds?.length ? ` AND c.document_id IN (${o.docIds.map(() => '?').join(',')})` : '';
  const docArgs = o.docIds ?? [];
  const rank = new Map<string, { bm25?: number; dense?: number }>();

  const fq = ftsQuery(o.query);
  let bm25Count = 0;
  if (fq) {
    const rows = db.prepare(
      `SELECT c.id AS id FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.chunk_id JOIN versions v ON v.id = c.version_id
       WHERE chunks_fts MATCH ? AND chunks_fts.user_id = ? AND c.user_id = ? AND v.is_current = 1 AND v.status = 'ready'${docFilter}
       ORDER BY bm25(chunks_fts) LIMIT 30`).all(fq, o.userId, o.userId, ...docArgs) as Array<{ id: string }>;
    rows.forEach((r, i) => { rank.set(r.id, { ...rank.get(r.id), bm25: i + 1 }); });
    bm25Count = rows.length;
  }

  let topDense: number | null = null;
  const dense = new Map<string, number>();
  if (embedder) {
    const [qv] = await embedder.embed([o.query], 'query');
    const rows = db.prepare(
      `SELECT c.id AS id, c.embedding AS e FROM chunks c JOIN versions v ON v.id = c.version_id
       WHERE c.user_id = ? AND v.is_current = 1 AND v.status = 'ready' AND c.emb_model = ? AND c.embedding IS NOT NULL${docFilter}`)
      .all(o.userId, embedder.name, ...docArgs) as Array<{ id: string; e: Uint8Array }>;
    const scored = rows.map((r) => ({ id: r.id, s: dot(qv, toVec(r.e)) })).sort((a, b) => b.s - a.s).slice(0, 30);
    scored.forEach((r, i) => { rank.set(r.id, { ...rank.get(r.id), dense: i + 1 }); dense.set(r.id, r.s); });
    topDense = scored[0]?.s ?? null;
  }

  const fused = [...rank.entries()]
    .map(([id, r]) => ({ id, score: (r.bm25 ? 1 / (60 + r.bm25) : 0) + (r.dense ? 1 / (60 + r.dense) : 0), r }))
    .sort((a, b) => b.score - a.score).slice(0, o.k);
  if (!fused.length) return { hits: [], topDense, bm25Count, usedDense: !!embedder };

  const rows = db.prepare(
    `SELECT c.id, c.document_id, d.name, v.version_no, c.page_start, c.page_end, c.kind, c.heading, c.text
     FROM chunks c JOIN documents d ON d.id = c.document_id JOIN versions v ON v.id = c.version_id
     WHERE c.user_id = ? AND c.id IN (${fused.map(() => '?').join(',')})`).all(o.userId, ...fused.map((f) => f.id)) as any[];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const hits: Hit[] = fused.flatMap((f) => {
    const r = byId.get(f.id);
    return r ? [{ chunkId: r.id, documentId: r.document_id, documentName: r.name, versionNo: r.version_no, pageStart: r.page_start, pageEnd: r.page_end,
      kind: r.kind, heading: r.heading, text: r.text, bm25Rank: f.r.bm25 ?? null, dense: dense.get(f.id) ?? null, score: f.score }] : [];
  });
  return { hits, topDense, bm25Count, usedDense: !!embedder };
}
