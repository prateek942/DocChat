import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import { tx, checkpoint, type DB } from '../db.ts';
import { getEmbedder } from '../embed.ts';
import { vecToBlob } from '../retrieve.ts';
import { chunkPages } from './chunk.ts';
import { parseAny, type Kind } from './parse.ts';
import { scanText } from './scan.ts';
import type { ParsedDoc } from './types.ts';

/** Parse in an isolated child process with a hard timeout, so a hostile or huge file cannot hang or OOM the API. */
export function parseIsolated(kind: Kind, buf: Buffer): Promise<ParsedDoc> {
  if (!config.parseInWorker) return parseAny(kind, buf, config.maxPages);
  return new Promise((resolve, reject) => {
    const execArgv = [...process.execArgv.filter((a) => !a.startsWith('--max-old-space-size')), '--max-old-space-size=1024'];
    const child = fork(fileURLToPath(new URL('./parseWorker.ts', import.meta.url)), [], { serialization: 'advanced', execArgv });
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(() => reject(new Error('Processing took too long and was stopped.'))); }, config.parseTimeoutMs);
    child.once('message', (m: any) => finish(() => m?.ok ? resolve(m.doc) : reject(new Error(m?.error || 'The file could not be processed.'))));
    child.once('error', (e) => finish(() => reject(new Error(/memory/i.test(String(e)) ? 'The file is too complex to process.' : 'The file could not be processed.'))));
    child.once('exit', (code) => { if (code !== 0) finish(() => reject(new Error('The file could not be processed.'))); });
    child.send({ kind, buf: new Uint8Array(buf), maxPages: config.maxPages });
  });
}

// One ingest at a time per process keeps memory bounded.
let chain: Promise<unknown> = Promise.resolve();
export function enqueueIngest(job: () => Promise<void>) { chain = chain.then(job, job); return chain; }

export async function ingestVersion(db: DB, a: { userId: string; documentId: string; versionId: string; docName: string; kind: Kind; buf: Buffer }) {
  try {
    console.log('[ingest] start', a.versionId, a.docName);
    const parsed = await parseIsolated(a.kind, a.buf);
    const warnings = [...parsed.warnings];
    for (const p of parsed.pages) for (const b of p.blocks) warnings.push(...scanText(b.text, p.page));
    const chunks = chunkPages(parsed.pages);
    if (!chunks.length) throw new Error('No readable text found.');
    if (chunks.length > config.maxChunksPerDoc) throw new Error('This document is too large to index.');

    const embedder = await getEmbedder();
    let vecs: Float32Array[] | null = null;
    if (embedder) {
      try { vecs = await embedder.embed(chunks.map((c) => `${a.docName}\n${c.text}`), 'doc'); }
      catch (e) { warnings.push('Semantic indexing failed for this document; it is searchable by keywords only.'); console.error('[embed]', (e as Error).message); }
    }

    tx(db, () => {
      const ins = db.prepare('INSERT INTO chunks (id,user_id,document_id,version_id,ord,page_start,page_end,kind,heading,text,embedding,emb_model) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
      const fts = db.prepare('INSERT INTO chunks_fts (text,chunk_id,user_id,document_id) VALUES (?,?,?,?)');
      chunks.forEach((c, i) => {
        const id = randomUUID();
        ins.run(id, a.userId, a.documentId, a.versionId, c.ord, c.pageStart, c.pageEnd, c.kind, c.heading, c.text, vecs ? vecToBlob(vecs[i]) : null, vecs ? embedder!.name : null);
        fts.run(c.text, id, a.userId, a.documentId);
      });
      // Supersede: the previous version's text is destroyed, so it can never be retrieved or leak into answers.
      const old = db.prepare('SELECT id FROM versions WHERE document_id = ? AND is_current = 1 AND id != ?').all(a.documentId, a.versionId) as Array<{ id: string }>;
      for (const o of old) {
        db.prepare('DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE version_id = ?)').run(o.id);
        db.prepare('DELETE FROM chunks WHERE version_id = ?').run(o.id);
        db.prepare('UPDATE versions SET is_current = 0, chunk_count = 0 WHERE id = ?').run(o.id);
      }
      db.prepare(`UPDATE versions SET status='ready', is_current=1, error=NULL, warnings=?, pages=?, chunk_count=? WHERE id=?`)
        .run(JSON.stringify([...new Set(warnings)].slice(0, 20)), parsed.pages.length, chunks.length, a.versionId);
    });
    if (db.prepare('SELECT 1 FROM versions WHERE document_id=? AND id!=?').get(a.documentId, a.versionId)) checkpoint(db);
    console.log('[ingest] ready', a.versionId, `${chunks.length} chunks`);
  } catch (e) {
    const msg = (e as Error).message || 'Processing failed.';
    db.prepare(`UPDATE versions SET status='failed', error=? WHERE id=?`).run(msg.slice(0, 300), a.versionId);
    console.error('[ingest] failed', a.versionId, msg);
  }
}
